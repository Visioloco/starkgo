'use strict';
// ═══════════════════════════════════════════════════════════
//  cola.js — Cola de comandos RouterOS del VPS (SIN dependencias)
//
//  Acá vive TODO lo que decide QUÉ comando RouterOS se manda al
//  MikroTik (Simple Queues, address-list `morosos`, ip-binding del
//  hotspot, PPPoE) y cómo se entrega/confirma el lote.
//
//  ¿Por qué está separado de index.js?
//    · index.js arranca express + firebase-admin y necesita
//      `serviceAccountKey.json` (que NO está en el repo), así que no
//      se puede cargar desde un test.
//    · Este módulo es Node puro (cero dependencias) y por eso se
//      testea de verdad con `npm test` → functions/cola.test.js
//
//  index.js usa EXACTAMENTE estas funciones: si un test falla acá,
//  el router recibe un comando distinto al esperado.
// ═══════════════════════════════════════════════════════════

// ─────────────────────────────────────────────────────────────
//  ENTREGA CONFIRMADA DE LA COLA (Simple Queues / bindings / PPPoE)
//
//  El lote queda "en vuelo" y sólo se borra cuando el MikroTik
//  confirma con GET /cola/ack. La línea de confirmación va SIEMPRE al
//  final del .rsc: si el /import se corta antes, no hay ack y el VPS
//  reenvía el lote completo en el próximo ciclo. Como todos los
//  comandos son idempotentes, reenviarlos no rompe nada.
// ─────────────────────────────────────────────────────────────
const colas = {};              // apikey → [comandos pendientes]
const enVuelo = {};            // apikey → { token, cmds, enviadoEn }
const ultimaConfirmacion = {}; // apikey → timestamp (ms) del último ack
// Historial de los últimos lotes entregados (para poder responder
// "¿qué se le mandó al router y se confirmó?"). Sólo diagnóstico.
const historialLotes = {};     // apikey → [ { token, enviadoEn, comandos, entregas, confirmado, confirmadoEn } ]
const HISTORIAL_MAX = 8;
// Si el MikroTik no confirma en este plazo, el lote se re-encola y se
// reenvía. Debe ser mayor que el intervalo del scheduler (1-5 min).
const COLA_TTL_MS = Number(process.env.COLA_TTL_MS || 10 * 60 * 1000);

// ═══════════════════════════════════════════════════════════
//  SANITIZADO DE VALORES RouterOS
//  Un nombre con comillas, "$", ";" o un salto de línea rompía el
//  /import COMPLETO en el MikroTik. Todos los valores que se
//  interpolan en un comando pasan por acá.
// ═══════════════════════════════════════════════════════════

