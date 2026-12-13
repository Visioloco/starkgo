'use strict';

// ════════════════════════════════════════════════════════════════════
//  Tests del cerebro del monitor 24/7 (functions/monitor_mikrotik.js)
//
//      cd functions && npm test
//
//  Lo que se verifica acá es EXACTAMENTE lo que va a notificar el VPS con
//  la app cerrada. Si un test falla, el operador recibe (o deja de recibir)
//  un aviso que no corresponde: falsos positivos de "sin internet" a las 3
//  de la mañana son el peor bug posible en este módulo.
// ════════════════════════════════════════════════════════════════════

const test = require('node:test');
const assert = require('node:assert');

const {
  estadoVacio,
  textoDeDuracion,
  evaluarEnlace,
  evaluarClientes,
  evaluarAntenas,
  evaluarTodo,
  saludDe,
  resumenServicio,
  tituloNotificacion,
} = require('./monitor_mikrotik');

const T0 = Date.UTC(2026, 0, 10, 12, 0, 0); // base fija (no depende del reloj)
const SEG = 1000;

/** Lectura de enlace "todo bien". */
const enlaceOk = () => ({ nombre: 'ether1', activa: true, hayInternet: true, detalle: 'ether1' });

/** Corre `n` ciclos de enlace con la misma lectura, devolviendo el previo final. */
function correrEnlace(lecturas, opciones) {
  let previo = null;
  const alertas = [];
  let estado = null;
  let ahora = T0;
  for (const l of lecturas) {
    const r = evaluarEnlace(previo, l, ahora, opciones);
    previo = r.previo;
    estado = r.estado;
    alertas.push(...r.alertas);
    ahora += 30 * SEG;
  }
  return { previo, estado, alertas };
}

// ─────────────────────────────────────────────────────────────
//  ENLACE / INTERNET
// ─────────────────────────────────────────────────────────────

test('enlace: nunca visto arriba NO avisa (router apagado al arrancar)', () => {
  const { estado, alertas } = correrEnlace([
    { nombre: 'ether1', activa: false, hayInternet: false },
    { nombre: 'ether1', activa: false, hayInternet: false },
    { nombre: 'ether1', activa: false, hayInternet: false },
  ]);
  assert.strictEqual(alertas.length, 0);
  assert.strictEqual(estado.tipo, 'sinDatos');
});

test('enlace: sin ningún dato real NO avisa y conserva el último estado', () => {
  const primera = correrEnlace([enlaceOk()]);
  const r = evaluarEnlace(primera.previo, { nombre: 'ether1' }, T0 + 60 * SEG);
  assert.strictEqual(r.alertas.length, 0);
  assert.strictEqual(r.estado.tipo, 'enLinea');
  assert.strictEqual(r.estado.internet, null);
});

test('enlace: se cae → un solo wan_caida (no repite en cada ciclo)', () => {
  const caido = { nombre: 'ether1', activa: true, hayInternet: false };
  const { estado, alertas } = correrEnlace([
    enlaceOk(),
    caido,
    caido,
    caido,
    caido,
  ]);
  assert.strictEqual(estado.tipo, 'caida');
  const caidas = alertas.filter((a) => a.tipo === 'wan_caida');
  assert.strictEqual(caidas.length, 1);
  assert.match(caidas[0].texto, /Sin internet/);
});

test('enlace: interfaz up pero sin internet = CAÍDA (el puerto no miente solo)', () => {
  const r = correrEnlace([
    enlaceOk(),
    { nombre: 'pppoe-out1', activa: true, hayInternet: false },
    { nombre: 'pppoe-out1', activa: true, hayInternet: false },
  ]);
  assert.strictEqual(r.estado.tipo, 'caida');
  assert.strictEqual(r.alertas.filter((a) => a.tipo === 'wan_caida').length, 1);
});

test('enlace: vuelve → wan_recuperada una sola vez', () => {
  const r = correrEnlace([
    enlaceOk(),
    { nombre: 'ether1', activa: false, hayInternet: false },
    { nombre: 'ether1', activa: false, hayInternet: false },
    enlaceOk(),
    enlaceOk(),
  ]);
  const recuperadas = r.alertas.filter((a) => a.tipo === 'wan_recuperada');
  assert.strictEqual(recuperadas.length, 1);
  assert.strictEqual(r.estado.tipo, 'enLinea');
});

