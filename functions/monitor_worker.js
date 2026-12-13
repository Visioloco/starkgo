'use strict';

// ════════════════════════════════════════════════════════════════════
//  MONITOR MIKROTIK 24/7 — TRABAJADOR DEL VPS
//
//  Qué hace, cada minuto, con la app CERRADA y el túnel del TELÉFONO apagado:
//    1. Lee `config_mikrotik` y habla con el router por su IP de túnel
//       (10.50.50.Y) usando la REST de RouterOS. El VPS es el hub WireGuard,
//       así que llega al MikroTik sin el teléfono.
//    2. Lee WAN (interfaz + ping del router a 8.8.8.8), clientes activos
//       (PPPoE / leases DHCP / ping) y antenas (`clientes.ipatn` +
//       `sectoriales`).
//    3. Evalúa con ./monitor_mikrotik.js (mismas reglas que la app).
//    4. Guarda el resultado en `monitor_vps/{uid}` (lo lee el panel).
//    5. Manda la notificación push (FCM) a los teléfonos del operador
//       (`usuarios/{uid}.fcmTokens`).
//
//  Anti-falsos-positivos:
//    · Si el router NO responde (túnel abajo), este ciclo no juzga nada:
//      se conserva el estado y no se avisa. Un VPS sin red no grita.
//    · Lo que nunca se vio funcionando queda en SIN DATOS y no avisa.
//    · Un solo aviso por caída + aviso de recuperación.
//
//  Todo lo inyectable (`rest`, `db`, `messaging`) entra por parámetro para
//  poder testear sin router ni Firebase: ver monitor_worker.test.js.
// ════════════════════════════════════════════════════════════════════

const { evaluarTodo, estadoVacio, saludDe, resumenServicio, tituloNotificacion } =
  require('./monitor_mikrotik');

const COLECCION_ESTADO = 'monitor_vps';
const COLECCION_CONFIG = 'config_mikrotik';
const COLECCION_CLIENTES = 'clientes';
const COLECCION_SECTORIALES = 'sectoriales';
const COLECCION_USUARIOS = 'usuarios';

/** Pings por ciclo (rotativos): el resto se resuelve con PPPoE/DHCP. */
const MAX_PINGS = Number(process.env.MONITOR_MAX_PINGS || 10);
/** Alertas que se guardan en el documento (historial corto para el panel). */
const MAX_ALERTAS = 30;

// ── Ritmo del ciclo ───────────────────────────────────────────────
// Con 22 operadores en la plataforma (16 con el túnel caído) y todo EN SERIE,
// el ciclo medido en el VPS duraba 259 s: el cron de cada minuto se saltaba
// 4 de 5 veces y el monitoreo 24/7 casi nunca completaba. Estos tres valores
// son los que lo bajan a menos de un minuto:
//  · PROBE_MS: lo que se espera al router que NO contesta (por puerto). Un
//    túnel caído no da respuesta, así que 5 s sobran; antes eran 10 s × 2.
//  · CONCURRENCIA_OPERADORES: operadores a la vez (cada uno es OTRO router,
//    no se cargan entre sí). Medido en el VPS: 6 → ciclo de 61,5 s; con 12 los
//    16 operadores sin túnel (10 s cada uno) caben dentro del minuto.
//  · CONCURRENCIA_PINGS: pings simultáneos dentro de un mismo router (los
//    operadores grandes hacen 10 de clientes + 10 de antenas por ciclo).
const PROBE_MS = Number(process.env.MONITOR_PROBE_MS || 5000);
const CONCURRENCIA_OPERADORES = Number(process.env.MONITOR_CONCURRENCIA || 12);
const CONCURRENCIA_PINGS = Number(process.env.MONITOR_PINGS_PARALELOS || 6);
/** Lo que se espera un ping del router (count=2). Si no contesta queda SIN DATOS. */
const PING_MS = Number(process.env.MONITOR_PING_MS || 8000);

// ─────────────────────────────────────────────────────────────
//  UTILIDADES
// ─────────────────────────────────────────────────────────────

/** `"true"`/`"yes"`/`"1"`/true → true. */
function boolRos(valor) {
  const v = String(valor === undefined || valor === null ? '' : valor)
    .trim()
    .toLowerCase();
  return v === 'true' || v === 'yes' || v === '1';
}

/**
 * Corre `items` con `fn` en paralelo, como máximo `limite` a la vez.
 *
 * Devuelve un array con el MISMO orden que `items` (el resultado de cada uno
 * queda en su posición, no en el orden en que terminan). Se usa para que un
 * operador lento o caído no frene a los demás: antes 22 operadores en serie
 * daban un ciclo de 259 s.
 */
async function enParalelo(items, limite, fn) {
  const lista = Array.isArray(items) ? items : [];
  const tope = Math.max(1, Math.floor(Number(limite) || 1));
  const salida = new Array(lista.length);
  let siguiente = 0;
  const obreros = [];
  const cuantos = Math.min(tope, lista.length);
  for (let w = 0; w < cuantos; w++) {
    obreros.push(
      (async () => {
        while (true) {
          const i = siguiente++;
          if (i >= lista.length) return;
          salida[i] = await fn(lista[i], i);
        }
      })()
    );
  }
  await Promise.all(obreros);
  return salida;
}

