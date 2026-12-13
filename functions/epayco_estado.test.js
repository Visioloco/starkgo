// ═══════════════════════════════════════════════════════════
//  Tests del estado de un cobro de ePayco
//
//  `epayco_estado.js` es lógica pura (sin express, Firebase ni red), así
//  que acá se prueba de verdad. `index.js` NO se puede cargar desde un test
//  (necesita `serviceAccountKey.json` y abre el puerto 3000).
//
//      cd functions  &&  npm test
// ═══════════════════════════════════════════════════════════
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  esAprobada,
  esPendiente,
  estadoDeCodigo,
  estadoFinal,
  esReverso,
  paresFacturaRef,
} = require('./epayco_estado');

const SRC = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');

test('EPAYCO: código 1 = aprobada, 3 = pendiente, el resto = rechazada', () => {
  assert.equal(esAprobada('1'), true);
  assert.equal(esAprobada(1), true);
  assert.equal(esAprobada(' 1 '), true);
  assert.equal(esAprobada('3'), false);
  assert.equal(esAprobada(''), false);
  assert.equal(esAprobada(undefined), false);

  assert.equal(esPendiente('3'), true);
  assert.equal(esPendiente('1'), false);

  assert.equal(estadoDeCodigo('1'), 'PAGADO');
  assert.equal(estadoDeCodigo('3'), 'PENDIENTE');
  assert.equal(estadoDeCodigo('2'), 'RECHAZADO');
  assert.equal(estadoDeCodigo('4'), 'RECHAZADO');
  assert.equal(estadoDeCodigo('6'), 'RECHAZADO');
  assert.equal(estadoDeCodigo(''), 'RECHAZADO');
});

test('EPAYCO: un "pendiente" atrasado NO deshace un cobro PAGADO', () => {
  // ePayco reintenta las notificaciones y pueden llegar desordenadas.
  assert.equal(estadoFinal('PAGADO', '3'), 'PAGADO');
  assert.equal(estadoFinal('pagado', '3'), 'PAGADO');
  // Un pago aprobado sí se registra.
  assert.equal(estadoFinal('PENDIENTE', '1'), 'PAGADO');
  assert.equal(estadoFinal('CREADA', '1'), 'PAGADO');
  // Y un rechazo real se registra (es lo que pasa si falla la tarjeta).
  assert.equal(estadoFinal('PENDIENTE', '2'), 'RECHAZADO');
});

test('EPAYCO: un cobro REVERSADO no revive con una notificación atrasada', () => {
  assert.equal(estadoFinal('REVERSADO', '1'), 'REVERSADO');
  assert.equal(estadoFinal('REVERSADO', '3'), 'REVERSADO');
  assert.equal(estadoFinal('', '1'), 'PAGADO');
});

test('EPAYCO: se detecta reverso/anulación sólo si ePayco lo dice', () => {
  assert.equal(esReverso('Reversada', ''), true);
  assert.equal(esReverso('REVERSADA', null), true);
  assert.equal(esReverso('Anulada', ''), true);
  assert.equal(esReverso('Refund', ''), true);
  assert.equal(esReverso('Devolución', ''), true);
  assert.equal(esReverso('Rechazada', ''), true);
  assert.equal(esReverso('Fallida', ''), true);
  assert.equal(esReverso('', '2'), true);
  assert.equal(esReverso('', '4'), true);
  assert.equal(esReverso('', '6'), true);
  // ⚠️ Pendiente / aprobada / vacío NO son reverso (no se debe cortar nada).
  assert.equal(esReverso('Pendiente', '3'), false);
  assert.equal(esReverso('Aceptada', '1'), false);
  assert.equal(esReverso('', ''), false);
  assert.equal(esReverso(undefined, undefined), false);
});