test('enlace: 2 lecturas + 15 s de gracia antes de declarar la caída', () => {
  // Un solo ciclo de fallo no alcanza.
  const uno = correrEnlace([enlaceOk(), { nombre: 'ether1', activa: false, hayInternet: false }]);
  assert.strictEqual(uno.estado.tipo, 'enLinea');
  assert.strictEqual(uno.alertas.length, 0);

  // Dos fallos seguidos pero en el mismo instante (sin gracia) tampoco.
  let previo = correrEnlace([enlaceOk()]).previo;
  const a = evaluarEnlace(previo, { nombre: 'ether1', activa: false, hayInternet: false }, T0 + 10 * SEG);
  const b = evaluarEnlace(a.previo, { nombre: 'ether1', activa: false, hayInternet: false }, T0 + 12 * SEG);
  assert.strictEqual(b.alertas.length, 0);

  // Con 16 s acumulados sí.
  const c = evaluarEnlace(b.previo, { nombre: 'ether1', activa: false, hayInternet: false }, T0 + 26 * SEG);
  assert.strictEqual(c.estado.tipo, 'caida');
  assert.strictEqual(c.alertas.filter((x) => x.tipo === 'wan_caida').length, 1);
});

test('enlace: el estado sobrevive a un reinicio del VPS (JSON round-trip)', () => {
  const primera = correrEnlace([enlaceOk()]);
  const guardado = JSON.parse(JSON.stringify(primera.previo));
  const r = evaluarEnlace(guardado, { nombre: 'ether1', activa: false, hayInternet: false }, T0 + 120 * SEG);
  assert.strictEqual(r.previo.visto, true); // sigue sabiendo que estuvo arriba
  assert.strictEqual(r.previo.fallos, 1);
});


// ─────────────────────────────────────────────────────────────
//  CLIENTES
// ─────────────────────────────────────────────────────────────

const cli = (presente, extra) =>
  Object.assign(
    { id: 'c1', nombre: 'Juan Pérez', ip: '10.10.15.20', presente, origen: 'dhcp' },
    extra || {}
  );

/** Corre ciclos de clientes sobre el mismo conjunto de previos. */
function correrClientes(ciclos, opciones, permitirAvisos) {
  let previos = {};
  const alertas = [];
  const estados = [];
  let ahora = T0;
  for (const lecturas of ciclos) {
    const r = evaluarClientes(previos, lecturas, ahora, opciones, permitirAvisos);
    previos = r.previos;
    alertas.push(...r.alertas);
    estados.length = 0;
    estados.push(...r.estados);
    ahora += 60 * SEG;
  }
  return { previos, alertas, estado: estados[0] };
}

test('cliente: nunca visto conectado NO avisa (datos incompletos / IP de relleno)', () => {
  const r = correrClientes([[cli(false)], [cli(false)], [cli(false)]], { graciaMs: 0 });
  assert.strictEqual(r.alertas.length, 0);
  assert.strictEqual(r.estado.tipo, 'sinDatos');
});

test('cliente: 3 lecturas sin verlo → UN cliente_caido y recuperación una sola vez', () => {
  const r = correrClientes(
    [[cli(true)], [cli(false)], [cli(false)], [cli(false)], [cli(false)], [cli(true)], [cli(true)]],
    { confirmaciones: 3, graciaMs: 0 }
  );
  const caidos = r.alertas.filter((a) => a.tipo === 'cliente_caido');
  const vueltos = r.alertas.filter((a) => a.tipo === 'cliente_restablecido');
  assert.strictEqual(caidos.length, 1);
  assert.strictEqual(vueltos.length, 1);
  assert.match(caidos[0].texto, /Juan Pérez \(10\.10\.15\.20\) se desconectó/);
  assert.strictEqual(r.estado.tipo, 'conectado');
});

test('cliente: lectura no confirmada NO lo da por caído', () => {
  const r = correrClientes(
    [
      [cli(true)],
      [cli(false, { origen: 'ninguno' })],
      [cli(false, { origen: 'ninguno' })],
      [cli(false, { origen: 'ninguno' })],
    ],
    { confirmaciones: 3, graciaMs: 0 }
  );
  assert.strictEqual(r.alertas.length, 0);
  assert.strictEqual(r.estado.tipo, 'conectado'); // se mantiene lo último sabido
});