/** IP dentro de una red CIDR (`10.10.15.1` en `10.10.15.0/24`). */
function ipEnSubred(ip, cidr) {
  const limpia = String(ip || '').trim();
  const red = String(cidr || '').trim();
  const [base, bitsTxt] = red.split('/');
  const bits = Number(bitsTxt || 24);
  const aOct = (t) => String(t || '').split('.').map((n) => Number(n));
  const a = aOct(limpia);
  const b = aOct(base);
  if (a.length !== 4 || b.length !== 4) return false;
  if (a.some((n) => !Number.isFinite(n)) || b.some((n) => !Number.isFinite(n))) return false;
  const num = (o) => ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  const mascara = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (num(a) & mascara) === (num(b) & mascara);
}

/**
 * Detecta la interfaz WAN a partir de la ruta por defecto.
 * Es el mismo algoritmo que `detectarWan` de la app (mismo caso por caso:
 * gateway con IP, con nombre de interfaz o con `IP%interfaz`).
 */
function detectarWan({ rutas, direcciones, interfaces }) {
  const nombres = new Set(
    (interfaces || []).map((i) => String(i['name'] || '').trim()).filter(Boolean)
  );

  for (const r of rutas || []) {
    if (String(r['dst-address'] || '').trim() !== '0.0.0.0/0') continue;
    const gateway = String(r['gateway'] || '').trim();
    if (!gateway || gateway.includes('unreachable')) continue;

    for (const parte of gateway.split(',')) {
      const gw = parte.trim();
      if (!gw) continue;

      if (gw.includes('%')) {
        const tras = gw.split('%').pop().trim();
        if (nombres.has(tras)) return tras;
      }
      if (nombres.has(gw)) return gw;

      for (const d of direcciones || []) {
        const address = String(d['address'] || '').trim();
        if (!address) continue;
        if (ipEnSubred(gw, address)) {
          const iface = String(d['interface'] || '').trim();
          if (iface) return iface;
        }
      }
    }
  }

  // Sin ruta por defecto: la primera ether activa (router recién reseteado).
  for (const i of interfaces || []) {
    const tipo = String(i['type'] || '').toLowerCase();
    if (tipo.includes('ether') && boolRos(i['running'])) return String(i['name'] || '').trim();
  }
  for (const i of interfaces || []) {
    if (String(i['type'] || '').toLowerCase().includes('ether')) {
      return String(i['name'] || '').trim();
    }
  }
  return '';
}


// ─────────────────────────────────────────────────────────────
//  LECTURA DEL ROUTER (REST de RouterOS sobre el túnel)
// ─────────────────────────────────────────────────────────────

/**
 * GET/POST a la REST del MikroTik sin lanzar: devuelve `{ ok, datos }`.
 * `ok:false` = no se pudo leer (túnel abajo, 401, 404 por versión, timeout).
 * Es la diferencia clave entre "la tabla está vacía" y "no pude leer".
 *
 * `timeoutMs` (opcional) es lo que se espera POR PUERTO: el "¿está vivo?" usa
 * uno corto para que un túnel caído no frene el ciclo; las lecturas normales
 * dejan el valor por defecto del llamador.
 */
async function restSeguro(rest, host, usuario, clave, path, method, body, timeoutMs) {
  try {
    const r = await rest(host, usuario, clave, path, method || 'GET', body || null, timeoutMs);
    if (!r || typeof r !== 'object') return { ok: false, datos: null };
    const status = Number(r.status || 0);
    if (status && (status < 200 || status >= 300)) return { ok: false, datos: null };
    return { ok: true, datos: r.body };
  } catch (e) {
    return { ok: false, datos: null, error: e && e.message ? e.message : String(e) };
  }
}

/** Lista (array) a partir de una respuesta REST, tolerando objetos sueltos. */
function comoLista(datos) {
  if (Array.isArray(datos)) return datos;
  if (datos && typeof datos === 'object') return [datos];
  return [];
}

/**
 * Ping DESDE el router a una IP. Devuelve true/false o null si no se pudo probar
 * (RouterOS viejo sin `/rest/ping`): null = no se inventa una caída.
 */
async function pingRouter(rest, host, usuario, clave, ip, timeoutMs) {
  const r = await restSeguro(
    rest,
    host,
    usuario,
    clave,
    '/rest/ping',
    'POST',
    {
      address: ip,
      count: '2',
    },
    timeoutMs || PING_MS
  );
  if (!r.ok) return null;
  const filas = comoLista(r.datos);
  if (!filas.length) return null; // respuesta vacía = no soportado, no "sin internet"
  let respondio = false;
  for (const f of filas) {
    const estado = String(f['status'] || '').toLowerCase();
    if (estado.includes('echo reply') || estado === 'reply' || f['time'] !== undefined) {
      respondio = true;
    }
  }
  return respondio;
}

/**
 * Lee el estado del enlace: interfaz WAN, si está `running` y si el router
 * llega a internet (ping del PROPIO router, no del VPS).
 *
 * @returns {{lectura:object, errores:string[]}}
 */
