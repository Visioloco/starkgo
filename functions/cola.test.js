// ═══════════════════════════════════════════════════════════
//  Tests de la cola de comandos RouterOS del VPS.
//
//      cd functions
//      npm test
//
//  Cubren EXACTAMENTE el camino de los dos problemas reportados:
//    1. "cambio los megas del cliente y la Simple Queue del MikroTik
//        no cambia"
//    2. "bloqueo el cliente y no queda en la lista `morosos`"
//
//  index.js no se puede cargar desde un test (necesita
//  serviceAccountKey.json), así que los comandos se generan con el
//  mismo módulo que usa en producción (./cola.js) y se simula el
//  ciclo completo:
//     app → POST /limitar o /bloquear → cola → GET /cola (.rsc)
// ═══════════════════════════════════════════════════════════
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cola = require('./cola');

const APIKEY = 'sg_test_1234567890';

// Simula lo que hace GET /cola: el MikroTik pide la cola y el VPS arma el .rsc.
function rscDe(apikey = APIKEY, ahora) {
  const { lote } = cola.tomarLote(apikey, ahora);
  return lote ? cola.construirComandos(lote.cmds) : '';
}

// Simula POST /limitar (lo que llama la app al guardar la velocidad).
function pedirLimitar(ip, nombre, subida, bajada, extra = {}) {
  if (!cola.esIpValida(ip)) return 'IP inválida';
  cola.descartarPendiente(APIKEY, (c) => c.accion === 'limitarMegas' && c.nombre === nombre);
  cola.encolar(APIKEY, {
    accion: 'limitarMegas',
    ip,
    nombre,
    subida,
    bajada,
    ordenVelocidad: 'subida-bajada',
    ...extra,
  });
  return null;
}

test.beforeEach(() => cola._limpiarEstado());

// ─────────────────────────────────────────────────────────────
test('SANITIZADO: los valores raros no rompen el /import', () => {
  assert.equal(cola._ros('Ana "la jefa"; $x'), 'Ana la jefa x');
  assert.equal(cola._ros('  Juan\n\nPerez  '), 'Juan Perez');
  assert.equal(cola._ros('a'.repeat(80)).length, 64);
});

test('SANITIZADO: _rosIp sólo acepta IPv4 y le quita la máscara', () => {
  assert.equal(cola._rosIp('192.168.1.50'), '192.168.1.50');
  assert.equal(cola._rosIp(' 192.168.1.50 '), '192.168.1.50');
  assert.equal(cola._rosIp('192.168.1.50/32'), '192.168.1.50');
  assert.equal(cola._rosIp(''), '');
  assert.equal(cola._rosIp(null), '');
  assert.equal(cola._rosIp('sin-ip'), '');
  assert.equal(cola._rosIp('192.168.1'), '');
  assert.equal(cola.esIpValida('10.10.15.20'), true);
  assert.equal(cola.esIpValida('10.10.15'), false);
});

test('SANITIZADO: _rosRate acepta RouterOS y descarta texto', () => {
  assert.equal(cola._rosRate('5M'), '5M');
  assert.equal(cola._rosRate('768k'), '768k');
  assert.equal(cola._rosRate('1.5M'), '1.5M');
  assert.equal(cola._rosRate('10 Megas'), null);
  assert.equal(cola._rosRate(''), null);
});

