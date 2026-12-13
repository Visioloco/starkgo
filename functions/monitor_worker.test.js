'use strict';

// ════════════════════════════════════════════════════════════════════
//  Tests del trabajador del VPS (functions/monitor_worker.js)
//
//      cd functions && npm test
//
//  No tocan ni el router ni Firebase: `rest`, `db` y `messaging` se inyectan
//  falsos. Así se prueba el camino completo "app cerrada + túnel apagado":
//  leer por el túnel → evaluar → guardar en `monitor_vps/{uid}` → push FCM.
// ════════════════════════════════════════════════════════════════════

const test = require('node:test');
const assert = require('node:assert');

const {
  boolRos,
  enParalelo,
  ipEnSubred,
  detectarWan,
  comoLista,
  segundosDesdeUptime,
  hostDelRouter,
  credencialesDe,
  clienteVigilado,
  antenaDesdeCliente,
  antenaDesdeSectorial,
  contarClientes,
  contarAntenas,
  pingRouter,
  leerEnlace,
  leerClientes,
  leerAntenas,
  ejecutarMonitor,
} = require('./monitor_worker');

const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);

// ─────────────────────────────────────────────────────────────
//  DOBLES DE PRUEBA (router, Firestore y FCM falsos)
// ─────────────────────────────────────────────────────────────

/** REST falsa: responde por ruta. `llamadas` guarda lo que pidió el worker. */
function restFalsa(respuestas) {
  const llamadas = [];
  const fn = async (host, usuario, clave, path, method, body) => {
    llamadas.push({ path, method, body, host });
    const r = respuestas[path];
    if (typeof r === 'function') return r({ path, method, body });
    if (r === undefined) return { status: 404, body: null };
    return r;
  };
  fn.llamadas = llamadas;
  fn.pidieron = (path) => llamadas.some((l) => l.path === path);
  return fn;
}

/** Ping falso: `{ '8.8.8.8': true }` = contesta; no listado = timeout. */
function pingFalso(mapa) {
  return ({ body }) => {
    const ip = String((body && body.address) || '');
    const ok = mapa[ip] === true;
    return { status: 200, body: [{ seq: '0', status: ok ? 'echo reply' : 'timeout' }] };
  };
}