async function leerEnlace(rest, host, usuario, clave) {
  const errores = [];

  const ifs = await restSeguro(rest, host, usuario, clave, '/rest/interface');
  const rutas = await restSeguro(rest, host, usuario, clave, '/rest/ip/route');
  const dirs = await restSeguro(rest, host, usuario, clave, '/rest/ip/address');

  if (!ifs.ok) errores.push('no pude leer /interface');
  if (!rutas.ok) errores.push('no pude leer /ip/route');

  const interfaces = comoLista(ifs.datos);
  const nombreWan = detectarWan({
    rutas: comoLista(rutas.datos),
    direcciones: comoLista(dirs.datos),
    interfaces,
  });

  let activa = null;
  if (nombreWan) {
    const iface = interfaces.find((i) => String(i['name'] || '').trim() === nombreWan);
    if (iface) activa = boolRos(iface['running']);
  }

  // Internet: el router pingea 8.8.8.8 y, si falla, 1.1.1.1 (mismo criterio que
  // la app). Si la REST no soporta /ping queda null y se usa la ruta por defecto.
  let hayInternet = await pingRouter(rest, host, usuario, clave, '8.8.8.8');
  if (hayInternet === false) {
    const segundo = await pingRouter(rest, host, usuario, clave, '1.1.1.1');
    if (segundo === true) hayInternet = true;
    else if (segundo === null) hayInternet = false; // el primero sí respondió "sin reply"
  }
  if (hayInternet === null) {
    const def = comoLista(rutas.datos).filter(
      (r) => String(r['dst-address'] || '').trim() === '0.0.0.0/0'
    );
    if (def.length && def.every((r) => String(r['active'] || '').toLowerCase() === 'false')) {
      hayInternet = false; // ruta por defecto inactiva = no hay salida
    }
  }

  const partes = [];
  if (nombreWan) partes.push(nombreWan);
  if (activa === false) partes.push('interfaz caída');
  if (hayInternet === false) partes.push('sin internet');
  if (hayInternet === true) partes.push('internet OK');

  return {
    lectura: { nombre: nombreWan || 'WAN', activa, hayInternet, detalle: partes.join(' · ') },
    errores,
  };
}

/** Tablas de presencia de un ciclo: PPPoE activo, leases DHCP y WiFi. */
async function leerTablas(rest, host, usuario, clave) {
  const ppp = await restSeguro(rest, host, usuario, clave, '/rest/ppp/active');
  const leases = await restSeguro(rest, host, usuario, clave, '/rest/ip/dhcp-server/lease');
  let wifi = await restSeguro(
    rest,
    host,
    usuario,
    clave,
    '/rest/interface/wireless/registration-table'
  );
  if (!wifi.ok) {
    // RouterOS 7 con el paquete wifi (wifi-qcom) usa otra ruta.
    wifi = await restSeguro(rest, host, usuario, clave, '/rest/interface/wifi/registration-table');
  }

  return {
    ppp: comoLista(ppp.datos),
    leases: comoLista(leases.datos),
    wifi: comoLista(wifi.datos),
    okPpp: ppp.ok,
    okLeases: leases.ok,
    okWifi: wifi.ok,
  };
}

/** "1w2d03:04:05" / "3h4m5s" (RouterOS) → segundos. `null` si no se entiende. */
function segundosDesdeUptime(texto) {
  const t = String(texto || '').trim();
  if (!t) return null;
  let total = 0;
  let encontrado = false;
  const conLetras = /(\d+)w|(\d+)d|(\d+)h|(\d+)m|(\d+)s/g;
  let m;
  while ((m = conLetras.exec(t)) !== null) {
    encontrado = true;
    const n = Number(m[1] || m[2] || m[3] || m[4] || m[5] || 0);
    if (m[1]) total += n * 604800;
    else if (m[2]) total += n * 86400;
    else if (m[3]) total += n * 3600;
    else if (m[4]) total += n * 60;
    else total += n;
  }
  // RouterOS añade el reloj detrás de las semanas/días: "1w2d03:04:05".
  const reloj = /(\d+):(\d+):(\d+)/.exec(t);
  if (reloj) {
    encontrado = true;
    total += Number(reloj[1]) * 3600 + Number(reloj[2]) * 60 + Number(reloj[3]);
  }
  return encontrado ? Math.floor(total) : null;
}

/** Índices de presencia: sesiones PPPoE, leases DHCP e inalámbricos por IP. */
function indicePresencia(tablas) {
  const ppp = new Set();
  for (const s of tablas.ppp || []) {
    const n = String(s['name'] || '').trim().toLowerCase();
    if (n) ppp.add(n);
  }
  const leases = new Map();
  for (const l of tablas.leases || []) {
    const ip = String(l['address'] || '').trim();
    if (ip) leases.set(ip, l);
  }
  const wifi = new Map();
  for (const r of tablas.wifi || []) {
    const ip = String(r['last-ip'] || r['address'] || '').trim();
    if (ip) wifi.set(ip, r);
  }
  return { ppp, leases, wifi };
}


/**
 * Lee la presencia de los clientes vigilados.
 *
 * Mismo criterio que la app: PPPoE activo → DHCP bound → WiFi → ping. Lo que no
 * figura en ninguna tabla se prueba por ping en VENTANA ROTATIVA; lo que no se
 * alcanza a probar queda SIN DATOS (no se declara caído).
 *
 * @returns {{lecturas:object[], rotacion:number}}
 */
