// ═══════════════════════════════════════════════════════════
//  Tests de los mensajes automáticos (WhatsApp / Evolution API)
//
//  mensajes.js NO se puede cargar desde un test (arranca express + Firebase
//  + cron en el puerto 3001), así que estos tests leen el código fuente y
//  vigilan las reglas críticas de negocio.
// ═══════════════════════════════════════════════════════════
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, 'mensajes.js'), 'utf8');

test('MENSAJES: el switch "Mensajes automáticos" apagado corta los 4 envíos', () => {
  // Los 4 flujos (recordatorios, pasar a mora, corte y cobros Starlinks)
  // tienen que respetar el switch de la app (Config Evolution API →
  // config_empresa/{uid}.mensajesAutomaticos).
  const tolerantes =
    (SRC.match(
      /config\.mensajesAutomaticos === false \|\| String\(config\.mensajesAutomaticos\)\.toLowerCase\(\) == 'false'/g
    ) || []).length;
  assert.equal(tolerantes, 4, 'los 4 chequeos deben existir y ser tolerantes');

  // Y NO puede quedar la comparación estricta vieja: si el valor estaba
  // guardado como texto ("false") no lo detectaba y enviaba igual.
  const estrictos = (SRC.match(/config\.mensajesAutomaticos === false\)/g) || []).length;
  assert.equal(estrictos, 0, 'no debe quedar el chequeo estricto `=== false)`');
});

test('MENSAJES: mora y corte automáticos siguen DESACTIVADOS (los decide el técnico)', () => {
  // El corte automático encolaba bloqueos en el MikroTik sin que el técnico
  // lo pida. Tiene que quedar comentado.
  assert.match(SRC, /CORTE Y MORA AUTOM[ÁA]TICOS DESACTIVADOS/);
  assert.doesNotMatch(SRC, /^cron\.schedule\('0 14 \* \* \*'/m);
});

test('MENSAJES: solo hay 2 cron activos (recordatorios 1PM y cobros Starlinks 8AM)', () => {
  const activos = (SRC.match(/^cron\.schedule\(/gm) || []).length;
  assert.equal(activos, 2, 'recordatorios + starlinks');
  assert.match(SRC, /cron\.schedule\('0 13 \* \* \*'/);
  assert.match(SRC, /cron\.schedule\('0 8 \* \* \*'/);
});

test('MENSAJES: los recordatorios NO le llegan a un cliente inactivo', () => {
  // 'inactivo' = SUSPENSIÓN TOTAL (sin servicio, sin portal de pago y sin
  // avisos): sólo se escribe a los 'activo' y a los que están en 'mora'.
  assert.match(
    SRC,
    /clientes\.filter\(c => c\.status === 'activo' \|\| c\.status === 'mora'\)/
  );
  // El corte sólo se aplica a los que están en mora (a un 'inactivo' no se le
  // vuelve a cortar) y el que pasa a mora también viene de 'activo'.
  assert.match(SRC, /clientes\.filter\(c => c\.status === 'mora'\)/);
  assert.match(SRC, /clientes\.filter\(c => c\.status === 'activo'\)/);
});

test('MENSAJES: el corte deja al cliente en SUSPENSIÓN TOTAL (inactivo)', () => {
  // El corte ya no deja al cliente en 'mora' con portal de pago: pasa a
  // 'inactivo' y el VPS recibe suspender=true (corte + bypass del hotspot).
  assert.match(SRC, /cliente\.ref\.update\(\{ status: 'inactivo', fechaCorte:/);
  assert.match(SRC, /encolarBloqueoMikrotik\(apikey, ip, nombre, \{ suspender: true \}\)/);
});

test('MENSAJES: normalizarNumero limpia TODO lo que no sea dígito', () => {
  // Un número guardado como '+57 300 123 4567' salía '57+5730…': Evolution lo
  // rechazaba y el cliente NUNCA recibía el mensaje (se perdía en silencio).
  assert.match(SRC, /numero\.toString\(\)\.replace\(\/\[\^0-9\]\/g, ''\)/);
  // Sin código de país configurado se asume +57 (antes el prefijo quedaba
  // vacío y el número se enviaba sin código internacional).
  assert.match(SRC, /const prefijo = \(codigoPais \|\| '\+57'\)\.replace\('\+', ''\)/);
});