// Texto seguro para name=/comment= (sin comillas ni $ ni saltos).
function _ros(valor, max = 64) {
  return String(valor == null ? '' : valor)
    .replace(/[\r\n]+/g, ' ')
    .replace(/["$;\\`{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// IPv4 válida o '' (nunca se mete basura en target=/address=).
// Acepta la IP con máscara ("192.168.1.10/32") y la limpia, porque el
// DHCP del MikroTik a veces la muestra así y así el comando de la cola
// y el de la address-list usan la MISMA IP.
function _rosIp(ip) {
  const s = String(ip == null ? '' : ip).trim().split('/')[0].trim();
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(s) ? s : '';
}

// MAC válida normalizada (AA:BB:CC:DD:EE:FF) o ''.
// Acepta cualquier separador (- . : espacio) porque el MikroTik las muestra
// distinto según la pantalla: se normaliza antes de meterla en un comando.
function _rosMac(mac) {
  const s = String(mac == null ? '' : mac).trim().toUpperCase().replace(/[^0-9A-F]/g, '');
  if (s.length !== 12) return '';
  return s.match(/.{2}/g).join(':');
}

// Velocidad RouterOS válida (ej: 5M, 10M, 1.5M, 768k) o null.
function _rosRate(v) {
  const s = String(v == null ? '' : v).trim();
  return /^[0-9]+(\.[0-9]+)?[kKmMgG]?$/.test(s) ? s : null;
}

// Tiempo de ráfaga (burst-time) válido: segundos enteros (1..3600) o null.
// RouterOS pide DOS tiempos (`subida/bajada`): se manda `N/N`. Una sola cifra
// (`burst-time=8`) fue justo el error "expected value of download-burst-time"
// que cortaba el /import completo. Mismo criterio que `tiempoValido` de la app.
function _rosTiempo(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^[0-9]{1,4}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= 3600 ? String(n) : null;
}

// Velocidad RouterOS en bits por segundo, para comparar burst/umbral/límite.
// Mismo criterio que `rateABps` de la app (k=1e3, M=1e6, G=1e9).
function _rosBps(rate) {
  const s = _rosRate(rate);
  if (!s) return null;
  const m = /^([0-9]+(\.[0-9]+)?)([kKmMgG]?)$/.exec(s);
  if (!m) return null;
  const mult = { '': 1, k: 1e3, m: 1e6, g: 1e9 }[m[3].toLowerCase()];
  return Number(m[1]) * mult;
}

// ─────────────────────────────────────────────────────────────
//  COLA PENDIENTE
// ─────────────────────────────────────────────────────────────

// Agrega un comando a la cola pendiente (sin duplicar el mismo comando).
function encolar(apikey, cmd) {
  if (!colas[apikey]) colas[apikey] = [];
  const ip = String(cmd.ip || '');
  const mac = String(cmd.mac || '');
  const yaEsta = colas[apikey].some(
    (c) =>
      c.nombre === cmd.nombre &&
      c.accion === cmd.accion &&
      String(c.ip || '') === ip &&
      String(c.mac || '') === mac
  );
  if (!yaEsta) colas[apikey].push({ ...cmd, fecha: new Date() });
}

// Saca de la cola pendiente los comandos que cumplen el filtro.
// Se usa para "el mismo cliente sólo tiene UNA cola / un PPPoE":
// el comando nuevo reemplaza al viejo (que todavía no bajó el router).
// Devuelve cuántos sacó.
function descartarPendiente(apikey, filtro) {
  if (!colas[apikey]) return 0;
  const antes = colas[apikey].length;
  colas[apikey] = colas[apikey].filter((c) => !filtro(c));
  return antes - colas[apikey].length;
}

// ─────────────────────────────────────────────────────────────
//  LOTE EN VUELO (/cola, /cola/ack, /cola/estado)
// ─────────────────────────────────────────────────────────────

// Anota en el historial cada vez que un lote se le entrega al MikroTik.
// Si el mismo lote se entrega varias veces (el router la pide de nuevo
// porque no confirmó), sólo se suman las entregas: eso es justo el síntoma
// de que el `/import` está fallando en el router.
function _registrarEntrega(apikey, lote) {
  if (!historialLotes[apikey]) historialLotes[apikey] = [];
  const lista = historialLotes[apikey];
  const ya = lista.find((h) => h.token === lote.token);
  if (ya) {
    ya.entregas += 1;
    ya.ultimaEntregaEn = new Date().toISOString();
    return;
  }
  lista.push({
    token: lote.token,
    comandos: lote.cmds.length,
    enviadoEn: new Date(lote.enviadoEn).toISOString(),
    ultimaEntregaEn: new Date(lote.enviadoEn).toISOString(),
    entregas: 1,
    confirmado: false,
    confirmadoEn: null,
  });
  while (lista.length > HISTORIAL_MAX) lista.shift();
}

// Resumen legible de un comando (lo que se ve en el diagnóstico).
function _resumenComando(c) {
  return {
    accion: c.accion,
    nombre: c.nombre || c.usuario || '',
    ip: _rosIp(c.ip) || '',
    subida: c.subida || null,
    bajada: c.bajada || null,
    mac: _rosMac(c.mac) || null,
    comando: construirComandos([c]),
  };
}

// Arma (o completa) el lote que se le entrega al MikroTik en /cola.
function tomarLote(apikey, ahora = Date.now()) {
  let lote = enVuelo[apikey] || null;
  // Lote viejo sin confirmar = el /import del MikroTik NO terminó:
  // lo devolvemos a la cola pendiente para no perder los comandos.
  let reintentado = false;
  if (lote && ahora - lote.enviadoEn > COLA_TTL_MS) {
    colas[apikey] = [...(colas[apikey] || []), ...lote.cmds];
    delete enVuelo[apikey];
    lote = null;
    reintentado = true;
  }
  // Tomamos TODO lo pendiente como un único lote en vuelo.
  let nuevo = false;
  if (!lote && (colas[apikey] || []).length > 0) {
    lote = {
      token: `${ahora}x${Math.random().toString(36).slice(2, 8)}`,
      cmds: colas[apikey].splice(0),
      enviadoEn: ahora,
    };
    enVuelo[apikey] = lote;
    nuevo = true;
  }
  // Si entró algo NUEVO mientras el lote estaba en vuelo, se suma al mismo
  // lote: así no tiene que esperar un ciclo entero para llegar al router.
  // (Los comandos son idempotentes, reenviarlos es inofensivo.)
  let sumados = 0;
  if (lote && (colas[apikey] || []).length > 0) {
    const nuevos = colas[apikey].splice(0);
    lote.cmds = [...lote.cmds, ...nuevos];
    sumados = nuevos.length;
  }
  if (lote) _registrarEntrega(apikey, lote);
  return { lote, reintentado, nuevo, sumados };
}

// Confirma el lote (/cola/ack). Con token viejo NO borra el lote actual.
function confirmarLote(apikey, token) {
  const lote = enVuelo[apikey];
  if (!lote) return { ok: true, comandos: 0, detalle: 'sin lote en vuelo' };
  if (!token || String(token) !== lote.token) {
    // Ack viejo (de un lote anterior): NO borramos el lote actual.
    return { ok: false, comandos: 0, detalle: 'token no coincide' };
  }
  const cuantos = lote.cmds.length;
  const h = (historialLotes[apikey] || []).find((x) => x.token === lote.token);
  if (h) {
    h.confirmado = true;
    h.confirmadoEn = new Date().toISOString();
  }
  delete enVuelo[apikey];
  ultimaConfirmacion[apikey] = Date.now();
  return { ok: true, comandos: cuantos };
}

// Diagnóstico para la app (GET /cola/estado).
function estadoCola(apikey) {
  const lote = enVuelo[apikey] || null;
  return {
    ok: true,
    pendientes: (colas[apikey] || []).length,
    enVuelo: lote
      ? {
          comandos: lote.cmds.length,
          enviadoEn: new Date(lote.enviadoEn).toISOString(),
          edadSegundos: Math.round((Date.now() - lote.enviadoEn) / 1000),
          // Cuántas veces el router pidió ESTE lote. Si sube y nunca hay
          // confirmación, el `/import` está fallando en el router.
          entregas: entregasDe(apikey, lote.token),
        }
      : null,
    ultimaConfirmacion: ultimaConfirmacion[apikey]
      ? new Date(ultimaConfirmacion[apikey]).toISOString()
      : null,
    ttlSegundos: Math.round(COLA_TTL_MS / 1000),
  };
}

// Cuántas veces se le entregó un token al router.
function entregasDe(apikey, token) {
  const h = (historialLotes[apikey] || []).find((x) => x.token === token);
  return h ? h.entregas : 0;
}

// GET /cola/diag — el comando RouterOS EXACTO que se le manda al MikroTik.
// Sirve para responder "¿llegó el comando?" y para pegar el .rsc a mano en
// el router y ver en qué línea falla el /import.
function diagnosticoCola(apikey) {
  const lote = enVuelo[apikey] || null;
  const pendientes = (colas[apikey] || []).map(_resumenComando);
  return {
    ok: true,
    apikey: `${String(apikey).substring(0, 8)}…`,
    pendientes,
    enVuelo: lote
      ? {
          token: lote.token,
          comandos: lote.cmds.length,
          enviadoEn: new Date(lote.enviadoEn).toISOString(),
          edadSegundos: Math.round((Date.now() - lote.enviadoEn) / 1000),
          entregas: entregasDe(apikey, lote.token),
          // El texto EXACTO que el router intenta importar (sin la línea de
          // confirmación): se puede pegar tal cual en el RouterOS.
          rsc: construirComandos(lote.cmds),
        }
      : null,
    rscPendiente: construirComandos(colas[apikey] || []),
    historial: historialLotes[apikey] || [],
    ultimaConfirmacion: ultimaConfirmacion[apikey]
      ? new Date(ultimaConfirmacion[apikey]).toISOString()
      : null,
    ttlSegundos: Math.round(COLA_TTL_MS / 1000),
  };
}

// Resumen para /salud (cuántos comandos por apikey).
function resumenColas() {
  const pendientes = {};
  const vuelo = {};
  for (const k of Object.keys(colas)) pendientes[k.substring(0, 12)] = colas[k].length;
  for (const k of Object.keys(enVuelo)) vuelo[k.substring(0, 12)] = enVuelo[k].cmds.length;
  return { pendientes, vuelo };
}

// Borra TODO el estado. Sólo para los tests.
function _limpiarEstado() {
  for (const k of Object.keys(colas)) delete colas[k];
  for (const k of Object.keys(enVuelo)) delete enVuelo[k];
  for (const k of Object.keys(ultimaConfirmacion)) delete ultimaConfirmacion[k];
  for (const k of Object.keys(historialLotes)) delete historialLotes[k];
}

// ─────────────────────────────────────────────────────────────
//  COMANDOS RouterOS (idempotentes) que se bajan por /cola
// ─────────────────────────────────────────────────────────────

// Construye el target + max-limit de una Simple Queue: SÓLO la velocidad.
//
//   target=10.10.15.96/32 max-limit=2M/5M
//
// ⛔ ESTA LÍNEA ES SÓLO LA VELOCIDAD (`max-limit`), SIN RÁFAGA.
// Antes la ráfaga viajaba en el MISMO `set` y RouterOS cortaba el /import
// COMPLETO ("expected value of download-burst-time", y también cuando el umbral
// no era menor que el límite). Como el /import se aborta en la primera línea
// con error, NO se aplicaba nada del lote: ni los megas, ni la address-list
// `morosos`, ni los bindings.
//
// Por eso la ráfaga ahora va APARTE (ver `_colaBurst` + `construirComandos`),
// en su propia línea y envuelta en `:do { } on-error={ }`.
function _colaBaseQueue(c) {
  const rateVal = _rosRate;
  // ── ORDEN DE LA VELOCIDAD (compatibilidad app vieja / nueva) ──
  // RouterOS escribe `max-limit` como SUBIDA/BAJADA (upload/download desde el
  // punto de vista del cliente).
  //   · App NUEVA → manda `ordenVelocidad: 'subida-bajada'` y sus campos
  //     `subida`/`bajada` con el significado real.
  //   · App VIEJA (todavía instalada en algún teléfono) → NO manda el campo y
  //     además mandaba los valores INVERTIDOS (su `bajada` traía la subida).
  //     Se respeta ese orden para que no se den vuelta los megas mientras se
  //     actualiza la APK.
  const ordenNuevo = String(c.ordenVelocidad || '') === 'subida-bajada';
  const subida = rateVal(ordenNuevo ? c.subida : c.bajada) || '1M';
  const bajada = rateVal(ordenNuevo ? c.bajada : c.subida) || subida;
  return `target=${_rosIp(c.ip)}/32 max-limit=${subida}/${bajada}`;
}

// Ráfaga (burst) OPCIONAL de la Simple Queue: los atributos sueltos que
// RouterOS acepta en un `/queue simple set`, o '' si no hay que aplicarla.
//
//   burst-limit=2M/6M burst-threshold=768k/1.5M burst-time=8/8
//
// Igual que `max-limit`, RouterOS escribe estos valores SUBIDA/BAJADA. Se
// descarta (devuelve '') si falta un dato o si RouterOS la rechazaría:
//   · burst-limit y burst-threshold: velocidades RouterOS válidas,
//   · burst-time: segundos enteros → se manda DOS veces (`8/8`); una sola
//     cifra hacía que el /import fallara con "expected value of
//     download-burst-time",
//   · burst-limit >= max-limit (si no, la ráfaga no aporta nada),
//   · burst-threshold < burst-limit y > 0 (RouterOS rechaza si no).
//
// ⚠️ Esto NO se pega en el `set` del max-limit: va en una línea APARTE
// envuelta en `:do { } on-error={ }` (ver `construirComandos`), así un router
// que igual la rechace deja la cola con sus megas y sigue con el resto del lote.
function _colaBurst(c) {
  const ordenNuevo = String(c.ordenVelocidad || '') === 'subida-bajada';
  const maxSub = _rosRate(ordenNuevo ? c.subida : c.bajada) || '1M';
  const maxBaj = _rosRate(ordenNuevo ? c.bajada : c.subida) || maxSub;
  const bSub = _rosRate(c.burstSubida);
  const bBaj = _rosRate(c.burstBajada);
  const uSub = _rosRate(c.umbralSubida);
  const uBaj = _rosRate(c.umbralBajada);
  const tiempo = _rosTiempo(c.tiempo);
  if (!bSub || !bBaj || !uSub || !uBaj || !tiempo) return '';
  if (_rosBps(bSub) < _rosBps(maxSub) || _rosBps(bBaj) < _rosBps(maxBaj)) return '';
  if (_rosBps(uSub) <= 0 || _rosBps(uBaj) <= 0) return '';
  if (_rosBps(uSub) >= _rosBps(bSub) || _rosBps(uBaj) >= _rosBps(bBaj)) return '';
  return `burst-limit=${bSub}/${bBaj} burst-threshold=${uSub}/${uBaj} burst-time=${tiempo}/${tiempo}`;
}

// Envuelve un comando que depende de un subsistema OPCIONAL del router
// (hotspot, PPPoE) para que NO tumbe el resto del lote.
//
// POR QUÉ: `/import` en RouterOS se CORTA en la primera línea que falla. Un
// router sin el paquete hotspot (o sin el pool `pool-pppoe`) hacía que el
// comando del binding fallara → el archivo se cortaba ahí → NINGÚN comando
// se aplicaba (ni los megas, ni la address-list `morosos`) y el VPS lo
// reintentaba para siempre. Con `:do { } on-error={ }` el error queda en el
// log del MikroTik (`/log print`) y el resto del lote sí se aplica.
function _doOpcional(comando, etiqueta) {
  if (!comando) return '';
  return `:do { ${comando} } on-error={ :log warning "StarkGo: no se pudo aplicar ${_ros(etiqueta, 48)}" }`;
}

// Convierte el lote pendiente en comandos RouterOS IDEMPOTENTES.
// Idempotente = se puede reenviar sin efectos secundarios: los reintentos
// de /cola no duplican address-list, bindings ni Simple Queues.
function construirComandos(pendientes) {
  return (pendientes || [])
    .map((c) => {
      const nombre = _ros(c.nombre || c.usuario);
      const ip = _rosIp(c.ip);
      // 🔒 CORTE POR MORA: agrega la IP a la address-list `morosos`.
      // La regla de firewall del MikroTik (chain=forward, src-address-list=morosos,
      // action=drop) es la que deja al cliente sin internet.
      if (c.accion === 'bloquear') {
        if (!ip) return '';
        return `:if ([:len [/ip firewall address-list find where address="${ip}" and list="morosos"]] = 0) do={ /ip firewall address-list add list=morosos address="${ip}" comment="${nombre}" }`;
      }
      // ✅ REACTIVAR (pago registrado): saca la IP SÓLO de la lista `morosos`.
      // OJO: antes el `find where` no filtraba la lista, así que borraba la IP
      // de TODAS las address-list (`morosos`, `starkgo`, `starkgo_admin`). Eso
      // hacía que, por ejemplo, cambiar los megas de un cliente moroso (que
      // encola un `desbloquear` del portal) lo dejara navegando otra vez.
      //
      // La IP manda. Pero el corte se guardó con la IP que tenía el cliente
      // ESE día: si el DHCP de la antena le dio otra (o el pago se registró
      // sin IP antena), borrar sólo por `address=` no sacaba nada y el cliente
      // pagaba y seguía sin internet. Por eso queda un respaldo por `comment=`
      // (el mismo `nombre` con el que se agregó a la lista) que SÓLO se usa
      // cuando esa IP ya no está en `morosos`: así dos clientes con el mismo
      // nombre nunca se desbloquean entre sí.
      if (c.accion === 'desbloquear') {
        const porIp = ip ? `address="${ip}" and list="morosos"` : '';
        const porNombre = nombre ? `comment="${nombre}" and list="morosos"` : '';
        if (!porIp && !porNombre) return '';
        const quitar = (buscar) =>
          `:if ([:len [/ip firewall address-list find where ${buscar}]] > 0) do={ /ip firewall address-list remove [find where ${buscar}] }`;
        if (!porIp) return quitar(porNombre);
        if (!porNombre) return quitar(porIp);
        return (
          `${quitar(porIp)} ` +
          `else={ ${quitar(porNombre)} }`
        );
      }
      // Portal de pago para morosos: quitamos el "bypass" del hotspot para que
      // esa IP quede cautiva (ve el login/portal). Si no existe binding, no hace nada.
      if (c.accion === 'hotspot-bloquear') {
        const buscar = ip ? `address="${ip}"` : nombre ? `comment="StarkGo ${nombre}"` : '';
        if (!buscar) return '';
        const quitarBinding = `:if ([:len [/ip hotspot ip-binding find where ${buscar}]] > 0) do={ /ip hotspot ip-binding remove [find where ${buscar}] }`;
        // Si el cliente tenía una sesión de hotspot YA autenticada (ficha o
        // login en el portal), la cortamos para que el corte y el portal
        // cautivo sean inmediatos y no espere a que caduque la sesión.
        if (!ip) return quitarBinding;
        const cortarSesion = `:if ([:len [/ip hotspot active find where address="${ip}"]] > 0) do={ /ip hotspot active remove [find where address="${ip}"] }`;
        return _doOpcional(`${quitarBinding}\r\n${cortarSesion}`, `portal ${nombre}`);
      }
      // Portal de pago: al reactivar el cliente le restauramos el bypass para que
      // navegue normal sin pasar por el portal.
      if (c.accion === 'hotspot-desbloquear') {
        if (!ip) return '';
        return _doOpcional(
          `:if ([:len [/ip hotspot ip-binding find where address="${ip}"]] = 0) do={ /ip hotspot ip-binding add address="${ip}" type=bypassed comment="StarkGo ${nombre}" }`,
          `bypass ${nombre}`
        );
      }
      // 🛡️ BLINDAJE DEL ADMINISTRADOR (mi teléfono).
      // Mientras creás fichas o configurás el hotspot, tu equipo queda
      // "bypassed": el portal cautivo NO le pide ficha/PIN y podés seguir
      // trabajando sin loguearte. Acepta IP y/o MAC:
      //   · con MAC el blindaje sobrevive a los cambios de IP del DHCP,
      //   · con IP funciona igual (útil si el celular tiene MAC aleatoria).
      // Además queda en la address-list `starkgo_admin` para auditoría/reglas.
      if (c.accion === 'hotspot-blindar-admin') {
        const mac = _rosMac(c.mac);
        if (!ip && !mac) return '';
        const quien = nombre || 'admin';
        const attrs = [ip ? `address="${ip}"` : '', mac ? `mac-address="${mac}"` : '']
          .filter(Boolean)
          .join(' ');
        const buscar = mac ? `mac-address="${mac}"` : `address="${ip}"`;
        const lineas = [
          `:if ([:len [/ip hotspot ip-binding find where ${buscar}]] = 0) do={ /ip hotspot ip-binding add ${attrs} type=bypassed comment="StarkGo ADMIN ${quien}" }`,
        ];
        if (ip) {
          lineas.push(
            `:if ([:len [/ip firewall address-list find where address="${ip}" and list="starkgo_admin"]] = 0) do={ /ip firewall address-list add list=starkgo_admin address="${ip}" comment="StarkGo ADMIN ${quien}" }`
          );
        }
        return _doOpcional(lineas.join('\r\n'), `blindaje admin ${quien}`);
      }
      // 📌 MARCAR EL LEASE (DHCP) DE UN CLIENTE.
      // Deja la IP de la antena: ESTÁTICA (así el DHCP no se la cambia),
      // con comentario `StarkGo <cliente>` y en la address-list `starkgo`.
      // Es SECUNDARIO (si falla, el cliente ya quedó con sus megas y su
      // corte): va envuelto para que un router sin DHCP server no tumbe el
      // resto del /import.
      if (c.accion === 'marcarLease') {
        if (!ip) return '';
        const quien = nombre || 'cliente';
        const buscarLease =
          `:local lid [/ip dhcp-server lease find where address="${ip}"]; ` +
          `:if ([:len $lid] > 0) do={ ` +
          `:if ([:tostr [/ip dhcp-server lease get $lid dynamic]] = "true") do={ /ip dhcp-server lease make-static $lid }; ` +
          `/ip dhcp-server lease set $lid comment="StarkGo ${quien}" }`;
        const enLista =
          `:if ([:len [/ip firewall address-list find where address="${ip}" and list="starkgo"]] = 0) do={ ` +
          `/ip firewall address-list add list=starkgo address="${ip}" comment="StarkGo ${quien}" }`;
        return _doOpcional(`${buscarLease}\r\n${enLista}`, `marcar lease ${quien}`);
      }
      // ⚡ SIMPLE QUEUE por IP de antena (nombre = cliente). Idempotente:
      // si ya existe la actualiza, si no la crea. ESTE es el comando que
      // aplica los megas cuando cambiás la velocidad en Detalle cliente.
      if (c.accion === 'limitarMegas') {
        if (!ip || !nombre) return '';
        const base = _colaBaseQueue(c);
        // ⚡ La velocidad (crítica, SIN envolver): es la que no puede fallar.
        const cola = `:if ([:len [/queue simple find name="${nombre}"]] > 0) do={ /queue simple set [find name="${nombre}"] ${base} } else={ /queue simple add name="${nombre}" ${base} }`;
        // 🚀 La ráfaga (opcional): línea APARTE y protegida. Si el router la
        // rechaza, la cola ya quedó con su max-limit y el resto del lote sigue.
        const rafaga = _colaBurst(c);
        if (!rafaga) return cola;
        const aplicarRafaga = `:if ([:len [/queue simple find name="${nombre}"]] > 0) do={ /queue simple set [find name="${nombre}"] ${rafaga} }`;
        return `${cola}\r\n${_doOpcional(aplicarRafaga, `ráfaga ${nombre}`)}`;
      }
      if (c.accion === 'pppoeCrear') {
        const usuario = _ros(c.usuario, 64);
        const perfil = _ros(c.perfil, 64) || `starkgo_${usuario}`;
        const clave = _ros(c.clave, 64);
        const subidaP = _rosRate(c.subida) || '1M';
        const bajadaP = _rosRate(c.bajada) || subidaP;
        if (!usuario || !clave) return '';
        const crearSecreto = `:if ([:len [/ppp secret find name="${usuario}"]] > 0) do={ /ppp secret set [find name="${usuario}"] password="${clave}" profile="${perfil}" comment="${nombre}" } else={ /ppp secret add name="${usuario}" password="${clave}" service=pppoe profile="${perfil}" comment="${nombre}" }`;
        const crearPerfil = `:if ([:len [/ppp profile find name="${perfil}"]] > 0) do={ /ppp profile set [find name="${perfil}"] rate-limit="${subidaP}/${bajadaP}" } else={ /ppp profile add name="${perfil}" rate-limit="${subidaP}/${bajadaP}" local-address=192.168.100.1 remote-address=pool-pppoe }`;
        // PPPoE también es opcional: si el router no tiene el servidor PPPoE ni
        // el pool `pool-pppoe`, el perfil fallaba y tumbaba TODO el /import.
        return _doOpcional(`${crearPerfil}\r\n${crearSecreto}`, `pppoe ${usuario}`);
      }
      if (c.accion === 'pppoeEliminar') {
        const usuario = _ros(c.usuario, 64);
        if (!usuario) return '';
        return _doOpcional(
          `:if ([:len [/ppp secret find name="${usuario}"]] > 0) do={ /ppp secret remove [find name="${usuario}"] }`,
          `pppoe borrar ${usuario}`
        );
      }
      return '';
    })
    .filter(Boolean)
    .join('\r\n');
}

// ─────────────────────────────────────────────────────────────
//  /encolar — acciones permitidas (lista blanca) y validación
// ─────────────────────────────────────────────────────────────
const ACCIONES_ENCOLABLES = new Set([
  'bloquear',
  'desbloquear',
  'hotspot-bloquear',
  'hotspot-desbloquear',
  'hotspot-blindar-admin',
  'marcarLease',
  'limitarMegas',
  'pppoeCrear',
  'pppoeEliminar',
]);
const CAMPOS_ENCOLABLES = [
  'ip',
  'mac',
  'nombre',
  'subida',
  'bajada',
  'burstBajada',
  'burstSubida',
  'umbralBajada',
  'umbralSubida',
  'tiempo',
  'usuario',
  'clave',
  'perfil',
  // 'subida-bajada' = la app nueva manda los valores con el orden real.
  // Sin este campo se asume el orden de la app vieja (invertido).
  'ordenVelocidad',
];

// ¿Es una IPv4 usable para el router? (la máscara se ignora)
function esIpValida(ip) {
  return _rosIp(ip) !== '';
}

// ¿Es una velocidad que RouterOS entiende? (5M, 10M, 1.5M, 768k)
function esVelocidadValida(rate) {
  return _rosRate(rate) !== null;
}

// Valida el body de /encolar y arma el comando a encolar.
// Devuelve { error } si no se puede, o { cmd } si está todo bien.
// IMPORTANTE: la IP tiene que ser una IPv4 real. Antes se aceptaba cualquier
// texto y `construirComandos` devolvía '' en silencio: el VPS respondía
// ok:true, la app mostraba "listo"... y al router no le llegaba NADA.
function prepararComando(body) {
  const b = body || {};
  const accion = String(b.accion || '').trim();
  if (!ACCIONES_ENCOLABLES.has(accion)) return { error: `Acción no permitida: "${accion}"` };
  const cmd = { accion };
  for (const k of CAMPOS_ENCOLABLES) {
    if (b[k] !== undefined && b[k] !== null) cmd[k] = b[k];
  }
  if (accion === 'limitarMegas') {
    if (!esIpValida(cmd.ip)) return { error: 'IP de antena inválida o vacía' };
    if (!cmd.nombre || !cmd.subida || !cmd.bajada) return { error: 'Faltan datos' };
    // Si la velocidad no se entiende, la cola quedaría en 1M/1M (el cliente
    // se queda casi sin internet) sin ningún aviso. Mejor rechazarla.
    if (!esVelocidadValida(cmd.subida) || !esVelocidadValida(cmd.bajada))
      return { error: 'Velocidad inválida (formato RouterOS, ej: subida 5M / bajada 10M)' };
  }
  if (accion === 'bloquear' && !esIpValida(cmd.ip)) {
    return { error: 'IP de antena inválida o vacía' };
  }
  if (accion === 'pppoeCrear' && (!cmd.usuario || !cmd.clave || !cmd.subida || !cmd.bajada)) {
    return { error: 'Faltan datos' };
  }
  if (accion === 'pppoeEliminar' && !cmd.usuario) return { error: 'Falta: usuario' };
  return { cmd };
}

module.exports = {
  colas,
  enVuelo,
  ultimaConfirmacion,
  historialLotes,
  COLA_TTL_MS,
  _ros,
  _rosIp,
  _rosMac,
  _rosRate,
  _rosTiempo,
  _rosBps,
  encolar,
  descartarPendiente,
  tomarLote,
  confirmarLote,
  estadoCola,
  diagnosticoCola,
  resumenColas,
  _colaBaseQueue,
  _colaBurst,
  construirComandos,
  ACCIONES_ENCOLABLES,
  CAMPOS_ENCOLABLES,
  esIpValida,
  esVelocidadValida,
  prepararComando,
  _limpiarEstado,
};