async function leerClientes(params) {
  const { rest, host, usuario, clave, clientes, tablas, rotacion } = params;
  const { ppp, leases, wifi } = indicePresencia(tablas);
  const lecturas = [];
  const pendientes = [];

  for (const c of clientes || []) {
    const ip = String(c.ip || '').trim();
    const usuarioPpp = String(c.usuarioPpp || '').trim().toLowerCase();
    const base = { id: c.id, nombre: c.nombre, ip };

    if (usuarioPpp && tablas.okPpp && ppp.has(usuarioPpp)) {
      lecturas.push({ ...base, presente: true, origen: 'ppp', detalle: 'sesión PPPoE activa' });
      continue;
    }
    const lease = ip ? leases.get(ip) : null;
    if (lease && String(lease['status'] || '').trim().toLowerCase() === 'bound') {
      lecturas.push({ ...base, presente: true, origen: 'dhcp', detalle: 'lease DHCP activo' });
      continue;
    }
    const reg = ip ? wifi.get(ip) : null;
    if (reg) {
      lecturas.push({
        ...base,
        presente: true,
        origen: 'wifi',
        detalle: 'registrado en el inalámbrico',
      });
      continue;
    }
    if (!ip) {
      // Cliente PPPoE sin IP: solo se juzga si la tabla PPP se pudo leer.
      const confiable = usuarioPpp && tablas.okPpp;
      lecturas.push({
        ...base,
        presente: false,
        origen: confiable ? 'ppp' : 'ninguno',
        detalle: confiable ? 'sin sesión PPPoE' : 'sin IP ni sesión PPPoE (no se vigila)',
      });
      continue;
    }
    lecturas.push({ ...base, presente: false, origen: 'ninguno', detalle: 'pendiente de ping' });
    pendientes.push(lecturas.length - 1);
  }

  let nuevaRotacion = rotacion || 0;
  if (!pendientes.length) return { lecturas, rotacion: nuevaRotacion };

  const inicio = nuevaRotacion % pendientes.length;
  const cuantas = Math.min(pendientes.length, MAX_PINGS);
  const indices = [];
  for (let k = 0; k < cuantas; k++) {
    indices.push(pendientes[(inicio + k) % pendientes.length]);
  }
  // Pings de a CONCURRENCIA_PINGS (4): uno por uno eran hasta 10 esperas
  // seguidas dentro del mismo ciclo. Cada ping escribe en SU posición de
  // `lecturas`, así que el orden no cambia.
  await enParalelo(indices, CONCURRENCIA_PINGS, async (idx) => {
    const actual = lecturas[idx];
    const vivo = await pingRouter(rest, host, usuario, clave, actual.ip);
    actual.presente = vivo === true;
    actual.origen = vivo === null ? 'ninguno' : 'ping';
    actual.detalle =
      vivo === null ? 'sin datos del MikroTik' : vivo ? 'responde ping' : 'no responde ping';
  });
  nuevaRotacion = (inicio + cuantas) % pendientes.length;
  return { lecturas, rotacion: nuevaRotacion };
}


/**
 * Lee la presencia de las antenas del catálogo (`clientes.ipatn` + `sectoriales`).
 *
 * Igual que la app:
 *  · sin IP → SIN DATOS (no se vigila),
 *  · IP repetida en el catálogo → SIN DATOS (no identifica a la antena),
 *  · lease bound o registro WiFi → en línea,
 *  · el resto, por ping rotativo; lo no probado queda sin confirmar.
 */
async function leerAntenas(params) {
  const { rest, host, usuario, clave, antenas, tablas, rotacion } = params;
  const { leases, wifi } = indicePresencia(tablas);
  const lecturas = [];
  const pendientes = [];

  const repetidas = new Map();
  for (const a of antenas || []) {
    const ip = String(a.ip || '').trim();
    if (!ip) continue;
    repetidas.set(ip, (repetidas.get(ip) || 0) + 1);
  }

  for (const a of antenas || []) {
    const ip = String(a.ip || '').trim();
    const base = { id: a.id, nombre: a.nombre, ip };

    if (!ip) {
      lecturas.push({
        ...base,
        presente: false,
        confiable: false,
        origen: 'ninguno',
        detalle: 'sin IP configurada (no se vigila)',
      });
      continue;
    }
    if ((repetidas.get(ip) || 0) > 1) {
      lecturas.push({
        ...base,
        presente: false,
        confiable: false,
        origen: 'ninguno',
        detalle: 'IP repetida en el catálogo (no se vigila)',
      });
      continue;
    }

    const lease = leases.get(ip) || null;
    const mac = String((lease && lease['mac-address']) || '').trim();
    const estadoLease = String((lease && lease['status']) || '').trim().toLowerCase();
    const leaseOk = estadoLease === 'bound';

    let registro = wifi.get(ip) || null;
    if (!registro && mac) {
      for (const w of tablas.wifi || []) {
        if (String(w['mac-address'] || '').trim().toLowerCase() === mac.toLowerCase()) {
          registro = w;
          break;
        }
      }
    }
    const uptime = registro ? segundosDesdeUptime(registro['uptime']) : null;

    if (leaseOk || registro) {
      lecturas.push({
        ...base,
        presente: true,
        confiable: true,
        origen: leaseOk ? 'dhcp' : 'wifi',
        uptime,
        detalle: leaseOk ? 'lease DHCP activo' : 'registrado en el inalámbrico',
      });
      continue;
    }

    const motivo =
      lease === null
        ? 'no figura en el DHCP ni en los inalámbricos'
        : `lease DHCP ${estadoLease || 'inactivo'}`;
    lecturas.push({
      ...base,
      presente: false,
      confiable: false, // hasta que el ping lo confirme
      origen: 'ninguno',
      uptime,
      motivo,
      detalle: 'sin datos del MikroTik',
    });
    pendientes.push(lecturas.length - 1);
  }

  let nuevaRotacion = rotacion || 0;
  if (!pendientes.length) return { lecturas, rotacion: nuevaRotacion };

  const inicio = nuevaRotacion % pendientes.length;
  const cuantas = Math.min(pendientes.length, MAX_PINGS);
  const indices = [];
  for (let k = 0; k < cuantas; k++) {
    indices.push(pendientes[(inicio + k) % pendientes.length]);
  }
  await enParalelo(indices, CONCURRENCIA_PINGS, async (idx) => {
    const actual = lecturas[idx];
    const vivo = await pingRouter(rest, host, usuario, clave, actual.ip);
    if (vivo === null) return; // no se pudo preguntar: queda sin confirmar
    actual.presente = vivo;
    actual.confiable = true;
    actual.origen = 'ping';
    actual.detalle = vivo
      ? 'responde ping (sin lease)'
      : `${actual.motivo || 'sin lease'} y no responde ping`;
  });
  nuevaRotacion = (inicio + cuantas) % pendientes.length;
  return { lecturas, rotacion: nuevaRotacion };
}