// ─────────────────────────────────────────────────────────────
//  1. CAMBIAR LOS MEGAS → Simple Queue
// ─────────────────────────────────────────────────────────────
test('MEGAS: el cliente que ya tiene cola se actualiza con `set` (idempotente)', () => {
  assert.equal(pedirLimitar('192.168.1.50', 'Juan Perez', '5M', '10M'), null);

  const rsc = rscDe();
  assert.match(rsc, /:if \(\[:len \[\/queue simple find name="Juan Perez"\]\] > 0\) do=/);
  assert.match(rsc, /\/queue simple set \[find name="Juan Perez"\]/);
  assert.match(rsc, /else=\{ \/queue simple add name="Juan Perez"/);
});

test('MEGAS: el orden es SUBIDA/BAJADA (no se dan vuelta los megas)', () => {
  pedirLimitar('192.168.1.50', 'Juan Perez', '5M', '10M');
  assert.match(rscDe(), /target=192\.168\.1\.50\/32 max-limit=5M\/10M/);
});

test('MEGAS: una APK vieja (sin ordenVelocidad) mantiene su orden invertido', () => {
  // La app vieja mandaba los valores al revés: su `bajada` traía la subida.
  cola.encolar(APIKEY, {
    accion: 'limitarMegas',
    ip: '192.168.1.50',
    nombre: 'Juan',
    subida: '10M',
    bajada: '5M',
  });
  assert.match(rscDe(), /max-limit=5M\/10M/);
});

test('MEGAS: la línea de velocidad SIEMPRE sale con sólo `max-limit=subida/bajada`', () => {
  // La ráfaga NO va dentro de este `set`: RouterOS cortaba TODO el /import con
  // "expected value of download-burst-time" y no se aplicaba nada (ni los megas
  // ni la lista `morosos`). La ráfaga va en una línea APARTE y protegida
  // (ver los tests de RÁFAGA).
  pedirLimitar('192.168.1.50', 'Juan', '2M', '5M', {
    burstSubida: '2M',
    burstBajada: '6M',
    umbralSubida: '768K',
    umbralBajada: '1.5M',
    tiempo: '8',
  });
  const rsc = rscDe();
  assert.match(rsc, /target=192\.168\.1\.50\/32 max-limit=2M\/5M( |")/);
  // La línea crítica (la PRIMERA) no lleva burst ni va envuelta en on-error.
  const lineaVelocidad = rsc.split('\r\n')[0];
  assert.match(lineaVelocidad, /max-limit=2M\/5M/);
  assert.doesNotMatch(lineaVelocidad, /burst/);
  assert.doesNotMatch(lineaVelocidad, /on-error/);

  // Y el helper puro tampoco agrega nada extra.
  assert.equal(
    cola._colaBaseQueue({
      ip: '10.10.15.96',
      subida: '2M',
      bajada: '5M',
      ordenVelocidad: 'subida-bajada',
      burstSubida: '2M',
      burstBajada: '6M',
      umbralSubida: '768K',
      umbralBajada: '1.5M',
      tiempo: '8',
    }),
    'target=10.10.15.96/32 max-limit=2M/5M'
  );
});

// ─────────────────────────────────────────────────────────────
//  1b. RÁFAGA (burst) — OPCIONAL, en línea aparte y protegida
// ─────────────────────────────────────────────────────────────
test('RÁFAGA: con datos válidos va en una línea APARTE y protegida', () => {
  pedirLimitar('192.168.1.50', 'Juan', '2M', '5M', {
    burstSubida: '2M',
    burstBajada: '6M',
    umbralSubida: '768k',
    umbralBajada: '1.5M',
    tiempo: '8',
  });
  const rsc = rscDe();
  const lineas = rsc.split('\r\n');

  // 1) La velocidad (crítica) sale PRIMERO y sin envolver.
  assert.match(lineas[0], /max-limit=2M\/5M/);
  assert.doesNotMatch(lineas[0], /on-error/);

  // 2) La ráfaga va en su propia línea, envuelta en :do { } on-error={ }.
  assert.equal(lineas.length, 2, 'dos líneas: velocidad + ráfaga');
  assert.match(lineas[1], /^:do \{ /);
  assert.match(
    lineas[1],
    /\/queue simple set \[find name="Juan"\] burst-limit=2M\/6M burst-threshold=768k\/1\.5M burst-time=8\/8/
  );
  assert.match(lineas[1], /on-error=\{ :log warning "StarkGo: no se pudo aplicar ráfaga Juan" \}/);

  // 3) `burst-time` va con DOS tiempos (subida/bajada): una sola cifra es la
  //    que hacía fallar el /import ("expected value of download-burst-time").
  assert.doesNotMatch(rsc, /burst-time=8(?!\/)/);
});

test('RÁFAGA: umbral >= burst-limit se descarta (RouterOS rechazaría el /import)', () => {
  pedirLimitar('192.168.1.50', 'Juan', '2M', '5M', {
    burstSubida: '6M',
    burstBajada: '6M',
    umbralSubida: '6M', // igual al burst-limit → RouterOS lo rechaza
    umbralBajada: '1.5M',
    tiempo: '8',
  });
  const rsc = rscDe();
  assert.doesNotMatch(rsc, /burst/);
  assert.match(rsc, /max-limit=2M\/5M/, 'la velocidad se aplica igual');
});

test('RÁFAGA: burst-limit menor que la velocidad se descarta', () => {
  pedirLimitar('192.168.1.50', 'Juan', '5M', '10M', {
    burstSubida: '2M', // < 5M
    burstBajada: '20M',
    umbralSubida: '1M',
    umbralBajada: '5M',
    tiempo: '8',
  });
  const rsc = rscDe();
  assert.doesNotMatch(rsc, /burst/);
  assert.match(rsc, /max-limit=5M\/10M/);
});

test('RÁFAGA: sin tiempo válido no se manda nada de ráfaga', () => {
  for (const tiempo of ['', '0', '8s', 'abc', null]) {
    cola._limpiarEstado();
    pedirLimitar('192.168.1.50', 'Juan', '2M', '5M', {
      burstSubida: '2M',
      burstBajada: '6M',
      umbralSubida: '768k',
      umbralBajada: '1.5M',
      tiempo,
    });
    const rsc = rscDe();
    assert.doesNotMatch(rsc, /burst/, `tiempo="${tiempo}"`);
    assert.match(rsc, /max-limit=2M\/5M/, `la velocidad se aplica igual (tiempo="${tiempo}")`);
  }
  assert.equal(cola._rosTiempo('8'), '8');
  assert.equal(cola._rosTiempo('8s'), null);
  assert.equal(cola._rosTiempo('0'), null);
});

test('RÁFAGA: si faltan campos o vienen en texto no se inventa nada', () => {
  pedirLimitar('192.168.1.50', 'Juan', '2M', '5M', { burstSubida: '4M', tiempo: '8' });
  let rsc = rscDe();
  assert.doesNotMatch(rsc, /burst/);
  assert.match(rsc, /max-limit=2M\/5M/);

  cola._limpiarEstado();
  pedirLimitar('192.168.1.50', 'Juan', '2M', '5M', {
    burstSubida: '2 Megas',
    burstBajada: '6M',
    umbralSubida: '768k',
    umbralBajada: '1.5M',
    tiempo: '8',
  });
  rsc = rscDe();
  assert.doesNotMatch(rsc, /burst/);
  assert.match(rsc, /max-limit=2M\/5M/);
});

test('RÁFAGA: una APK vieja (sin ordenVelocidad) mantiene el orden invertido', () => {
  // La app vieja no mandaba ráfaga, pero si llegara: el max-limit sigue con su
  // orden invertido (bajada/subida) y la ráfaga se valida contra ESE límite.
  cola.encolar(APIKEY, {
    accion: 'limitarMegas',
    ip: '192.168.1.50',
    nombre: 'Juan',
    subida: '10M',
    bajada: '5M',
    burstSubida: '20M',
    burstBajada: '10M',
    umbralSubida: '5M',
    umbralBajada: '2.5M',
    tiempo: '8',
  });
  const rsc = rscDe();
  assert.match(rsc, /max-limit=5M\/10M/);
  assert.match(rsc, /burst-limit=20M\/10M burst-threshold=5M\/2\.5M burst-time=8\/8/);
});

test('MEGAS: cambiar dos veces deja UN sólo comando con el último valor', () => {
  pedirLimitar('192.168.1.50', 'Juan', '5M', '10M');
  pedirLimitar('192.168.1.50', 'Juan', '20M', '50M');

  assert.equal(cola.colas[APIKEY].length, 1, 'no se acumulan comandos viejos del mismo cliente');
  const rsc = rscDe();
  assert.match(rsc, /max-limit=20M\/50M/);
  assert.doesNotMatch(rsc, /max-limit=5M\/10M/);
});

test('MEGAS: sin IP válida la cola NO se puede armar (por eso el VPS avisa 400)', () => {
  // Antes: se encolaba igual, `construirComandos` devolvía '' y los megas
  // nunca se aplicaban sin que nadie se enterara.
  const vacio = cola.construirComandos([
    { accion: 'limitarMegas', ip: '', nombre: 'Juan', subida: '5M', bajada: '10M' },
  ]);
  assert.equal(vacio, '');
  assert.equal(
    cola.prepararComando({ accion: 'limitarMegas', ip: '', nombre: 'Juan', subida: '5M', bajada: '10M' }).error,
    'IP de antena inválida o vacía'
  );
});

test('MEGAS: la IP con máscara se limpia y la cola sale igual', () => {
  pedirLimitar('192.168.1.50/32', 'Juan', '5M', '10M');
  assert.match(rscDe(), /target=192\.168\.1\.50\/32/);
});

test('MEGAS: el nombre del cliente sale sanitizado en el `find name=`', () => {
  pedirLimitar('192.168.1.50', 'Ana "la jefa"', '5M', '10M');
  const rsc = rscDe();
  assert.match(rsc, /find name="Ana la jefa"/);
  assert.equal((rsc.match(/"/g) || []).length % 2, 0, 'comillas balanceadas');
});

// ─────────────────────────────────────────────────────────────
//  2. BLOQUEAR → address-list `morosos`
// ─────────────────────────────────────────────────────────────
test('MOROSOS: bloquear agrega la IP a la lista `morosos`', () => {
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan Perez' });
  const rsc = rscDe();
  assert.match(
    rsc,
    /\/ip firewall address-list add list=morosos address="192\.168\.1\.50" comment="Juan Perez"/
  );
  // Idempotente: sólo agrega si todavía no está en la lista.
  assert.match(rsc, /find where address="192\.168\.1\.50" and list="morosos"/);
});

test('MOROSOS: reactivar saca la IP SÓLO de `morosos` (no de otras listas)', () => {
  // BUG que se corrigió: el `find where` no filtraba la lista, así que
  // borraba la IP de `morosos`, `starkgo` y `starkgo_admin`.
  cola.encolar(APIKEY, { accion: 'desbloquear', ip: '192.168.1.50', nombre: 'Juan' });
  const rsc = rscDe();
  assert.match(rsc, /find where address="192\.168\.1\.50" and list="morosos"/);
  assert.match(rsc, /\/ip firewall address-list remove/);
  assert.doesNotMatch(rsc, /find where address="192\.168\.1\.50"\]\] > 0/, 'nunca sin filtro de lista');
});

test('MOROSOS: reactivar sin IP saca el corte por `comment` (mismo nombre que el corte)', () => {
  // Antes, un `desbloquear` sin IP válida devolvía '' y no salía nada: el
  // cliente pagaba, quedaba `activo` en la app y seguía sin internet porque
  // su IP seguía en `morosos`.
  cola.encolar(APIKEY, { accion: 'desbloquear', ip: '', nombre: 'Juan Perez' });
  const rsc = rscDe();
  assert.match(rsc, /find where comment="Juan Perez" and list="morosos"/);
  assert.match(rsc, /\/ip firewall address-list remove/);
  assert.doesNotMatch(rsc, /list="starkgo"/, 'no toca otras listas');
});

test('MOROSOS: reactivar usa la IP y deja el comentario de RESPALDO', () => {
  // El corte se guardó con la IP de ese día. Si el DHCP de la antena le dio
  // otra, borrar sólo por `address=` no sacaba nada: el respaldo por
  // `comment=` (dentro del else) limpia el corte viejo.
  cola.encolar(APIKEY, { accion: 'desbloquear', ip: '192.168.1.50', nombre: 'Juan Perez' });
  const rsc = rscDe();
  const porIp = rsc.indexOf('find where address="192.168.1.50" and list="morosos"');
  const porNombre = rsc.indexOf('find where comment="Juan Perez" and list="morosos"');
  assert.ok(porIp >= 0, 'borra por IP');
  assert.ok(porNombre > porIp, 'el comentario es el respaldo (va después)');
  assert.match(rsc, /else=\{/);
  assert.doesNotMatch(rsc, /list="starkgo"/, 'no toca otras listas');
});

test('MOROSOS: el respaldo por comentario del pago coincide con el del corte', () => {
  // El corte (Detalle cliente) y el pago (Registrar pago) tienen que usar el
  // MISMO `comment`, si no el respaldo no encuentra nada.
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan Perez' });
  const ida = rscDe();
  assert.match(ida, /add list=morosos address="192\.168\.1\.50" comment="Juan Perez"/);
  cola.encolar(APIKEY, { accion: 'desbloquear', ip: '', nombre: 'Juan Perez' });
  const vuelta = rscDe();
  assert.match(vuelta, /find where comment="Juan Perez" and list="morosos"/);
});

test('PAGO: reactivar con el portal encendido saca de `morosos` y devuelve el bypass', () => {
  // Camino completo del pago (POST /desbloquear con portal=true):
  //   address-list `morosos` → sale la IP
  //   ip-binding            → vuelve el bypass (type=bypassed)
  cola.encolar(APIKEY, { accion: 'desbloquear', ip: '192.168.1.50', nombre: 'Juan Perez' });
  cola.encolar(APIKEY, { accion: 'hotspot-desbloquear', ip: '192.168.1.50', nombre: 'Juan Perez' });
  const rsc = rscDe();
  assert.match(rsc, /list="morosos"/);
  assert.match(rsc, /\/ip hotspot ip-binding add address="192\.168\.1\.50" type=bypassed/);
  assert.doesNotMatch(rsc, /ip-binding remove/, 'el pago nunca deja al cliente cautivo');
});


test('MOROSOS: sin IP válida el bloqueo se descarta (y el VPS responde 400)', () => {
  assert.equal(cola.construirComandos([{ accion: 'bloquear', ip: 'sin-ip', nombre: 'Juan' }]), '');
  assert.equal(
    cola.prepararComando({ accion: 'bloquear', ip: '', nombre: 'Juan' }).error,
    'IP de antena inválida o vacía'
  );
});

test('MOROSOS: el mismo ciclo entrega el corte + el portal de pago', () => {
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  cola.encolar(APIKEY, { accion: 'hotspot-bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  const rsc = rscDe();
  assert.match(rsc, /list=morosos/);
  assert.match(rsc, /\/ip hotspot ip-binding remove/);
  assert.match(rsc, /\/ip hotspot active remove/);
});

test('BLINDAJE: crear o reactivar un cliente NO manda ningún `desbloquear`', () => {
  // Crear cliente = Simple Queue + bypass del hotspot. Si esto mandara un
  // `desbloquear`, un cliente en mora volvería a navegar solo.
  cola.encolar(APIKEY, {
    accion: 'limitarMegas',
    ip: '192.168.1.50',
    nombre: 'Juan',
    subida: '5M',
    bajada: '10M',
    ordenVelocidad: 'subida-bajada',
  });
  cola.encolar(APIKEY, { accion: 'hotspot-desbloquear', ip: '192.168.1.50', nombre: 'Juan' });
  const rsc = rscDe();
  assert.match(rsc, /\/ip hotspot ip-binding add address="192\.168\.1\.50" type=bypassed/);
  assert.doesNotMatch(rsc, /address-list remove/);
});



// ─────────────────────────────────────────────────────────────
//  3. ENTREGA DEL LOTE (/cola, /cola/ack)
// ─────────────────────────────────────────────────────────────
test('COLA: el lote queda en vuelo y sólo se borra con el token correcto', () => {
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  const { lote } = cola.tomarLote(APIKEY);

  assert.equal(cola.estadoCola(APIKEY).pendientes, 0);
  assert.equal(cola.estadoCola(APIKEY).enVuelo.comandos, 1);

  assert.equal(cola.confirmarLote(APIKEY, 'token-viejo').ok, false);
  assert.equal(cola.estadoCola(APIKEY).enVuelo.comandos, 1, 'el token viejo no borra el lote');

  assert.equal(cola.confirmarLote(APIKEY, lote.token).comandos, 1);
  assert.equal(cola.estadoCola(APIKEY).enVuelo, null);
  assert.ok(cola.estadoCola(APIKEY).ultimaConfirmacion);
});

test('COLA: un comando nuevo se suma al lote en vuelo (no espera otro ciclo)', () => {
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  const primero = cola.tomarLote(APIKEY);
  assert.equal(primero.lote.cmds.length, 1);

  cola.encolar(APIKEY, {
    accion: 'limitarMegas',
    ip: '192.168.1.60',
    nombre: 'Ana',
    subida: '5M',
    bajada: '10M',
    ordenVelocidad: 'subida-bajada',
  });
  const segundo = cola.tomarLote(APIKEY);
  assert.equal(segundo.sumados, 1);
  assert.equal(segundo.lote.cmds.length, 2);
  assert.equal(segundo.lote.token, primero.lote.token, 'sigue siendo el mismo lote');
});

test('COLA: si el router no confirma en el TTL, el lote se reencola', () => {
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  const t0 = 1000000;
  cola.tomarLote(APIKEY, t0);
  assert.equal(cola.estadoCola(APIKEY).pendientes, 0);

  // Pasó el TTL (10 min por defecto) sin ack:
  const r = cola.tomarLote(APIKEY, t0 + cola.COLA_TTL_MS + 1);
  assert.equal(r.reintentado, true);
  assert.equal(r.lote.cmds.length, 1, 'el comando no se pierde');
});

test('COLA: el dedupe no manda dos veces el mismo comando', () => {
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  assert.equal(cola.colas[APIKEY].length, 1);
});

test('COLA: resumenColas cuenta pendientes y en vuelo por apikey', () => {
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  const r = cola.resumenColas();
  assert.equal(r.pendientes[APIKEY.substring(0, 12)], 1);
  assert.deepEqual(r.vuelo, {});
});

// ─────────────────────────────────────────────────────────────
//  4. /encolar (lista blanca + validación)
// ─────────────────────────────────────────────────────────────
test('ENCOLAR: rechaza acciones que no están en la lista blanca', () => {
  const r = cola.prepararComando({ accion: 'ejecutar-lo-que-sea' });
  assert.match(r.error, /Acción no permitida/);
});

test('ENCOLAR: copia sólo los campos permitidos (no comandos arbitrarios)', () => {
  const { cmd } = cola.prepararComando({
    accion: 'hotspot-desbloquear',
    ip: '192.168.1.50',
    nombre: 'Juan',
    comando: '/system reboot',
    extra: 'x',
  });
  assert.equal(cmd.comando, undefined);
  assert.equal(cmd.extra, undefined);
  assert.equal(cmd.accion, 'hotspot-desbloquear');
});

test('ENCOLAR: los campos de ráfaga pasan la lista blanca (no se pierden)', () => {
  // POST /encolar los tenía permitidos desde antes; ahora además se usan.
  const { cmd } = cola.prepararComando({
    accion: 'limitarMegas',
    ip: '192.168.1.50',
    nombre: 'Juan',
    subida: '2M',
    bajada: '5M',
    ordenVelocidad: 'subida-bajada',
    burstSubida: '2M',
    burstBajada: '6M',
    umbralSubida: '768k',
    umbralBajada: '1.5M',
    tiempo: '8',
  });
  assert.equal(cmd.burstSubida, '2M');
  assert.equal(cmd.burstBajada, '6M');
  assert.equal(cmd.umbralSubida, '768k');
  assert.equal(cmd.umbralBajada, '1.5M');
  assert.equal(cmd.tiempo, '8');
});

test('LOTE: hotspot/PPPoE no tumban el resto del /import (un error NO borra todo)', () => {
  // `/import` de RouterOS se corta en la primera línea que falla. Si el router
  // no tiene el paquete hotspot (o el pool `pool-pppoe`), ese comando fallaba
  // y NO se aplicaba nada más: ni los megas, ni la lista `morosos`.
  cola.encolar(APIKEY, { accion: 'hotspot-desbloquear', ip: '192.168.1.50', nombre: 'Juan' });
  cola.encolar(APIKEY, { accion: 'pppoeEliminar', usuario: 'juan' });
  const rsc = rscDe();
  assert.match(rsc, /^:do \{ /, 'va envuelto en :do');
  assert.match(rsc, /on-error=\{ :log warning "StarkGo: no se pudo aplicar bypass Juan" \}/);
  assert.match(rsc, /on-error=\{ :log warning "StarkGo: no se pudo aplicar pppoe borrar juan" \}/);
});

test('LOTE: los comandos críticos (megas / morosos) NO se ignoran si fallan', () => {
  // Estos son los que el operador necesita: si fallan, el lote queda sin
  // confirmar y el VPS lo reintenta (no se pierden en silencio).
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  cola.encolar(APIKEY, {
    accion: 'limitarMegas',
    ip: '192.168.1.50',
    nombre: 'Juan',
    subida: '5M',
    bajada: '10M',
    ordenVelocidad: 'subida-bajada',
  });
  const rsc = rscDe();
  assert.doesNotMatch(rsc, /on-error/);
  assert.match(rsc, /list=morosos/);
  assert.match(rsc, /max-limit=5M\/10M/);
});

test('LOTE: marcarLease (secundario) tampoco tumba los megas', () => {
  cola.encolar(APIKEY, { accion: 'marcarLease', ip: '192.168.1.50', nombre: 'Juan' });
  const rsc = rscDe();
  assert.match(rsc, /^:do \{ :local lid/);
  assert.match(rsc, /on-error=\{ :log warning "StarkGo: no se pudo aplicar marcar lease Juan" \}/);
});

test('ENCOLAR: hotspot-desbloquear arma el bypass del portal', () => {
  cola.encolar(APIKEY, { accion: 'hotspot-desbloquear', ip: '192.168.1.50', nombre: 'Juan' });
  assert.match(rscDe(), /\/ip hotspot ip-binding add address="192\.168\.1\.50" type=bypassed/);
});

// ─────────────────────────────────────────────────────────────
//  3. 'INACTIVO' → SUSPENSIÓN TOTAL (POST /bloquear con suspender=true)
//
//  Simula el handler real de index.js: el corte (address-list `morosos`) va
//  SIEMPRE y, si la app manda `suspender`, además se descarta el portal
//  pendiente y se encola `hotspot-desbloquear` (le devuelve el bypass).
// ─────────────────────────────────────────────────────────────
function pedirBloquear(ip, nombre, { portal = false, suspender = false } = {}) {
  if (!cola.esIpValida(ip)) return 'IP inválida';
  cola.encolar(APIKEY, { accion: 'bloquear', ip, nombre });
  if (suspender) {
    cola.descartarPendiente(APIKEY, (c) => c.accion === 'hotspot-bloquear' && c.nombre === nombre);
    cola.encolar(APIKEY, { accion: 'hotspot-desbloquear', ip, nombre });
  } else if (portal) {
    cola.encolar(APIKEY, { accion: 'hotspot-bloquear', ip, nombre });
  }
  return null;
}

test('INACTIVO: la suspensión total corta el servicio y NO deja portal de pago', () => {
  // Antes, poner un cliente en 'inactivo' NO tocaba el router: el cliente
  // seguía navegando igual. Ahora corta el servicio por completo.
  assert.equal(pedirBloquear('192.168.1.50', 'Juan Perez', { suspender: true }), null);
  const rsc = rscDe();
  // 1. El corte real: la IP entra a la lista `morosos` (regla firewall drop).
  assert.match(rsc, /\/ip firewall address-list add list=morosos address="192\.168\.1\.50"/);
  // 2. Y se le devuelve el bypass para que tampoco vea el portal de pago.
  assert.match(rsc, /\/ip hotspot ip-binding add address="192\.168\.1\.50" type=bypassed/);
  assert.doesNotMatch(rsc, /ip-binding remove/, 'no debe quedar cautivo (sin portal)');
  // 3. El corte NUNCA va envuelto en on-error: si falla, el VPS reintenta.
  assert.doesNotMatch(rsc, /on-error=\{[^}]*list=morosos/);
});

test('INACTIVO: si venía de una mora, se descarta el portal pendiente', () => {
  // Mora con "Portal de pago" encendido: queda pendiente un `hotspot-bloquear`
  // (el que le QUITA el bypass). Si ANTES de que el router baje la cola el
  // cliente pasa a 'inactivo', ese comando ya no debe salir: ganaría el portal
  // en lugar del corte total (el cliente vería la página de pago).
  pedirBloquear('192.168.1.50', 'Juan Perez', { portal: true });
  assert.equal(cola.estadoCola(APIKEY).pendientes, 2, 'corte + portal pendientes');

  pedirBloquear('192.168.1.50', 'Juan Perez', { suspender: true });
  const rsc = rscDe();
  assert.doesNotMatch(rsc, /ip-binding remove/);
  assert.match(rsc, /type=bypassed/);
  assert.match(rsc, /list=morosos/);
});

test('INACTIVO: si el portal YA salió, el bypass lo compensa (queda sin portal)', () => {
  // El router ya bajó el `hotspot-bloquear` (está en vuelo): no se puede
  // descartar. Pero el `hotspot-desbloquear` se suma AL FINAL del mismo lote,
  // así que el estado final en el MikroTik es igual: sin portal de pago.
  pedirBloquear('192.168.1.50', 'Juan Perez', { portal: true });
  cola.tomarLote(APIKEY); // el MikroTik ya lo bajó

  pedirBloquear('192.168.1.50', 'Juan Perez', { suspender: true });
  const rsc = rscDe();
  assert.match(rsc, /type=bypassed/);
  assert.ok(
    rsc.indexOf('type=bypassed') > rsc.indexOf('ip-binding remove'),
    'el bypass se aplica DESPUÉS de quitar el portal'
  );
});

test('INACTIVO: sin IP de antena el corte se descarta (y el VPS responde 400)', () => {
  assert.equal(cola.construirComandos([{ accion: 'bloquear', ip: '', nombre: 'Juan' }]), '');
  assert.equal(pedirBloquear('', 'Juan', { suspender: true }), 'IP inválida');
});

test('MORA: el portal de pago sigue funcionando igual (le quita el bypass)', () => {
  pedirBloquear('192.168.1.50', 'Juan Perez', { portal: true });
  const rsc = rscDe();
  assert.match(rsc, /list=morosos/);
  assert.match(rsc, /\/ip hotspot ip-binding remove/);
  assert.doesNotMatch(rsc, /type=bypassed/);
});

test('MEGAS: una velocidad que RouterOS no entiende se rechaza (no queda en 1M)', () => {
  assert.equal(cola.esVelocidadValida('5M'), true);
  assert.equal(cola.esVelocidadValida('10 Megas'), false);
  assert.match(
    cola.prepararComando({
      accion: 'limitarMegas',
      ip: '192.168.1.50',
      nombre: 'Juan',
      subida: '10 Megas',
      bajada: '20M',
    }).error,
    /Velocidad inválida/
  );
});

// ─────────────────────────────────────────────────────────────
//  5. DIAGNÓSTICO (/cola/diag) — "¿llegó el comando al router?"
// ─────────────────────────────────────────────────────────────
test('DIAG: muestra el .rsc exacto que se le manda al router', () => {
  cola.encolar(APIKEY, {
    accion: 'limitarMegas',
    ip: '192.168.1.50',
    nombre: 'Juan Perez',
    subida: '20M',
    bajada: '50M',
    ordenVelocidad: 'subida-bajada',
  });
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.60', nombre: 'Ana' });

  // Todavía nadie pidió la cola: los 2 comandos están PENDIENTES.
  let d = cola.diagnosticoCola(APIKEY);
  assert.equal(d.pendientes.length, 2);
  assert.equal(d.enVuelo, null);
  assert.match(d.rscPendiente, /max-limit=20M\/50M/);
  assert.match(d.rscPendiente, /list=morosos/);
  assert.equal(d.historial.length, 0);

  // El scheduler del MikroTik pide /cola → el lote queda EN VUELO.
  cola.tomarLote(APIKEY);
  d = cola.diagnosticoCola(APIKEY);
  assert.equal(d.pendientes.length, 0);
  assert.equal(d.enVuelo.comandos, 2);
  assert.equal(d.enVuelo.entregas, 1);
  assert.match(d.enVuelo.rsc, /max-limit=20M\/50M/);
  assert.equal(d.historial.length, 1);
  assert.equal(d.historial[0].confirmado, false);
});

test('DIAG: si el router pide el mismo lote varias veces SIN confirmar, se ve', () => {
  // Este es el síntoma real: el /import del RouterOS falla, así que el
  // MikroTik vuelve a pedir la cola y nunca manda el ack.
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  cola.tomarLote(APIKEY);
  cola.tomarLote(APIKEY);
  cola.tomarLote(APIKEY);

  const d = cola.diagnosticoCola(APIKEY);
  assert.equal(d.enVuelo.entregas, 3, 'el mismo lote se entregó 3 veces');
  assert.equal(d.ultimaConfirmacion, null);
  assert.equal(d.historial[0].confirmado, false);
  assert.equal(cola.estadoCola(APIKEY).enVuelo.entregas, 3);
});

test('DIAG: cuando el router confirma, el historial queda en confirmado', () => {
  cola.encolar(APIKEY, { accion: 'bloquear', ip: '192.168.1.50', nombre: 'Juan' });
  const { lote } = cola.tomarLote(APIKEY);
  cola.confirmarLote(APIKEY, lote.token);

  const d = cola.diagnosticoCola(APIKEY);
  assert.equal(d.enVuelo, null);
  assert.equal(d.historial[0].confirmado, true);
  assert.ok(d.historial[0].confirmadoEn);
  assert.ok(d.ultimaConfirmacion);
});