test('cliente: permitirAvisos=false marca el estado pero NO notifica', () => {
  const r = correrClientes(
    [[cli(true)], [cli(false)], [cli(false)], [cli(false)]],
    { confirmaciones: 3, graciaMs: 0 },
    false
  );
  assert.strictEqual(r.alertas.length, 0);
  assert.strictEqual(r.estado.tipo, 'desconectado');
});

test('cliente: un ciclo "sin datos" no borra la caída ya avisada', () => {
  const r = correrClientes(
    [
      [cli(true)],
      [cli(false)],
      [cli(false)],
      [cli(false)], // caído + avisado
      [cli(false, { origen: 'ninguno' })], // no se pudo leer
    ],
    { confirmaciones: 3, graciaMs: 0 }
  );
  assert.strictEqual(r.alertas.filter((a) => a.tipo === 'cliente_caido').length, 1);
  assert.strictEqual(r.estado.tipo, 'desconectado');
});

// ─────────────────────────────────────────────────────────────
//  ANTENAS
// ─────────────────────────────────────────────────────────────

const ant = (presente, extra) =>
  Object.assign(
    { id: 'a1', nombre: 'Antena Sur', ip: '10.10.15.30', presente, confiable: true },
    extra || {}
  );

function correrAntenas(ciclos, opciones) {
  let previos = {};
  const alertas = [];
  let estado = null;
  let ahora = T0;
  for (const lecturas of ciclos) {
    const r = evaluarAntenas(previos, lecturas, ahora, opciones);
    previos = r.previos;
    alertas.push(...r.alertas);
    estado = r.estados[0];
    ahora += 60 * SEG;
  }
  return { previos, alertas, estado };
}

test('antena: 3 lecturas sin verla → apagada; al volver → encendida', () => {
  const r = correrAntenas(
    [[ant(true)], [ant(false)], [ant(false)], [ant(false)], [ant(true)]],
    { confirmaciones: 3, graciaMs: 0 }
  );
  assert.strictEqual(r.alertas.filter((a) => a.tipo === 'apagada').length, 1);
  assert.strictEqual(r.alertas.filter((a) => a.tipo === 'encendida').length, 1);
  assert.strictEqual(r.estado.tipo, 'enLinea');
});

test('antena: reinicio detectado por el uptime (avisa una sola vez)', () => {
  const r = correrAntenas([
    [ant(true, { uptime: 86400 })],
    [ant(true, { uptime: 87000 })],
    [ant(true, { uptime: 20 })], // arrancó de nuevo
    [ant(true, { uptime: 80 })],
  ]);
  assert.strictEqual(r.alertas.filter((a) => a.tipo === 'reiniciada').length, 1);
});

test('antena: lectura no confiable no la declara apagada', () => {
  const r = correrAntenas([
    [ant(true)],
    [ant(false, { confiable: false })],
    [ant(false, { confiable: false })],
    [ant(false, { confiable: false })],
  ]);
  assert.strictEqual(r.alertas.length, 0);
  assert.strictEqual(r.estado.tipo, 'enLinea');
});

// ─────────────────────────────────────────────────────────────
//  CICLO COMPLETO / SEMÁFORO
// ─────────────────────────────────────────────────────────────

test('evaluarTodo: con la WAN caída NO avisa clientes uno por uno (causa, no consecuencia)', () => {
  const opciones = {
    enlace: { confirmaciones: 2, graciaMs: 0, enfriamientoMs: 0 },
    cliente: { confirmaciones: 3, graciaMs: 0, enfriamientoMs: 0 },
    antena: { confirmaciones: 3, graciaMs: 0, enfriamientoMs: 0 },
  };
  const arriba = { nombre: 'ether1', activa: true, hayInternet: true };
  const abajo = { nombre: 'ether1', activa: false, hayInternet: false };
  // 1er ciclo todo bien (el monitor "aprende" el estado sano), después se cae.
  const ciclos = [
    { enlace: arriba, clientes: [cli(true)], antenas: [] },
    { enlace: abajo, clientes: [cli(false)], antenas: [] },
    { enlace: abajo, clientes: [cli(false)], antenas: [] },
    { enlace: abajo, clientes: [cli(false)], antenas: [] },
    { enlace: abajo, clientes: [cli(false)], antenas: [] },
  ];
  let estado = estadoVacio();
  let ahora = T0;
  const todas = [];
  for (const lecturas of ciclos) {
    const r = evaluarTodo({ estado, lecturas, ahora, opciones });
    estado = r.estado;
    todas.push(...r.alertas);
    ahora += 60 * SEG;
  }
  assert.strictEqual(todas.filter((a) => a.tipo === 'wan_caida').length, 1);
  assert.strictEqual(todas.filter((a) => a.tipo === 'cliente_caido').length, 0);
});