// ─────────────────────────────────────────────────────────────
//  CATÁLOGOS Y CREDENCIALES DEL OPERADOR
// ─────────────────────────────────────────────────────────────

/**
 * IP con la que el VPS llega al MikroTik. El VPS es el hub del túnel
 * WireGuard, así que la IP del túnel funciona SIN el teléfono encendido;
 * la IP de la LAN solo sirve si el VPS está en esa misma red.
 *
 * Se miran las dos formas en que la app guarda la IP del túnel:
 *   · `mikrotikTunelIpAsignada` → la fija la CUENTA (campo actual, no se
 *     regenera nunca; lo escribe también `/wg/register-mikrotik`).
 *   · `mikrotikTunelIp`         → compatibilidad con las cuentas viejas.
 * Si ninguna existe, queda `mikrotikIp` (LAN) como último recurso: en ese caso
 * el ciclo dirá "router no responde", que es la verdad desde el VPS.
 */
function hostDelRouter(cfg) {
  const asignada = String((cfg && cfg.mikrotikTunelIpAsignada) || '').trim();
  const tunel = String((cfg && cfg.mikrotikTunelIp) || '').trim();
  const lan = String((cfg && cfg.mikrotikIp) || '').trim();
  return asignada || tunel || lan;
}

function credencialesDe(cfg) {
  const host = hostDelRouter(cfg);
  const usuario = String((cfg && (cfg.mikrotikUser || cfg.mikrotikUsuario)) || 'admin').trim();
  const clave = String((cfg && (cfg.mikrotikPass || cfg.mikrotikClave)) || '');
  return { host, usuario, clave };
}

/** Cliente vigilado a partir del doc de `clientes` (misma selección que la app). */
function clienteVigilado(docId, m) {
  const d = m || {};
  const status = String(d['status'] || '').trim().toLowerCase();
  if (status && status !== 'activo') return null;
  const ip = String(d['ipatn'] || d['antenaIp'] || '').trim();
  const usuarioPpp = String(d['usuarioatn'] || d['usuariorouter'] || '').trim();
  if (!ip && !usuarioPpp) return null;
  const nombre = `${d['nombre'] || ''} ${d['apellido'] || ''}`.trim();
  return {
    id: docId,
    nombre: nombre || docId,
    ip,
    usuarioPpp,
    plan: String(d['planCliente'] || ''),
  };
}

/** Antena del catálogo a partir del doc de `clientes` (su `ipatn`). */
function antenaDesdeCliente(docId, m) {
  const d = m || {};
  const status = String(d['status'] || '').trim().toLowerCase();
  if (status && status !== 'activo') return null;
  const ip = String(d['ipatn'] || d['antenaIp'] || '').trim();
  if (!ip) return null;
  const nombre = `${d['nombre'] || ''} ${d['apellido'] || ''}`.trim();
  return { id: `c_${docId}`, nombre: nombre || docId, ip };
}

/** Antena del catálogo a partir de un doc de `sectoriales`. */
function antenaDesdeSectorial(docId, m) {
  const d = m || {};
  const ip = String(d['ip'] || '').trim();
  if (!ip) return null;
  return { id: `s_${docId}`, nombre: String(d['nombre'] || docId).trim(), ip };
}

/**
 * Lee de Firestore los clientes y antenas del operador.
 * Los catálogos cambian poco: se leen una vez por ciclo (es una lectura
 * barata comparada con el trabajo de red del ciclo).
 */
async function cargarCatalogos(db, uid, errores) {
  const clientes = [];
  const antenas = [];
  try {
    const snap = await db
      .collection(COLECCION_CLIENTES)
      .where('propietarioUid', '==', uid)
      .limit(500)
      .get();
    for (const doc of snap.docs) {
      const m = doc.data() || {};
      const c = clienteVigilado(doc.id, m);
      if (c) clientes.push(c);
      const a = antenaDesdeCliente(doc.id, m);
      if (a) antenas.push(a);
    }
  } catch (e) {
    errores.push(`clientes: ${e.message}`);
  }

  try {
    const snap = await db
      .collection(COLECCION_SECTORIALES)
      .where('propietarioUid', '==', uid)
      .limit(200)
      .get();
    for (const doc of snap.docs) {
      const a = antenaDesdeSectorial(doc.id, doc.data() || {});
      if (a) antenas.push(a);
    }
  } catch (e) {
    // `sectoriales` es opcional: no rompe el ciclo.
  }

  return { clientes, antenas };
}


// ─────────────────────────────────────────────────────────────
//  CICLO DE UN OPERADOR
// ─────────────────────────────────────────────────────────────