/** Router sano, con un cliente PPPoE y otro por DHCP/WiFi. */
function routerSano(mapaPing) {
  return {
    '/rest/system/identity': { status: 200, body: { name: 'MikroTik' } },
    '/rest/interface': {
      status: 200,
      body: [
        { name: 'ether1', type: 'ether', running: 'true' },
        { name: 'ether2', type: 'ether', running: 'true' },
      ],
    },
    '/rest/ip/route': {
      status: 200,
      body: [{ 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1', active: 'true' }],
    },
    '/rest/ip/address': {
      status: 200,
      body: [{ address: '192.168.1.2/24', interface: 'ether1' }],
    },
    '/rest/ppp/active': { status: 200, body: [{ name: 'juanppp' }] },
    '/rest/ip/dhcp-server/lease': {
      status: 200,
      body: [
        { address: '10.10.15.21', status: 'bound', 'mac-address': 'AA:BB:CC:DD:EE:01' },
      ],
    },
    '/rest/interface/wireless/registration-table': {
      status: 200,
      body: [{ 'mac-address': 'AA:BB:CC:DD:EE:01', 'last-ip': '10.10.15.21', uptime: '1h20m' }],
    },
    '/rest/ping': pingFalso(mapaPing || { '8.8.8.8': true }),
  };
}

/** Firestore falsa en memoria (solo lo que usa el worker). */
function dbFalsa(inicial) {
  const datos = new Map(Object.entries((inicial && inicial.docs) || {}));

  const fusionar = (viejo, nuevo) => {
    const salida = Object.assign({}, viejo || {});
    for (const [k, v] of Object.entries(nuevo || {})) {
      const esMapa = v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
      if (esMapa && viejo && typeof viejo[k] === 'object' && !Array.isArray(viejo[k])) {
        salida[k] = fusionar(viejo[k], v);
      } else {
        salida[k] = v;
      }
    }
    return salida;
  };

  const docRef = (col, id) => ({
    id,
    async get() {
      const clave = `${col}/${id}`;
      const tiene = datos.has(clave);
      return { id, exists: tiene, data: () => (tiene ? datos.get(clave) : undefined) };
    },
    async set(payload, opciones) {
      const clave = `${col}/${id}`;
      datos.set(
        clave,
        opciones && opciones.merge ? fusionar(datos.get(clave), payload) : payload
      );
      return { id };
    },
  });

  const coleccion = (col) => ({
    doc: (id) => docRef(col, id),
    where(campo, op, valor) {
      const consulta = {
        limit() {
          return consulta;
        },
        async get() {
          const docs = [];
          for (const [clave, datosDoc] of datos.entries()) {
            const [c, id] = clave.split('/');
            if (c !== col) continue;
            if (datosDoc && datosDoc[campo] === valor) {
              docs.push({ id, exists: true, data: () => datosDoc, ref: docRef(col, id) });
            }
          }
          return { docs, empty: docs.length === 0 };
        },
      };
      return consulta;
    },
    async get() {
      const docs = [];
      for (const [clave, datosDoc] of datos.entries()) {
        const [c, id] = clave.split('/');
        if (c === col) docs.push({ id, exists: true, data: () => datosDoc });
      }
      return { docs };
    },
  });

  return { datos, collection: coleccion };
}

/** Mensajería falsa: guarda los mensajes enviados. */
function messagingFalsa() {
  const enviados = [];
  return {
    enviados,
    async sendEachForMulticast(mensaje) {
      enviados.push(mensaje);
      return {
        successCount: mensaje.tokens.length,
        failureCount: 0,
        responses: mensaje.tokens.map(() => ({ success: true })),
      };
    },
  };
}

// ─────────────────────────────────────────────────────────────
//  UTILIDADES
// ─────────────────────────────────────────────────────────────

test('boolRos: entiende lo que devuelve RouterOS', () => {
  assert.strictEqual(boolRos('true'), true);
  assert.strictEqual(boolRos('yes'), true);
  assert.strictEqual(boolRos('1'), true);
  assert.strictEqual(boolRos('false'), false);
  assert.strictEqual(boolRos(undefined), false);
  assert.strictEqual(boolRos(null), false);
});

test('ipEnSubred: compara por máscara CIDR', () => {
  assert.strictEqual(ipEnSubred('192.168.1.1', '192.168.1.2/24'), true);
  assert.strictEqual(ipEnSubred('10.0.0.1', '192.168.1.2/24'), false);
  assert.strictEqual(ipEnSubred('10.50.50.1', '10.50.50.0/24'), true);
  assert.strictEqual(ipEnSubred('', '10.0.0.0/24'), false);
  assert.strictEqual(ipEnSubred('basura', '10.0.0.0/24'), false);
});

test('comoLista: array, objeto suelto o nada', () => {
  assert.deepStrictEqual(comoLista([{ a: 1 }]), [{ a: 1 }]);
  assert.deepStrictEqual(comoLista({ a: 1 }), [{ a: 1 }]);
  assert.deepStrictEqual(comoLista(null), []);
});

test('segundosDesdeUptime: formatos de RouterOS', () => {
  assert.strictEqual(segundosDesdeUptime('1h20m'), 4800);
  assert.strictEqual(segundosDesdeUptime('2d3h'), 183600);
  assert.strictEqual(segundosDesdeUptime('1w2d03:04:05'), 788645);
  assert.strictEqual(segundosDesdeUptime(''), null);
});

test('detectarWan: gateway con IP dentro de la subred de la interfaz', () => {
  const wan = detectarWan({
    rutas: [{ 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1' }],
    direcciones: [{ address: '192.168.1.2/24', interface: 'ether1' }],
    interfaces: [{ name: 'ether1', type: 'ether' }, { name: 'ether2', type: 'ether' }],
  });
  assert.strictEqual(wan, 'ether1');
});

test('detectarWan: gateway con nombre de interfaz y con IP%interfaz (PPPoE)', () => {
  const porNombre = detectarWan({
    rutas: [{ 'dst-address': '0.0.0.0/0', gateway: 'pppoe-out1' }],
    direcciones: [],
    interfaces: [{ name: 'pppoe-out1', type: 'pppoe-out' }],
  });
  assert.strictEqual(porNombre, 'pppoe-out1');

  const conPorcentaje = detectarWan({
    rutas: [{ 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1%ether1' }],
    direcciones: [],
    interfaces: [{ name: 'ether1', type: 'ether' }],
  });
  assert.strictEqual(conPorcentaje, 'ether1');
});

test('detectarWan: sin ruta por defecto usa la primera ether activa', () => {
  const wan = detectarWan({
    rutas: [],
    direcciones: [],
    interfaces: [
      { name: 'ether1', type: 'ether', running: 'false' },
      { name: 'ether5', type: 'ether', running: 'true' },
    ],
  });
  assert.strictEqual(wan, 'ether5');
});

test('hostDelRouter: prefiere la IP del túnel (el VPS es el hub, no el teléfono)', () => {
  assert.strictEqual(
    hostDelRouter({ mikrotikTunelIp: '10.50.50.15', mikrotikIp: '192.168.88.1' }),
    '10.50.50.15'
  );
  assert.strictEqual(hostDelRouter({ mikrotikIp: '192.168.88.1' }), '192.168.88.1');
  assert.strictEqual(hostDelRouter({}), '');
  // La IP fija de la cuenta manda (es la que el VPS vuelve a verificar al
  // registrar): si conviven las dos formas, gana `mikrotikTunelIpAsignada`.
  assert.strictEqual(
    hostDelRouter({
      mikrotikTunelIpAsignada: '10.50.50.21',
      mikrotikTunelIp: '10.50.50.15',
      mikrotikIp: '192.168.88.1',
    }),
    '10.50.50.21'
  );
  // Cuenta que solo tiene la IP asignada (nunca registró el MikroTik):
  // sin esto el VPS intentaba entrar por la LAN y "no había contacto".
  assert.strictEqual(
    hostDelRouter({ mikrotikTunelIpAsignada: '10.50.50.21', mikrotikIp: '192.168.88.1' }),
    '10.50.50.21'
  );
  assert.deepStrictEqual(credencialesDe({ mikrotikTunelIp: '10.50.50.15', mikrotikUser: 'admin', mikrotikPass: 'x' }), {
    host: '10.50.50.15',
    usuario: 'admin',
    clave: 'x',
  });
});

test('catálogos: misma selección de clientes y antenas que la app', () => {
  assert.strictEqual(clienteVigilado('a', { status: 'inactivo' }), null);
  assert.strictEqual(clienteVigilado('a', { nombre: 'X' }), null);
  const c = clienteVigilado('a', {
    nombre: 'Juan',
    apellido: 'Pérez',
    ipatn: '10.10.15.20',
    usuarioatn: 'juanppp',
  });
  assert.strictEqual(c.nombre, 'Juan Pérez');
  assert.strictEqual(c.ip, '10.10.15.20');
  assert.strictEqual(c.usuarioPpp, 'juanppp');

  assert.strictEqual(antenaDesdeCliente('a', { nombre: 'Juan' }), null);
  assert.deepStrictEqual(antenaDesdeCliente('a', { nombre: 'Juan', ipatn: '10.10.15.20' }), {
    id: 'c_a',
    nombre: 'Juan',
    ip: '10.10.15.20',
  });
  assert.deepStrictEqual(antenaDesdeSectorial('s1', { nombre: 'Sector Sur', ip: '10.10.20.2' }), {
    id: 's_s1',
    nombre: 'Sector Sur',
    ip: '10.10.20.2',
  });
});

test('contarClientes y contarAntenas: los números que ve el panel', () => {
  const cl = contarClientes([
    { id: '1', tipo: 'conectado', desde: T0 },
    { id: '2', tipo: 'desconectado', nombre: 'A', ip: 'x', desde: T0, detalle: 'sin lease' },
    { id: '3', tipo: 'sinDatos', desde: T0 },
  ]);
  assert.strictEqual(cl.total, 3);
  assert.strictEqual(cl.conectados, 1);
  assert.strictEqual(cl.desconectados, 1);
  assert.strictEqual(cl.sinDatos, 1);
  assert.strictEqual(cl.caidos.length, 1);

  const an = contarAntenas([
    { id: 'a', tipo: 'enLinea', desde: T0 },
    { id: 'b', tipo: 'reiniciada', desde: T0 },
    { id: 'c', tipo: 'apagada', nombre: 'Antena', ip: 'y', desde: T0, detalle: 'no responde' },
    { id: 'd', tipo: 'sinDatos', desde: T0 },
  ]);
  assert.strictEqual(an.total, 4);
  assert.strictEqual(an.enLinea, 2);
  assert.strictEqual(an.apagadas, 1);
  assert.strictEqual(an.sinDatos, 1);
});

// ─────────────────────────────────────────────────────────────
//  LECTURA DEL ROUTER
// ─────────────────────────────────────────────────────────────

test('pingRouter: responde, no responde y "no se pudo preguntar"', async () => {
  const responde = restFalsa({ '/rest/ping': pingFalso({ '10.0.0.5': true }) });
  assert.strictEqual(await pingRouter(responde, 'h', 'u', 'p', '10.0.0.5'), true);
  assert.strictEqual(await pingRouter(responde, 'h', 'u', 'p', '10.0.0.6'), false);

  // Sin /rest/ping (RouterOS viejo): null, NO "sin internet".
  const sinPing = restFalsa({});
  assert.strictEqual(await pingRouter(sinPing, 'h', 'u', 'p', '10.0.0.5'), null);

  // Respuesta vacía: tampoco se inventa nada.
  const vacia = restFalsa({ '/rest/ping': { status: 200, body: [] } });
  assert.strictEqual(await pingRouter(vacia, 'h', 'u', 'p', '10.0.0.5'), null);
});

test('leerEnlace: WAN sana → interfaz activa e internet OK', async () => {
  const rest = restFalsa(routerSano({ '8.8.8.8': true }));
  const { lectura, errores } = await leerEnlace(rest, 'h', 'u', 'p');
  assert.strictEqual(lectura.nombre, 'ether1');
  assert.strictEqual(lectura.activa, true);
  assert.strictEqual(lectura.hayInternet, true);
  assert.deepStrictEqual(errores, []);
});

test('leerEnlace: internet caído (el router no sale) aunque el puerto esté arriba', async () => {
  const rest = restFalsa(routerSano({})); // nadie contesta ping
  const { lectura } = await leerEnlace(rest, 'h', 'u', 'p');
  assert.strictEqual(lectura.activa, true);
  assert.strictEqual(lectura.hayInternet, false);
  assert.match(lectura.detalle, /sin internet/);
});

test('leerEnlace: interfaz WAN caída', async () => {
  const respuestas = routerSano({ '8.8.8.8': true });
  respuestas['/rest/interface'] = {
    status: 200,
    body: [
      { name: 'ether1', type: 'ether', running: 'false' },
      { name: 'ether2', type: 'ether', running: 'true' },
    ],
  };
  const { lectura } = await leerEnlace(restFalsa(respuestas), 'h', 'u', 'p');
  assert.strictEqual(lectura.nombre, 'ether1');
  assert.strictEqual(lectura.activa, false);
});

test('leerEnlace: sin /ping usa la ruta por defecto inactiva como señal de caída', async () => {
  const respuestas = routerSano({});
  delete respuestas['/rest/ping'];
  respuestas['/rest/ip/route'] = {
    status: 200,
    body: [{ 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1', active: 'false' }],
  };
  const { lectura } = await leerEnlace(restFalsa(respuestas), 'h', 'u', 'p');
  assert.strictEqual(lectura.hayInternet, false);
});

test('leerClientes: PPPoE, lease DHCP, WiFi y el resto por ping', async () => {
  const rest = restFalsa(routerSano({ '10.10.15.30': true, '10.10.15.31': false }));
  const tablas = {
    ppp: [{ name: 'juanppp' }],
    leases: [{ address: '10.10.15.21', status: 'bound' }],
    wifi: [],
    okPpp: true,
    okLeases: true,
    okWifi: true,
  };
  const clientes = [
    { id: 'c1', nombre: 'PPPoE', ip: '', usuarioPpp: 'juanppp' },
    { id: 'c2', nombre: 'DHCP', ip: '10.10.15.21', usuarioPpp: '' },
    { id: 'c3', nombre: 'Vivo', ip: '10.10.15.30' },
    { id: 'c4', nombre: 'Muerto', ip: '10.10.15.31' },
  ];
  const r = await leerClientes({
    rest,
    host: 'h',
    usuario: 'u',
    clave: 'p',
    clientes,
    tablas,
    rotacion: 0,
  });

  assert.strictEqual(r.lecturas[0].origen, 'ppp');
  assert.strictEqual(r.lecturas[0].presente, true);
  assert.strictEqual(r.lecturas[1].origen, 'dhcp');
  assert.strictEqual(r.lecturas[1].presente, true);
  assert.strictEqual(r.lecturas[2].origen, 'ping');
  assert.strictEqual(r.lecturas[2].presente, true);
  assert.strictEqual(r.lecturas[3].origen, 'ping');
  assert.strictEqual(r.lecturas[3].presente, false);
});

test('leerClientes: si la tabla PPP no se pudo leer, el cliente queda SIN DATOS', async () => {
  const rest = restFalsa(routerSano({}));
  const tablas = { ppp: [], leases: [], wifi: [], okPpp: false, okLeases: false, okWifi: false };
  const clientes = [{ id: 'c1', nombre: 'PPPoE', ip: '', usuarioPpp: 'juanppp' }];
  const r = await leerClientes({
    rest,
    host: 'h',
    usuario: 'u',
    clave: 'p',
    clientes,
    tablas,
    rotacion: 0,
  });
  assert.strictEqual(r.lecturas[0].origen, 'ninguno');
  assert.strictEqual(rest.pidieron('/rest/ping'), false);
});

test('leerClientes: los no probados quedan sin confirmar y la rotación avanza', async () => {
  const rest = restFalsa(routerSano({}));
  const tablas = { ppp: [], leases: [], wifi: [], okPpp: true, okLeases: true, okWifi: true };
  // 12 pendientes y como máximo 10 pings por ciclo (MAX_PINGS por defecto).
  const clientes = Array.from({ length: 12 }, (_, i) => ({
    id: `c${i}`,
    nombre: `Cliente ${i}`,
    ip: `10.10.15.${100 + i}`,
  }));
  const r = await leerClientes({
    rest,
    host: 'h',
    usuario: 'u',
    clave: 'p',
    clientes,
    tablas,
    rotacion: 0,
  });
  assert.strictEqual(r.lecturas.filter((l) => l.origen === 'ping').length, 10);
  assert.strictEqual(r.lecturas.filter((l) => l.origen === 'ninguno').length, 2);
  assert.strictEqual(r.rotacion, 10);
});

test('leerAntenas: IP repetida en el catálogo no se vigila (no genera avisos falsos)', async () => {
  const rest = restFalsa(routerSano({}));
  const tablas = { ppp: [], leases: [], wifi: [], okPpp: true, okLeases: true, okWifi: true };
  const antenas = [
    { id: 'a1', nombre: 'A', ip: '10.10.15.50' },
    { id: 'a2', nombre: 'B', ip: '10.10.15.50' },
    { id: 'a3', nombre: 'C', ip: '' },
  ];
  const r = await leerAntenas({
    rest,
    host: 'h',
    usuario: 'u',
    clave: 'p',
    antenas,
    tablas,
    rotacion: 0,
  });
  assert.strictEqual(r.lecturas[0].confiable, false);
  assert.match(r.lecturas[0].detalle, /IP repetida/);
  assert.strictEqual(r.lecturas[2].confiable, false);
  assert.match(r.lecturas[2].detalle, /sin IP/);
  assert.strictEqual(rest.pidieron('/rest/ping'), false);
});

test('leerAntenas: lease activo = en línea; el ping decide y el uptime sale del inalámbrico', async () => {
  const rest = restFalsa(routerSano({ '10.10.15.60': false }));
  const tablas = {
    ppp: [],
    leases: [{ address: '10.10.15.21', status: 'bound', 'mac-address': 'AA:BB:CC:DD:EE:01' }],
    wifi: [{ 'mac-address': 'AA:BB:CC:DD:EE:01', 'last-ip': '10.10.15.21', uptime: '2h' }],
    okPpp: true,
    okLeases: true,
    okWifi: true,
  };
  const antenas = [
    { id: 'a1', nombre: 'Con lease', ip: '10.10.15.21' },
    { id: 'a2', nombre: 'Apagada', ip: '10.10.15.60' },
  ];
  const r = await leerAntenas({
    rest,
    host: 'h',
    usuario: 'u',
    clave: 'p',
    antenas,
    tablas,
    rotacion: 0,
  });

  assert.strictEqual(r.lecturas[0].presente, true);
  assert.strictEqual(r.lecturas[0].origen, 'dhcp');
  assert.strictEqual(r.lecturas[0].uptime, 7200);

  assert.strictEqual(r.lecturas[1].presente, false);
  assert.strictEqual(r.lecturas[1].confiable, true);
  assert.strictEqual(r.lecturas[1].origen, 'ping');
  assert.match(r.lecturas[1].detalle, /no responde ping/);
});

// ─────────────────────────────────────────────────────────────
//  CICLO COMPLETO (app cerrada + túnel apagado → push al teléfono)
// ─────────────────────────────────────────────────────────────

/** Operador completo: config, un cliente, token FCM y (opcional) estado previo. */
function escenario(opciones) {
  const o = opciones || {};
  const docs = {
    'config_mikrotik/uid1': Object.assign(
      {
        propietarioUid: 'uid1',
        mikrotikTunelIp: '10.50.50.15',
        mikrotikUser: 'admin',
        mikrotikPass: 'secreta',
        monitoreo24h: true,
      },
      o.config || {}
    ),
    'clientes/c1': {
      propietarioUid: 'uid1',
      nombre: 'Juan',
      apellido: 'Pérez',
      status: 'activo',
      ipatn: '10.10.15.21',
      usuarioatn: 'juanppp',
    },
    'usuarios/uid1': { fcmTokens: o.tokens || ['token-1'] },
  };
  if (o.estadoPrevio) docs['monitor_vps/uid1'] = o.estadoPrevio;

  return {
    db: dbFalsa({ docs }),
    messaging: messagingFalsa(),
    rest: o.rest || restFalsa(routerSano(o.ping || { '8.8.8.8': true })),
  };
}

/** Estado previo donde la WAN ya se había visto en línea hace 5 minutos. */
function estadoConWanVista() {
  return {
    propietarioUid: 'uid1',
    vps: {
      estado: {
        enlaces: {
          WAN: {
            tipo: 'enLinea',
            desde: T0 - 300000,
            fallos: 0,
            primerFallo: null,
            avisado: false,
            visto: true,
          },
        },
        clientes: {},
        antenas: {},
        rotacionPing: 0,
      },
    },
  };
}

test('ejecutarMonitor: omite al operador con el monitoreo 24/7 desactivado', async () => {
  const { db, messaging, rest } = escenario({ config: { monitoreo24h: false } });
  const r = await ejecutarMonitor({ db, messaging, rest, ahora: T0 });
  assert.strictEqual(r.operadores, 0);
  assert.match(String(r.resultados[0].omitido), /monitoreo24h/);
  assert.strictEqual(rest.llamadas.length, 0);
});

test('ejecutarMonitor: omite al operador sin contraseña del MikroTik', async () => {
  const { db, messaging, rest } = escenario({ config: { mikrotikPass: '' } });
  const r = await ejecutarMonitor({ db, messaging, rest, ahora: T0 });
  assert.strictEqual(r.operadores, 0);
  assert.match(String(r.resultados[0].omitido), /contraseña/);
});

test('ejecutarMonitor: sin IP de MikroTik no se intenta nada', async () => {
  const { db, messaging, rest } = escenario({
    config: { mikrotikTunelIp: '', mikrotikIp: '' },
  });
  const r = await ejecutarMonitor({ db, messaging, rest, ahora: T0 });
  assert.strictEqual(r.operadores, 0);
  assert.match(String(r.resultados[0].omitido), /IP/);
});

test('ejecutarMonitor: si el router no responde NO avisa y conserva el estado', async () => {
  const estadoPrevio = {
    propietarioUid: 'uid1',
    salud: 'ok',
    resumen: 'Todo en orden · 1 cliente conectado',
    vps: {
      estado: {
        enlaces: {},
        clientes: { c1: { tipo: 'conectado', visto: true, desde: T0 } },
        antenas: {},
        rotacionPing: 0,
      },
    },
  };
  const rest = restFalsa({}); // 404 en todo: el túnel está abajo
  const { db, messaging } = escenario({ rest, estadoPrevio });

  const r = await ejecutarMonitor({ db, messaging, rest, ahora: T0 });
  assert.strictEqual(r.alcanzables, 0);
  assert.strictEqual(r.inalcanzables, 1);
  assert.strictEqual(messaging.enviados.length, 0);

  const doc = db.datos.get('monitor_vps/uid1');
  assert.strictEqual(doc.alcanzable, false);
  assert.match(String(doc.motivo), /no responde/);
  assert.strictEqual(doc.salud, 'ok'); // no se pisa el último estado bueno
  assert.strictEqual(doc.vps.estado.clientes.c1.tipo, 'conectado');
});

test('ejecutarMonitor: primer ciclo sano → guarda el panel y no molesta con avisos', async () => {
  const { db, messaging, rest } = escenario({});
  const r = await ejecutarMonitor({ db, messaging, rest, ahora: T0 });

  assert.strictEqual(r.operadores, 1);
  assert.strictEqual(r.alcanzables, 1);
  assert.strictEqual(messaging.enviados.length, 0);

  const doc = db.datos.get('monitor_vps/uid1');
  assert.strictEqual(doc.alcanzable, true);
  assert.strictEqual(doc.host, '10.50.50.15');
  assert.strictEqual(doc.salud, 'ok');
  assert.match(doc.resumen, /Todo en orden/);
  assert.strictEqual(doc.enlace.tipo, 'enLinea');
  assert.strictEqual(doc.clientes.total, 1);
  assert.strictEqual(doc.clientes.conectados, 1);
  assert.strictEqual(doc.alertas.length, 0);
  assert.ok(doc.vps.estado.clientes.c1.visto, 'el monitor aprendió que el cliente estaba OK');
});

test('ejecutarMonitor: WAN caída → push "SIN INTERNET" una sola vez', async () => {
  const { db, messaging } = escenario({
    estadoPrevio: estadoConWanVista(),
    ping: {}, // el router no llega a internet
  });

  // Ciclo 1: primer fallo (dentro de la gracia de 15 s) → sin aviso.
  await ejecutarMonitor({ db, messaging, rest: restFalsa(routerSano({})), ahora: T0 });
  assert.strictEqual(messaging.enviados.length, 0);

  // Ciclo 2: 30 s después, caída confirmada → push inmediato.
  const r2 = await ejecutarMonitor({
    db,
    messaging,
    rest: restFalsa(routerSano({})),
    ahora: T0 + 30000,
  });
  assert.strictEqual(r2.avisos, 1);
  assert.strictEqual(messaging.enviados.length, 1);
  assert.strictEqual(messaging.enviados[0].notification.title, '🌐 SIN INTERNET');
  assert.match(messaging.enviados[0].notification.body, /Sin internet/);
  assert.strictEqual(messaging.enviados[0].data.pagina, 'panelMikrotik');
  assert.strictEqual(messaging.enviados[0].android.notification.channelId, 'monitoreo_mikrotik');

  const doc = db.datos.get('monitor_vps/uid1');
  assert.strictEqual(doc.enlace.tipo, 'caida');
  assert.strictEqual(doc.salud, 'critico');
  assert.match(doc.resumen, /SIN INTERNET/);
  assert.strictEqual(doc.alertas.length, 1);

  // Ciclo 3: sigue caído → NO vuelve a molestar.
  await ejecutarMonitor({ db, messaging, rest: restFalsa(routerSano({})), ahora: T0 + 90000 });
  assert.strictEqual(messaging.enviados.length, 1);
});

test('ejecutarMonitor: con avisar:false (botón Probar) actualiza el panel sin push', async () => {
  const { db, messaging } = escenario({ estadoPrevio: estadoConWanVista() });

  await ejecutarMonitor({ db, messaging, rest: restFalsa(routerSano({})), ahora: T0, avisar: false });
  await ejecutarMonitor({
    db,
    messaging,
    rest: restFalsa(routerSano({})),
    ahora: T0 + 30000,
    avisar: false,
  });

  assert.strictEqual(messaging.enviados.length, 0);
  const doc = db.datos.get('monitor_vps/uid1');
  assert.strictEqual(doc.enlace.tipo, 'caida'); // el panel sí muestra la caída
});

test('ejecutarMonitor: sin tokens FCM no falla, solo deja constancia', async () => {
  const { db, messaging } = escenario({ estadoPrevio: estadoConWanVista(), tokens: [] });
  await ejecutarMonitor({ db, messaging, rest: restFalsa(routerSano({})), ahora: T0 });
  const r = await ejecutarMonitor({
    db,
    messaging,
    rest: restFalsa(routerSano({})),
    ahora: T0 + 30000,
  });
  assert.strictEqual(messaging.enviados.length, 0);
  assert.strictEqual(r.avisos, 0);
  assert.ok(
    r.resultados[0].errores.some((e) => String(e).includes('tokens')),
    'explica por qué no pudo avisar'
  );
});

test('ejecutarMonitor: soloUid + forzar corren ese operador aunque esté en 24/7 off', async () => {
  const { db, messaging, rest } = escenario({ config: { monitoreo24h: false } });
  const r = await ejecutarMonitor({
    db,
    messaging,
    rest,
    ahora: T0,
    soloUid: 'uid1',
    forzar: true,
  });
  assert.strictEqual(r.operadores, 1);
  assert.strictEqual(r.alcanzables, 1);
});

// ─────────────────────────────────────────────────────────────
//  RITMO DEL CICLO (22 operadores en el VPS: no puede tardar minutos)
// ─────────────────────────────────────────────────────────────

test('enParalelo: conserva el orden, respeta el tope y no rompe con lista vacía', async () => {
  assert.deepStrictEqual(await enParalelo([], 4, async (x) => x), []);

  let activos = 0;
  let maximo = 0;
  const numeros = [1, 2, 3, 4, 5, 6, 7, 8];
  const salida = await enParalelo(numeros, 3, async (n) => {
    activos += 1;
    maximo = Math.max(maximo, activos);
    await new Promise((r) => setTimeout(r, 15));
    activos -= 1;
    return n * 10;
  });

  assert.deepStrictEqual(salida, numeros.map((n) => n * 10)); // mismo orden que la entrada
  assert.ok(maximo <= 3, `nunca más de 3 a la vez (fueron ${maximo})`);
  assert.ok(maximo > 1, `tiene que correr en paralelo (fue ${maximo})`);
});

test('ejecutarMonitor: los operadores caídos se piden en paralelo y quedan sin contacto', async () => {
  // Antes cada operador con el túnel abajo costaba 20 s EN SERIE: 22 operadores
  // daban un ciclo de 259 s y el cron de cada minuto se saltaba 4 de 5 veces.
  const docs = {};
  for (const uid of ['u1', 'u2', 'u3']) {
    docs[`config_mikrotik/${uid}`] = {
      propietarioUid: uid,
      mikrotikTunelIp: `10.50.50.1${uid.slice(1)}`,
      mikrotikUser: 'admin',
      mikrotikPass: 'secreta',
      monitoreo24h: true,
    };
  }
  const db = dbFalsa({ docs });

  let activos = 0;
  let maximo = 0;
  const rest = async () => {
    activos += 1;
    maximo = Math.max(maximo, activos);
    await new Promise((r) => setTimeout(r, 15));
    activos -= 1;
    return { status: 404, body: null }; // el túnel está abajo
  };

  const r = await ejecutarMonitor({ db, messaging: messagingFalsa(), rest, ahora: T0 });

  assert.strictEqual(r.operadores, 3);
  assert.strictEqual(r.alcanzables, 0);
  assert.strictEqual(r.inalcanzables, 3);
  assert.strictEqual(r.resultados.length, 3);
  assert.ok(maximo > 1, `se pidieron en paralelo (fueron ${maximo} a la vez)`);

  for (const uid of ['u1', 'u2', 'u3']) {
    const doc = db.datos.get(`monitor_vps/${uid}`);
    assert.ok(doc, `${uid} quedó marcado sin contacto`);
    assert.strictEqual(doc.alcanzable, false);
  }
});