test('evaluarTodo: sin WAN caída sí avisa los clientes que se caen', () => {
  const opciones = {
    enlace: { confirmaciones: 2, graciaMs: 0, enfriamientoMs: 0 },
    cliente: { confirmaciones: 3, graciaMs: 0, enfriamientoMs: 0 },
    antena: { confirmaciones: 3, graciaMs: 0, enfriamientoMs: 0 },
  };
  let estado = estadoVacio();
  let ahora = T0;
  const todas = [];
  const ciclos = [[cli(true)], [cli(false)], [cli(false)], [cli(false)]];
  for (const clientes of ciclos) {
    const r = evaluarTodo({
      estado,
      lecturas: {
        enlace: { nombre: 'ether1', activa: true, hayInternet: true },
        clientes,
        antenas: [],
      },
      ahora,
      opciones,
    });
    estado = r.estado;
    todas.push(...r.alertas);
    ahora += 60 * SEG;
  }
  assert.strictEqual(todas.filter((a) => a.tipo === 'cliente_caido').length, 1);
});

test('salud y resumen: crítico por WAN caída, degradado por cliente', () => {
  const critico = { enlace: { tipo: 'caida' }, clientes: [], antenas: [] };
  assert.strictEqual(saludDe(critico), 'critico');
  assert.match(resumenServicio(critico), /SIN INTERNET/);

  const criticoAntena = {
    enlace: { tipo: 'enLinea' },
    clientes: [],
    antenas: [{ tipo: 'apagada' }],
  };
  assert.strictEqual(saludDe(criticoAntena), 'critico');
  assert.match(resumenServicio(criticoAntena), /1 antena caída/);

  const degradado = {
    enlace: { tipo: 'enLinea' },
    clientes: [{ tipo: 'desconectado' }, { tipo: 'conectado' }],
    antenas: [],
  };
  assert.strictEqual(saludDe(degradado), 'degradado');
  assert.match(resumenServicio(degradado), /1 cliente sin conexión/);

  const ok = {
    enlace: { tipo: 'enLinea' },
    clientes: [{ tipo: 'conectado' }, { tipo: 'conectado' }],
    antenas: [{ tipo: 'enLinea' }],
  };
  assert.strictEqual(saludDe(ok), 'ok');
  assert.match(resumenServicio(ok), /Todo en orden · 2 clientes conectados/);
});

test('tituloNotificacion: se lee claro en la barra del teléfono', () => {
  assert.strictEqual(tituloNotificacion({ tipo: 'wan_caida' }), '🌐 SIN INTERNET');
  assert.strictEqual(tituloNotificacion({ tipo: 'wan_recuperada' }), '✅ Internet restablecido');
  assert.strictEqual(
    tituloNotificacion({ tipo: 'cliente_caido', nombre: 'Juan Pérez' }),
    '📴 Juan Pérez sin conexión'
  );
  assert.strictEqual(
    tituloNotificacion({ tipo: 'apagada', nombre: 'Antena Sur' }),
    '🔌 Antena Sur apagada'
  );
  assert.strictEqual(tituloNotificacion({}), '⚠️ Aviso del MikroTik');
});

test('textoDeDuracion: segundos, minutos, horas y días', () => {
  assert.strictEqual(textoDeDuracion(35 * SEG), '35s');
  assert.strictEqual(textoDeDuracion(4 * 60 * SEG), '4m');
  assert.strictEqual(textoDeDuracion(130 * 60 * SEG), '2h 10m');
  assert.strictEqual(textoDeDuracion(26 * 3600 * SEG), '1d 2h');
});