/**
 * Hace todo el trabajo de red de un ciclo.
 *
 * Si el router NO responde se devuelve `alcanzable:false`: el llamador NO
 * actualiza el estado ni avisa nada. Ese es el candado contra la tormenta de
 * falsos "se cayó todo" cuando el túnel o el VPS tienen un problema.
 *
 * @returns {{alcanzable:boolean, motivo?:string, lecturas?:object,
 *            errores:string[], rotacionPing:number}}
 */
async function leerRouter(params) {
  const { rest, cfg, clientes, antenas, estado } = params;
  const { host, usuario, clave } = credencialesDe(cfg);
  const errores = [];

  if (!host) {
    return {
      alcanzable: false,
      motivo: 'el operador no tiene IP de MikroTik configurada',
      errores: ['sin IP del MikroTik'],
      rotacionPing: 0,
    };
  }

  // ¿Está vivo el router? (una petición mínima por el túnel)
  // Timeout corto POR PUERTO: de los 22 operadores del VPS, 16 tienen el túnel
  // caído y con los 10 s de antes el ciclo se iba a 259 s.
  const probe = await restSeguro(
    rest,
    host,
    usuario,
    clave,
    '/rest/system/identity',
    'GET',
    null,
    PROBE_MS
  );
  if (!probe.ok) {
    return {
      alcanzable: false,
      motivo: `el MikroTik no responde en ${host} (túnel o equipo apagado)`,
      errores: [`sin respuesta de ${host}`],
      rotacionPing: 0,
    };
  }

  const enlace = await leerEnlace(rest, host, usuario, clave);
  errores.push(...enlace.errores);

  const tablas = await leerTablas(rest, host, usuario, clave);
  if (!tablas.okLeases) errores.push('no pude leer los leases DHCP');
  if (!tablas.okPpp) errores.push('no pude leer las sesiones PPPoE');
  if (!tablas.okWifi) errores.push('no pude leer los inalámbricos');

  const rotacion = Number.isFinite(estado && estado.rotacionPing) ? estado.rotacionPing : 0;

  const rc = await leerClientes({
    rest,
    host,
    usuario,
    clave,
    clientes,
    tablas,
    rotacion,
  });
  const ra = await leerAntenas({
    rest,
    host,
    usuario,
    clave,
    antenas,
    tablas,
    rotacion: rc.rotacion,
  });

  return {
    alcanzable: true,
    lecturas: { enlace: enlace.lectura, clientes: rc.lecturas, antenas: ra.lecturas },
    errores,
    rotacionPing: ra.rotacion,
    host,
  };
}

/** Cuenta los estados para la tarjeta del panel (mismo formato que la app). */
function contarClientes(estados) {
  const lista = estados || [];
  return {
    total: lista.length,
    conectados: lista.filter((c) => c.tipo === 'conectado').length,
    desconectados: lista.filter((c) => c.tipo === 'desconectado').length,
    sinDatos: lista.filter((c) => c.tipo === 'sinDatos').length,
    caidos: lista
      .filter((c) => c.tipo === 'desconectado')
      .slice(0, 50)
      .map((c) => ({
        id: c.id,
        nombre: c.nombre,
        ip: c.ip,
        desde: new Date(c.desde).toISOString(),
        detalle: c.detalle,
      })),
  };
}

/** Cuenta los estados de las antenas. */
function contarAntenas(estados) {
  const lista = estados || [];
  return {
    total: lista.length,
    enLinea: lista.filter((a) => a.tipo === 'enLinea' || a.tipo === 'reiniciada').length,
    apagadas: lista.filter((a) => a.tipo === 'apagada').length,
    sinDatos: lista.filter((a) => a.tipo === 'sinDatos').length,
    apagadasDetalle: lista
      .filter((a) => a.tipo === 'apagada')
      .slice(0, 50)
      .map((a) => ({
        id: a.id,
        nombre: a.nombre,
        ip: a.ip,
        desde: new Date(a.desde).toISOString(),
        detalle: a.detalle,
      })),
  };
}


// ─────────────────────────────────────────────────────────────
//  NOTIFICACIÓN PUSH (FCM) Y PERSISTENCIA
// ─────────────────────────────────────────────────────────────

/** Tokens FCM de los teléfonos del operador (`usuarios/{uid}.fcmTokens`). */
async function tokensDe(db, uid) {
  try {
    const doc = await db.collection(COLECCION_USUARIOS).doc(uid).get();
    if (!doc || !doc.exists) return [];
    const datos = doc.data() || {};
    const crudos = Array.isArray(datos.fcmTokens) ? datos.fcmTokens : [];
    const limpios = [...new Set(crudos.map((t) => String(t || '').trim()).filter(Boolean))];
    return limpios.slice(0, 20);
  } catch (e) {
    return [];
  }
}

/**
 * Manda una notificación por alerta a todos los teléfonos del operador.
 *
 * El `channelId: 'monitoreo_mikrotik'` es el canal de la app: si en el teléfono
 * ese canal está configurado como importante, suena aunque el teléfono esté en
 * silencio. Los tokens muertos se borran para no acumular basura.
 *
 * @returns {Promise<{enviadas:number, motivo?:string}>}
 */
