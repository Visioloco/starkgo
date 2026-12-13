'use strict';
// ════════════════════════════════════════════════════════════════════
//  ESTADO DE UN COBRO DE ePAYCO — lógica PURA (sin red ni Firestore)
//
//  Vive aparte, igual que `cola.js`, para poder testearla de verdad:
//      cd functions  &&  npm test        →  epayco_estado.test.js
//
//  Lo usa `index.js` en:
//    · `epaycoActivarTransaccion`  (webhook / vuelta del navegador)
//    · `epaycoRevisarVigencia`     (conciliación de reversos/anulaciones)
//    · `epaycoVerificarPagos`      (botón "Verificar estado")
//
//  Códigos de ePayco (`x_cod_response`):
//      1 = Aceptada   ·   3 = Pendiente   ·   2/4/6 = Rechazada/Fallida/Reversada
//  Estados locales que escribe el VPS en `epayco_ordenes/<factura>.estado`:
//      CREADA · PAGADO · PENDIENTE · RECHAZADO · REVERSADO
// ════════════════════════════════════════════════════════════════════

const COD_APROBADA = '1';
const COD_PENDIENTE = '3';
// Códigos que ePayco usa para rechazo / fallo / reverso.
const CODIGOS_MALOS = ['2', '4', '6'];

// Qué dice el estado (texto libre de la API) de un reverso o anulación.
// Se exige que lo diga EXPLÍCITAMENTE: un estado vacío NO alcanza.
const REVERSO_RE = /revers|anulad|refund|devol|rechaz|fallid|declinad|cancel|void/i;

const norm = (v) => String(v == null ? '' : v).trim();

/// ¿La transacción quedó APROBADA? (1 = aceptada)
function esAprobada(codigo) {
  return norm(codigo) === COD_APROBADA;
}

/// ¿La transacción quedó PENDIENTE? (3 = pendiente · efectivo, PSE, etc.)
function esPendiente(codigo) {
  return norm(codigo) === COD_PENDIENTE;
}

/// Estado legible para guardar en `epayco_ordenes/<factura>.estado`.
function estadoDeCodigo(codigo) {
  if (esAprobada(codigo)) return 'PAGADO';
  if (esPendiente(codigo)) return 'PENDIENTE';
  return 'RECHAZADO';
}

/// Estado FINAL a guardar, contemplando reintentos desordenados de ePayco:
///  · un "pendiente" (3) atrasado NO puede deshacer un cobro ya PAGADO, y
///  · un cobro REVERSADO es definitivo (un "aprobado" atrasado no lo revive).
function estadoFinal(estadoPrevio, codigo) {
  const previo = norm(estadoPrevio).toUpperCase();
  if (previo === 'REVERSADO') return 'REVERSADO';
  const nuevo = estadoDeCodigo(codigo);
  if (nuevo === 'PENDIENTE' && previo === 'PAGADO') return 'PAGADO';
  return nuevo;
}

/// ¿ePayco dice que el cobro YA NO está aprobado (reverso / anulación /
/// rechazo)? `estadoApi` es el texto que devuelve la API (`x_transaction_state`)
/// y `codigo`, su `x_cod_response`.
function esReverso(estadoApi, codigo) {
  if (REVERSO_RE.test(norm(estadoApi))) return true;
  return CODIGOS_MALOS.includes(norm(codigo));
}

// ── Recuperar cobros que quedaron SIN `refPayco` ────────────────────
// Caso real (09/11/2026): 69 órdenes quedaron en CREADA con `refPayco: null`
// porque el webhook no llegó nunca. Como toda la conciliación se apoya en la
// ref, la única salida era que el operador copiara el `ref_payco` del panel de
// ePayco — y 69 a mano no es viable. Esto saca los pares del texto pegado.
//
// Nuestra factura tiene forma SG-XXXXXX-XXXXXXXX (6 + 8 alfanuméricos).
const FACTURA_RE = /SG-[A-Za-z0-9]{6}-[A-Za-z0-9]{8}/gi;
// Un `ref_payco` de ePayco es un entero largo (hoy ~9 dígitos). Se exige 6+
// dígitos para no confundirlo con el día de una fecha (2026-09-21).
const MIN_DIGITOS_REF = 6;

/// Saca los pares (factura, ref) de un texto pegado del panel de ePayco.
/// Acepta cualquier formato: CSV, "copiar tabla" de Excel, una fila por cobro,
/// columnas en cualquier orden…
///     SG-o6yXXG-MUA8VJN2;386594168           → SG-o6yXXG-MUA8VJN2 / 386594168
///     386594503 | SG-o6yXXG-MUA93W9V | Ok    → SG-o6yXXG-MUA93W9V / 386594503
/// La ref es el número MÁS LARGO de la línea (el ref_payco siempre es más
/// largo que un monto o un día). Se queda con la PRIMERA ref de cada factura y
/// descarta las líneas sin ref (encabezados, totales, etc.).
function paresFacturaRef(texto) {
  const salida = [];
  const yaEsta = new Set();
  for (const linea of norm(texto).split(/\r?\n/)) {
    const facturas = norm(linea).match(FACTURA_RE);
    if (!facturas || !facturas.length) continue;
    const numeros = (norm(linea).replace(FACTURA_RE, ' ').match(/\d{3,}/g) || []).filter(
      (n) => n.length >= MIN_DIGITOS_REF
    );
    if (!numeros.length) continue;
    const ref = numeros.slice().sort((a, b) => b.length - a.length)[0];
    // ⚠️ NO se pasa a mayúsculas: el ID del documento en Firestore distingue
    // mayúsculas (`SG-o6yXXG-MUA8VJN2`); cambiarlo haría que no exista.
    const factura = norm(facturas[0]);
    const clave = factura.toUpperCase(); // sólo para no repetir la misma
    if (yaEsta.has(clave)) continue;
    yaEsta.add(clave);
    salida.push({ factura, ref });
  }
  return salida;
}

module.exports = {
  COD_APROBADA,
  COD_PENDIENTE,
  CODIGOS_MALOS,
  MIN_DIGITOS_REF,
  esAprobada,
  esPendiente,
  estadoDeCodigo,
  estadoFinal,
  esReverso,
  paresFacturaRef,
};