test('EPAYCO: index.js usa el módulo (una sola fuente de verdad)', () => {
  assert.match(SRC, /require\('\.\/epayco_estado'\)/);
  // `epaycoAprobada` / `epaycoPendiente` tienen que delegar, no reimplementar.
  assert.match(SRC, /const epaycoAprobada = \(codigo\) => esAprobada\(codigo\)/);
  assert.match(SRC, /const epaycoPendiente = \(codigo\) => esPendiente\(codigo\)/);
  assert.match(SRC, /estadoNuevo = estadoFinal\(estadoActual, codigo\)/);
});

test('EPAYCO: el webhook NO activa sin firma válida ni confirmación de la API', () => {
  // El endpoint /epayco/confirmacion no pide sesión: cualquiera puede hacerle
  // un POST con x_cod_response=1. Tiene que exigir firma o consulta a la API.
  assert.match(SRC, /app\.post\('\/epayco\/confirmacion'/);
  assert.match(SRC, /apiOk = !!\(det && det\.ok\)/);
  assert.match(SRC, /if \(!firmaOk && !apiOk\)/);
  // Y la vuelta del navegador (GET) también.
  assert.match(SRC, /app\.get\('\/epayco\/respuesta'/);
  assert.match(SRC, /if \(epaycoAprobada\(codigo\) && !firmaOk\)/);
});

test('EPAYCO: la vuelta del navegador guarda refPayco (pago en efectivo)', () => {
  // Sin `refPayco` en la orden, "Verificar estado" no puede consultarle nada a
  // ePayco: un pago en efectivo acreditado horas después se perdía.
  assert.match(SRC, /const idInvHint = String\(d\.x_extra3 \|\| d\.x_id_invoice \|\| ''\)\.trim\(\)/);
  assert.match(SRC, /refPayco: refPayco \|\| null/);
  // El checkout manda uid / planId / factura como extras.
  assert.match(SRC, /extra1: String\(\(orden && orden\.uid\) \|\| ''\)/);
  assert.match(SRC, /extra2: String\(\(orden && orden\.planId\) \|\| ''\)/);
  assert.match(SRC, /extra3: String\(factura \|\| ''\)/);
});

test('EPAYCO: hay conciliación de reversos (panel de ePayco)', () => {
  assert.match(SRC, /async function epaycoRevisarVigencia/);
  assert.match(SRC, /app\.get\('\/epayco\/reconciliar'/);
  // Por defecto NO se corta la membresía sola: hay que prender `revertirAuto`.
  assert.match(SRC, /if \(cfg && cfg\.revertirAuto && o\.uid\)/);
  assert.match(SRC, /revertirAuto:/);
});

test('EPAYCO: la conciliación automática existe y está acotada', () => {
  assert.match(SRC, /async function conciliarEpayco/);
  assert.match(SRC, /conciliandoEpayco/); // candado anti-solapamiento
  assert.match(SRC, /conciliarAuto/); // se puede apagar desde Firestore
  // Tope de órdenes por vuelta (no puede golpear la API sin límite).
  assert.match(SRC, /limite = 20, dias = 10/);
});

test('EPAYCO: "Verificar estado" mira los pagos MÁS NUEVOS primero', () => {
  // Firestore sin orderBy devuelve por ID: con limit(25) se quedaban afuera
  // los cobros recientes (justo los que el cliente está reclamando).
  assert.match(SRC, /\.limit\(50\)/);
  assert.match(SRC, /const docs = snap\.docs\s*\n\s*\.slice\(\)\s*\n\s*\.sort\(/);
});

// ── Marcador de despliegue ──────────────────────────────────────────
// Subir `index.js` al VPS y olvidarse de reiniciar (o subir el archivo
// equivocado) es el error más común. `GET /` publica qué endpoints tiene
// cargados ESTE proceso: si falta el marcador, el VPS está viejo.
test('EPAYCO: GET / publica un marcador para saber si el VPS está al día', () => {
  assert.match(SRC, /endpoints_epayco:/);
  assert.match(SRC, /'\/epayco\/reconciliar'/);
});

// ── El servidor NO puede morir porque falte un archivo ──────────────
// Pasó de verdad (31/10/2026): se subió `index.js` sin `epayco_estado.js` y
// el VPS entró en bucle de reinicio (`Cannot find module './epayco_estado'`,
// 101 reinicios, puerto 3000 muerto) → la app decía "no se pudo conectar con
// el servidor" en TODAS las pantallas. El require va dentro de un try/catch
// con una copia interna de la lógica.
test('EPAYCO: si falta ./epayco_estado.js el servidor arranca igual', () => {
  assert.match(
    SRC,
    /try\s*\{\s*\n\s*\(\{\s*esAprobada[\s\S]{0,200}require\('\.\/epayco_estado'\)/,
    'el require de ./epayco_estado debe estar dentro de un try/catch'
  );
  assert.match(
    SRC,
    /No pude cargar \.\/epayco_estado\.js/,
    'falta el aviso en el log cuando no se pudo cargar el módulo'
  );
  // La copia interna tiene que respetar LAS MISMAS reglas que el módulo:
  // un "pendiente" atrasado no deshace un PAGADO.
  assert.match(SRC, /if \(nuevo === 'PENDIENTE' && previo === 'PAGADO'\) return 'PAGADO';/);
  assert.match(SRC, /if \(previo === 'REVERSADO'\) return 'REVERSADO';/);
});

// ── Recuperar cobros que quedaron SIN `refPayco` ────────────────────
// Caso real (09/11/2026): 69 órdenes seguidas quedaron en CREADA con
// `refPayco: null` y `origen: null` porque el webhook de ePayco nunca llegó
// (último con confirmación: 21/09/2026). Como "Verificar estado",
// /epayco/reconciliar y el cron sólo le consultan la API a una orden CON
// `refPayco`, esas compras no se podían reparar NI siquiera a mano: el
// operador veía el cobro aprobado en el panel de ePayco y no había forma de
// acreditarlo. Ahora se pasa el `ref_payco` del panel.
test('EPAYCO: /epayco/reparar acepta el ref_payco del panel (&ref=)', () => {
  assert.match(SRC, /const refManual = String\(req\.query\.ref \|\| req\.query\.refPayco \|\| ''\)\.trim\(\)/);
  // Se completa `o.refPayco` para que el resto del flujo (consulta a la API,
  // estado PAGADO, idempotencia `pago_<ref>`) funcione igual que siempre.
  assert.match(SRC, /o\.refPayco = refManual/);
  // Y queda GUARDADA en la orden: desde ahí la conciliación la ve sola.
  assert.match(SRC, /\.\.\.\(refLocal \? \{ refPayco: refLocal \} : \{\}\)/);
  assert.match(SRC, /\.\.\.\(refPayco \? \{ refPayco \} : \{\}\)/);
});

test('EPAYCO: la ref que manda soporte no puede duplicar la activación', () => {
  // Sólo dígitos: el `ref_payco` de ePayco es un entero.
  assert.match(SRC, /if \(!\/\^\\d\{3,\}\$\/\.test\(refManual\)\)/);
  // Si la orden YA tiene otra ref, se rechaza salvo `&pisarRef=1` explícito
  // (dos refs = dos claves `pago_<ref>` = dos meses regalados).
  assert.match(SRC, /const pisarRef = aBool\(req\.query\.pisarRef\)/);
  assert.match(SRC, /refGuardada !== refManual && !pisarRef/);
  assert.match(SRC, /se PISA la ref de \$\{factura\}/);
});

// ── Config de ePayco sin abrir la consola de Firebase ───────────────
test('EPAYCO: /epayco/config permite cambiar modo/moneda/llaves por HTTP', () => {
  assert.match(SRC, /app\.get\('\/epayco\/config'/);
  assert.match(SRC, /app\.post\('\/epayco\/config'/);
  // Valida `modo` antes de escribir (test = simula · live = cobra de verdad).
  assert.match(SRC, /no es válido \(usá test o live\)/);
  // Escribe en Firestore y RELEE al toque (no espera el cache de 15 s).
  assert.match(
    SRC,
    /await db\.collection\('config_pagos'\)\.doc\('epayco'\)\.set\(cambios, \{ merge: true \}\)/
  );
  assert.match(SRC, /const cfg = await refrescarConfigEpayco\(\{ forzar: true \}\)/);
  // Queda publicado en GET / para saber si el VPS ya tiene este código.
  assert.match(SRC, /endpoints_epayco: \[/);
  assert.match(SRC, /'\/epayco\/config',/);
});

test('EPAYCO: el checkout sólo pide TEST=false en modo live', () => {
  // ESTE es el interruptor que explica el bug del 09/11/2026: con `modo=live`
  // y llaves de sandbox, ePayco rechaza el cobro y no notifica nada.
  assert.match(SRC, /var TEST = \$\{cfg\.modo === 'live' \? 'false' : 'true'\}/);
  assert.match(SRC, /checkoutUsaTest: cfg\.modo !== 'live'/);
});

// ── Reparar 69 cobros trabados: en LOTE y con simulación previa ──────
// Leer 69 `ref_payco` del panel y pegar uno por uno no es viable: se pega el
// texto tal cual sale del panel y el parser saca los pares.
test('EPAYCO: se sacan los pares (factura, ref) del texto del panel', () => {
  // CSV con punto y coma (lo que exporta el panel).
  assert.deepEqual(paresFacturaRef('SG-o6yXXG-MUA8VJN2;386594168'), [
    { factura: 'SG-o6yXXG-MUA8VJN2', ref: '386594168' },
  ]);
  // Copiar/pegar de una tabla: columnas en cualquier orden y con fecha y monto
  // alrededor. La ref es el número MÁS LARGO (el monto 124500 y el día 21 se
  // descartan).
  assert.deepEqual(paresFacturaRef('386594503 | 21/09/2026 | SG-o6yXXG-MUA93W9V | 124500 | Aceptada'), [
    { factura: 'SG-o6yXXG-MUA93W9V', ref: '386594503' },
  ]);
  // Varias líneas, encabezado, repetidas y basura de por medio. Ojo: el ID se
  // respeta TAL CUAL (Firestore distingue mayúsculas) y se deduplica sin
  // importar el caso.
  const texto = [
    'Factura;Valor;Ref_payco',
    'SG-eSz3gd-MUAPHZFH;8;386621824',
    'SG-eSz3gd-MUAPHZFH;8;386621824',
    'SG-ESZ3GD-MUAPHZFH;8;386621999',
    'TOTAL;;',
    'SG-o6yXXG-MUA8VJN2;15;386594168',
  ].join('\n');
  assert.deepEqual(paresFacturaRef(texto), [
    { factura: 'SG-eSz3gd-MUAPHZFH', ref: '386621824' },
    { factura: 'SG-o6yXXG-MUA8VJN2', ref: '386594168' },
  ]);
  // Sin factura o sin número: no se inventa nada.
  assert.deepEqual(paresFacturaRef('386594168'), []);
  assert.deepEqual(paresFacturaRef('SG-o6yXXG-MUA8VJN2'), []);
  assert.deepEqual(paresFacturaRef(''), []);
  assert.deepEqual(paresFacturaRef(null), []);
});

test('EPAYCO: el lote acepta texto pegado o JSON (formatos reales del panel)', () => {
  // `paresDeLote` vive en index.js, que NO se puede cargar en un test (abre el
  // puerto 3000 y pide serviceAccountKey.json). Pero es una función PURA, así
  // que se evalúa el texto TAL CUAL está escrito en el archivo: si alguien la
  // cambia o la borra, este test lo detecta.
  const bloque = SRC.match(/function paresDeLote\(cuerpo\) \{[\s\S]*?\r?\n\}/);
  assert.ok(bloque, 'no encontré function paresDeLote en index.js');
  const paresDeLote = new Function(
    'paresFacturaRef',
    `${bloque[0]}\nreturn paresDeLote;`
  )(paresFacturaRef);

  const FAC = 'SG-o6yXXG-MUA8VJN2';
  // 1) Texto pegado del panel (lo más cómodo para 69 cobros).
  assert.deepEqual(paresDeLote(`${FAC};386594168\nSG-eSz3gd-MUAPHZFH;386621824`), [
    { factura: FAC, ref: '386594168' },
    { factura: 'SG-eSz3gd-MUAPHZFH', ref: '386621824' },
  ]);
  // 2) JSON con lista de pares.
  assert.deepEqual(paresDeLote({ refs: [{ factura: FAC, ref: 386594168 }] }), [
    { factura: FAC, ref: '386594168' },
  ]);
  // 3) JSON con mapa factura → ref.
  assert.deepEqual(paresDeLote({ facturas: { [FAC]: '386594168' } }), [
    { factura: FAC, ref: '386594168' },
  ]);
  // 4) Una sola, con el nombre que usa el panel (`ref_payco`).
  assert.deepEqual(paresDeLote({ factura: FAC, ref_payco: '386594168' }), [
    { factura: FAC, ref: '386594168' },
  ]);
  // Sin ref o sin factura NO se inventa un par (activaría la compra equivocada).
  assert.deepEqual(paresDeLote({ refs: [{ factura: FAC }, { ref: '386594168' }] }), []);
  assert.deepEqual(paresDeLote(null), []);
  assert.deepEqual(paresDeLote(''), []);
});

test('EPAYCO: POST /epayco/reparar repara en lote reusando el mismo núcleo', () => {
  // Un solo lugar decide cómo se repara (GET de a una / POST en lote): si se
  // duplica, uno de los dos se queda atrás y vuelve el bug.
  assert.match(SRC, /async function repararFacturaEpayco\(/);
  assert.match(SRC, /app\.post\('\/epayco\/reparar'/);
  assert.match(SRC, /await repararFacturaEpayco\(p\.factura, \{/);
  assert.match(SRC, /paresFacturaRef/);
  // Acepta el texto pegado (CSV) además de JSON.
  assert.match(SRC, /express\.text\(\{ type: \['text\/plain', 'text\/csv'\]/);
  // Tope: cada factura cuesta una consulta a la API.
  assert.match(SRC, /const TOPE_LOTE = 200;/);
});

test('EPAYCO: se puede simular la reparación sin escribir nada (&dry=1)', () => {
  const dry = /const dry = aBool\(req\.query\.dry\) \|\| aBool\(req\.query\.simular\);/;
  assert.match(SRC, dry);
  // Las dos escrituras (PAGADO y activado) quedan detrás de `!dry`.
  assert.match(SRC, /if \(estado !== 'PAGADO' && !dry\) \{/);
  assert.match(SRC, /if \(dry\) \{\r?\n    return \{\r?\n      http: 200,\r?\n      ok: true,/);
});

test('EPAYCO: no se activa una ref que pertenece a OTRA factura', () => {
  // Al copiar del panel es fácil agarrar la ref de al lado: la API devuelve la
  // factura que ePayco tiene guardada, así que se compara antes de activar.
  assert.match(SRC, /const facturaEpayco = det && det\.idInvoice \? String\(det\.idInvoice\)\.trim\(\) : '';/);
  assert.match(SRC, /La ref \$\{refLocal\} es de la factura \$\{facturaEpayco\}, no de \$\{factura\}/);
});

test('EPAYCO: la API distingue "no existe la ref" de "existe y no está pagada"', () => {
  // `referencePayco invalid` (success:false) NO es un cobro pendiente, y para
  // soporte la diferencia es todo: por eso se guarda el error tal cual.
  assert.match(SRC, /const errorApi =/);
  assert.match(SRC, /json\.success === false/);
  // ¿ePayco la marcó como cobro de PRUEBA? Se publica para no confundir un
  // pago real con uno de sandbox.
  assert.match(SRC, /const testRequest = String\(/);
  assert.match(SRC, /prueba: det && det\.testRequest \? det\.testRequest : null,/);
});