async function enviarAvisos(params) {
  const { messaging, db, uid, alertas } = params;
  if (!messaging) return { enviadas: 0, motivo: 'sin mensajería configurada' };
  const lista = alertas || [];
  if (!lista.length) return { enviadas: 0, motivo: 'sin alertas nuevas' };

  const tokens = await tokensDe(db, uid);
  if (!tokens.length) return { enviadas: 0, motivo: 'el operador no tiene tokens FCM' };

  let enviadas = 0;
  const muertos = [];

  for (const a of lista) {
    const mensaje = {
      tokens,
      notification: { title: tituloNotificacion(a), body: a.texto },
      data: {
        tipo: String(a.tipo || ''),
        nombre: String(a.nombre || ''),
        ip: String(a.ip || ''),
        cuando: String(a.cuando || ''),
        pagina: 'panelMikrotik',
        uid: String(uid || ''),
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'monitoreo_mikrotik',
          tag: `mikrotik_${a.tipo || 'aviso'}`,
          defaultSound: true,
        },
      },
      apns: { payload: { aps: { sound: 'default' } } },
    };
    try {
      const r = await messaging.sendEachForMulticast(mensaje);
      enviadas += Number(r.successCount || 0);
      (r.responses || []).forEach((resp, i) => {
        if (resp && resp.success) return;
        const code = String((resp && resp.error && resp.error.code) || '');
        if (
          code.includes('registration-token-not-registered') ||
          code.includes('invalid-argument') ||
          code.includes('invalid-registration-token')
        ) {
          muertos.push(tokens[i]);
        }
      });
    } catch (e) {
      return { enviadas, motivo: `FCM: ${e.message}` };
    }
  }

  if (muertos.length) {
    try {
      const admin = require('firebase-admin');
      const FieldValue = admin.firestore.FieldValue;
      await db
        .collection(COLECCION_USUARIOS)
        .doc(uid)
        .set({ fcmTokens: FieldValue.arrayRemove(...muertos) }, { merge: true });
    } catch (e) {
      // Si no se pueden limpiar los tokens no pasa nada: se reintenta al enviar.
    }
  }

  return { enviadas };
}


/** Deja constancia de que el router no respondió (sin juzgar a nadie). */
async function guardarSinContacto(ref, uid, cfg, ahora, red) {
  const datos = {
    propietarioUid: uid,
    actualizadoEn: ahora,
    alcanzable: false,
    motivo: red.motivo || 'sin contacto con el MikroTik',
    host: hostDelRouter(cfg),
    vps: {
      ultimoIntento: ahora,
      errores: red.errores || [],
      motivo: red.motivo || '',
    },
  };
  try {
    await ref.set(datos, { merge: true });
  } catch (e) {
    // si Firestore falla tampoco se puede hacer nada más en este ciclo
  }
}

/**
 * Un ciclo completo de UN operador: leer → evaluar → guardar → notificar.
 *
 * @returns {Promise<object>} resumen del ciclo (para logs del VPS)
 */
async function monitorearOperador(params) {
  const { db, messaging, rest, uid, cfg, ahora } = params;
  const avisar = params.avisar !== false;
  const ref = db.collection(COLECCION_ESTADO).doc(uid);

  let previo = null;
  try {
    const doc = await ref.get();
    if (doc && doc.exists) previo = doc.data() || {};
  } catch (e) {
    previo = null;
  }

  const estadoPrevio =
    previo && previo.vps && previo.vps.estado ? previo.vps.estado : estadoVacio();
  const errores = [];
  const { clientes, antenas } = await cargarCatalogos(db, uid, errores);

  const red = await leerRouter({ rest, cfg, clientes, antenas, estado: estadoPrevio });
  if (!red.alcanzable) {
    await guardarSinContacto(ref, uid, cfg, ahora, red);
    return {
      uid,
      alcanzable: false,
      motivo: red.motivo,
      clientes: clientes.length,
      antenas: antenas.length,
      avisos: 0,
    };
  }

  const r = evaluarTodo({
    estado: estadoPrevio,
    lecturas: red.lecturas,
    ahora,
    permitirAvisos: avisar,
  });

  const nuevas = (r.alertas || []).map((a) => ({
    tipo: a.tipo,
    nombre: a.nombre,
    ip: a.ip,
    texto: a.texto,
    cuando: new Date(a.cuando).toISOString(),
    cuandoMs: a.cuando,
  }));
  const previas = Array.isArray(previo && previo.alertas) ? previo.alertas : [];
  const historial = [...nuevas].reverse().concat(previas).slice(0, MAX_ALERTAS);

  const enlace = r.enlace
    ? {
        nombre: r.enlace.nombre,
        tipo: r.enlace.tipo,
        desde: new Date(r.enlace.desde).toISOString(),
        desdeMs: r.enlace.desde,
        internet: r.enlace.internet,
        detalle: r.enlace.detalle,
      }
    : null;

  const datos = {
    propietarioUid: uid,
    actualizadoEn: ahora,
    alcanzable: true,
    motivo: '',
    host: red.host || hostDelRouter(cfg),
    salud: saludDe(r),
    resumen: resumenServicio(r),
    enlace,
    clientes: contarClientes(r.clientes),
    antenas: contarAntenas(r.antenas),
    alertas: historial,
    vps: {
      estado: r.estado,
      rotacionPing: red.rotacionPing || 0,
      errores: [...errores, ...(red.errores || [])],
      ultimoCiclo: ahora,
      monitoreo: true,
    },
  };

  try {
    await ref.set(datos, { merge: true });
  } catch (e) {
    errores.push(`no pude guardar el estado: ${e.message}`);
  }

  let avisos = 0;
  if (avisar && nuevas.length) {
    const envio = await enviarAvisos({ messaging, db, uid, alertas: r.alertas });
    avisos = envio.enviadas || 0;
    if (envio.motivo) errores.push(`avisos: ${envio.motivo}`);
  }

  return {
    uid,
    alcanzable: true,
    salud: datos.salud,
    resumen: datos.resumen,
    enlace: enlace ? enlace.tipo : 'sinDatos',
    clientes: datos.clientes.total,
    conectados: datos.clientes.conectados,
    desconectados: datos.clientes.desconectados,
    antenas: datos.antenas.total,
    apagadas: datos.antenas.apagadas,
    alertas: nuevas.length,
    avisos,
    errores,
  };
}


// ─────────────────────────────────────────────────────────────
//  ENTRADA DEL MONITOR (la llama el cron del VPS cada minuto)
// ─────────────────────────────────────────────────────────────

/**
 * Recorre todos los operadores con MikroTik configurado y corre su ciclo.
 *
 * @param {object} params
 *   · db        Firestore (admin)
 *   · messaging Mensajería de firebase-admin (puede ser null: no notifica)
 *   · rest      función `(host, usuario, clave, path, method, body)` → {status, body}
 *   · soloUid   opcional: correr únicamente el ciclo de ese operador
 *   · ahora     opcional: epoch ms (tests)
 *   · avisar    false = no manda push (solo actualiza el panel)
 *   · forzar    true = ignora `monitoreo24h:false` (botón "Probar ahora")
 * @returns {Promise<object>} resumen global del ciclo (se loguea en el VPS)
 */
async function ejecutarMonitor(params) {
  const { db, messaging, rest, soloUid } = params || {};
  const ahora = Number.isFinite(params && params.ahora) ? params.ahora : Date.now();
  const avisar = !(params && params.avisar === false);
  const forzar = !!(params && params.forzar);
  const inicio = Date.now();

  const resumen = {
    ahora,
    operadores: 0,
    alcanzables: 0,
    inalcanzables: 0,
    alertas: 0,
    avisos: 0,
    resultados: [],
  };
  if (!db) {
    resumen.error = 'sin Firestore';
    return resumen;
  }

  let objetivos = [];
  try {
    if (soloUid) {
      const doc = await db.collection(COLECCION_CONFIG).doc(soloUid).get();
      if (doc && doc.exists) objetivos.push({ uid: doc.id, cfg: doc.data() || {} });
    } else {
      const snap = await db.collection(COLECCION_CONFIG).get();
      objetivos = (snap.docs || []).map((d) => ({ uid: d.id, cfg: d.data() || {} }));
    }
  } catch (e) {
    resumen.error = `no pude leer ${COLECCION_CONFIG}: ${e.message}`;
    return resumen;
  }

  // Los operadores se corren EN PARALELO (tope CONCURRENCIA_OPERADORES): cada uno
  // es otro router, así que un túnel caído no puede frenar a los que sí están
  // arriba. En serie, 22 operadores (16 sin túnel) daban un ciclo de 259 s y el
  // cron de cada minuto se saltaba 4 de 5 veces.
  const resultados = new Array(objetivos.length);
  const aMonitorear = [];
  objetivos.forEach(({ uid, cfg }, i) => {
    if (cfg.monitoreo24h === false && !forzar) {
      resultados[i] = { uid, omitido: 'monitoreo24h desactivado' };
      return;
    }
    if (!hostDelRouter(cfg)) {
      resultados[i] = { uid, omitido: 'sin IP de MikroTik' };
      return;
    }
    if (!String(cfg.mikrotikPass || cfg.mikrotikClave || '').trim()) {
      resultados[i] = { uid, omitido: 'sin contraseña del MikroTik' };
      return;
    }
    resumen.operadores += 1;
    aMonitorear.push({ i, uid, cfg });
  });

  const corridos = await enParalelo(aMonitorear, CONCURRENCIA_OPERADORES, async (item) => {
    try {
      return await monitorearOperador({
        db,
        messaging,
        rest,
        uid: item.uid,
        cfg: item.cfg,
        ahora,
        avisar,
      });
    } catch (e) {
      return { uid: item.uid, error: e && e.message ? e.message : String(e) };
    }
  });

  aMonitorear.forEach((item, k) => {
    const r = corridos[k] || { uid: item.uid, error: 'sin resultado' };
    resultados[item.i] = r;
    if (r.alcanzable) resumen.alcanzables += 1;
    else resumen.inalcanzables += 1;
    resumen.alertas += Number(r.alertas || 0);
    resumen.avisos += Number(r.avisos || 0);
  });

  // Se devuelven en el mismo orden que los objetivos (para que el log del VPS
  // se lea igual que la lista de operadores).
  resumen.resultados = resultados.filter(Boolean);

  resumen.duracionMs = Date.now() - inicio;
  return resumen;
}

module.exports = {
  // utilidades (testeadas)
  boolRos,
  enParalelo,
  ipEnSubred,
  detectarWan,
  comoLista,
  segundosDesdeUptime,
  indicePresencia,
  clienteVigilado,
  antenaDesdeCliente,
  antenaDesdeSectorial,
  hostDelRouter,
  credencialesDe,
  contarClientes,
  contarAntenas,
  // lecturas y ciclo
  restSeguro,
  pingRouter,
  leerEnlace,
  leerTablas,
  leerClientes,
  leerAntenas,
  leerRouter,
  enviarAvisos,
  monitorearOperador,
  ejecutarMonitor,
  COLECCION_ESTADO,
};
