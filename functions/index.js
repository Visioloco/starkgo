const express = require('express');
const admin = require('firebase-admin');
const serviceAccount = require('./serviceAccountKey.json');
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();
const fs = require('fs');
const { execSync } = require('child_process');
const app = express();
// `verify` guarda el body CRUDO: la firma del webhook de Rapid se calcula
// sobre los bytes exactos que envía el servidor, no sobre el JSON re-armado.
app.use(
  express.json({
    limit: '10mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
// ePayco notifica por `application/x-www-form-urlencoded` (igual que la
// mayoría de pasarelas colombianas), así que hay que parsear ese formato.
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// Los lotes de reparación se pegan como texto (CSV del panel de ePayco), así
// que también se acepta `text/plain`: con esto `req.body` llega como string.
app.use(express.text({ type: ['text/plain', 'text/csv'], limit: '2mb' }));
// ── Traza del asistente ──────────────────────────────────────────────
// La app muestra "No se pudo conectar con el servidor de StarkGo" ante
// CUALQUIER fallo de red (servidor caído, puerto cerrado, firewall, timeout),
// sin decir cuál. Con estas dos líneas se sabe en `pm2 logs` si la petición
// LLEGÓ al VPS:
//   · aparece "[Asistente] →"      → la red está bien; el problema es interno
//   · NO aparece nada              → la petición nunca llegó (puerto/firewall)
app.use((req, res, next) => {
  if (!req.path.startsWith('/asistente')) return next();
  const t0 = Date.now();
  console.log(
    `[Asistente] → ${req.method} ${req.originalUrl} · ip=${req.ip || '?'}`
  );
  res.on('finish', () => {
    console.log(`[Asistente] ← ${res.statusCode} · ${Date.now() - t0} ms`);
  });
  next();
});

// ═══════════════════════════════════════════════════════════
//  COLA DE COMANDOS RouterOS (Simple Queues / morosos / bindings / PPPoE)
//
//  La lógica y el estado viven en `./cola.js`: es un módulo sin
//  dependencias, así se puede testear de verdad (el repo NO tiene
//  `serviceAccountKey.json`, por eso este archivo no se puede cargar
//  desde un test).
//
//      cd functions  &&  npm test      →  cola.test.js
//
//  Todo lo que se manda al MikroTik se genera ahí: si un test falla,
//  el router recibe un comando distinto al esperado.
// ═══════════════════════════════════════════════════════════
const {
  enVuelo,
  ultimaConfirmacion,
  COLA_TTL_MS,
  _ros,
  _rosIp,
  encolar,
  descartarPendiente,
  tomarLote,
  confirmarLote,
  estadoCola,
  diagnosticoCola,
  resumenColas,
  construirComandos,
  esIpValida,
  esVelocidadValida,
  prepararComando,
} = require('./cola');

// ═══════════════════════════════════════════════════════════
//  CREDENCIALES — NUNCA en el código ni en git (el repo es público)
//  Prioridad: 1) variable de entorno  (ej. export RAPID_ACCESS_KEY=...)
//             2) functions/credenciales.local.json  (está en .gitignore)
//  Ver `credenciales.local.ejemplo.json` para el formato.
// ═══════════════════════════════════════════════════════════
function cargarCredencialesLocales() {
  try {
    const creds = require('./credenciales.local.json');
    console.log('[CONFIG] credenciales.local.json cargado');
    return creds && typeof creds === 'object' ? creds : {};
  } catch (e) {
    // No existe el archivo: se usan las variables de entorno.
    return {};
  }
}
const CREDENCIALES_LOCALES = cargarCredencialesLocales();

// Devuelve la credencial desde el entorno o desde el JSON local.
function credencial(nombre) {
  return String(process.env[nombre] || CREDENCIALES_LOCALES[nombre] || '').trim();
}

let historial = [];
let apikeysValidas = new Set();
let ultimaActualizacion = 0;
let ultimoRefrescoForzado = 0;
const CACHE_MS = 5 * 60 * 1000;
// Si llega una apikey que NO está en el cache, se fuerza un refresco (como
// máximo uno cada REFRESCO_MIN_MS) para no rechazar claves nuevas.
const REFRESCO_MIN_MS = 10 * 1000;

// Recarga el set de apikeys válidas desde `config_mikrotik.vpsApiKey`.
async function refrescarApikeys() {
  try {
    const snap = await db.collection('config_mikrotik').get();
    apikeysValidas = new Set(snap.docs.map(d => d.data().vpsApiKey).filter(Boolean));
    ultimaActualizacion = Date.now();
    console.log(`[Auth] ${apikeysValidas.size} apikeys validas en cache`);
    return true;
  } catch (e) {
    console.error('[Auth] Error actualizando cache:', e.message);
    return false;
  }
}

// Valida la apikey contra el cache de `config_mikrotik.vpsApiKey`.
//
// IMPORTANTE: antes, si la apikey no estaba en el cache se esperaba hasta 5
// minutos (CACHE_MS) para refrescar → la app mostraba "No autorizado" al
// registrar el peer del MikroTik justo después de generar/rotar la API Key.
// Ahora, ante un MISS se refresca enseguida (con tope de 1 refresco cada
// 10 s para no golpear Firestore con claves inválidas).
async function validarApikey(apikey) {
  if (!apikey) return false;
  if (apikeysValidas.has(apikey)) return true;
  const ahora = Date.now();
  const vencida = ahora - ultimaActualizacion > CACHE_MS;
  const puedeForzar = ahora - ultimoRefrescoForzado > REFRESCO_MIN_MS;
  if (vencida || puedeForzar) {
    ultimoRefrescoForzado = ahora;
    await refrescarApikeys();
  }
  return apikeysValidas.has(apikey);
}

// GET /cola → entrega el lote en vuelo (o el nuevo) + la línea de confirmación.
app.get('/cola', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).send('');

  // Toda la lógica del lote (reintento por TTL, tomar lo pendiente y sumar
  // lo que entró mientras estaba en vuelo) vive en ./cola.js y está testeada.
  const { lote, reintentado, sumados } = tomarLote(apikey, Date.now());
  if (reintentado)
    console.log(`[COLA] ${String(apikey).substring(0, 12)} sin confirmar → reintento`);
  if (sumados > 0)
    console.log(`[COLA] ${String(apikey).substring(0, 12)} +${sumados} comando(s) al lote en vuelo`);

  let cuerpo = lote ? construirComandos(lote.cmds) : '';

  // Confirmación SIEMPRE al final del .rsc: si el MikroTik falla antes,
  // esta línea no se ejecuta, el lote sigue en vuelo y se reintenta.
  if (cuerpo.length > 0) {
    const host = String(req.headers.host || '5.161.88.42:3000').replace(/[^A-Za-z0-9.:\-]/g, '');
    cuerpo +=
      '\r\n' +
      `/tool fetch url="http://${host}/cola/ack?apikey=${encodeURIComponent(apikey)}&token=${lote.token}" mode=http dst-path=starkgo-ack.tmp\r\n` +
      '/file remove starkgo-ack.tmp';
  }

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(cuerpo.length > 0 ? cuerpo + '\r\n' : '');
});

// GET /cola/ack → el MikroTik confirma que importó TODO el lote.
// Recién acá se borra: si nunca llega, se reenvía (comandos idempotentes).
app.get('/cola/ack', async (req, res) => {
  const { apikey, token } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  // El token viejo NO borra el lote actual (esa regla vive en ./cola.js).
  const r = confirmarLote(apikey, token);
  if (r.ok && r.comandos > 0)
    console.log(`[COLA] ${String(apikey).substring(0, 12)} confirmada (${r.comandos} comandos)`);
  res.json(r);
});

// GET /cola/estado → diagnóstico para la app (¿se aplicó en el router?).
app.get('/cola/estado', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  res.json(estadoCola(apikey));
});

// GET /cola/diag → el DETALLE: qué comandos hay encolados y el texto RouterOS
// exacto (el .rsc) que el MikroTik intenta importar. Responde de una:
//   · ¿llegó el comando al VPS?      → sí, está en `pendientes` o `enVuelo`
//   · ¿el router lo bajó?            → `enVuelo.entregas` > 0
//   · ¿se aplicó en el router?       → `historial[].confirmado` / `ultimaConfirmacion`
// Si `entregas` sube y nunca hay confirmación, el `/import` está fallando en
// el RouterOS: se puede copiar el `rsc` y pegarlo a mano para ver la línea.
app.get('/cola/diag', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  res.json(diagnosticoCola(apikey));
});

// POST /bloquear — CORTE del servicio de un cliente (address-list `morosos`).
// La regla de firewall del MikroTik (chain=forward, src-address-list=morosos,
// action=drop) es la que lo deja sin internet.
//   · portal = true     → además lo deja CAUTIVO en el hotspot: ve el portal de
//     pago (se usa para la mora, para que pueda pagar y reactivarse).
//   · suspender = true  → SUSPENSIÓN TOTAL (cliente 'inactivo'): corta el
//     servicio Y restaura el bypass del hotspot, así NO ve ni el portal de
//     pago. El cliente queda sin ninguna clase de servicio ni mensajes.
app.post('/bloquear', async (req, res) => {
  const { apikey, ip, nombre, portal, suspender } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  if (!nombre) return res.status(400).json({ error: 'Faltan datos' });
  // La IP tiene que ser una IPv4 REAL: si no, `construirComandos` devolvería
  // '' (nada) y el VPS igual respondería ok:true → la app decía "suspendido"
  // y el cliente seguía navegando. Mejor avisar.
  if (!esIpValida(ip))
    return res.status(400).json({
      error: 'IP de antena inválida o vacía: revisá el campo IP antena del cliente',
    });
  // El corte real (drop) va SIEMPRE: es lo que deja al cliente sin servicio.
  encolar(apikey, { accion: 'bloquear', ip, nombre });

  const total = suspender === true || suspender === 'true';
  if (total) {
    // Suspensión TOTAL ('inactivo'): el cliente no debe ver NADA, ni el portal
    // de pago. Si venía de una mora había quedado pendiente un
    // `hotspot-bloquear` (que le quita el bypass): ese se descarta y se encola
    // lo contrario, para que el hotspot no lo intercepte y el firewall lo
    // dropee: pantalla negra total, sin portal.
    descartarPendiente(apikey, (c) => c.accion === 'hotspot-bloquear' && c.nombre === nombre);
    encolar(apikey, { accion: 'hotspot-desbloquear', ip, nombre });
  } else if (portal === true || portal === 'true') {
    // Portal de pago opcional (portalMorosos=true): deja la IP cautiva en el hotspot.
    encolar(apikey, { accion: 'hotspot-bloquear', ip, nombre });
  }
  console.log(
    `[${String(apikey).substring(0,12)}] ${total ? 'SUSPENSION TOTAL' : 'BLOQUEAR'}: ${nombre} (${_rosIp(ip)})`
  );
  res.json({ ok: true, suspender: total });
});

app.post('/desbloquear', async (req, res) => {
  const { apikey, ip, nombre, portal } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  if (!nombre) return res.status(400).json({ error: 'Faltan datos' });
  // El pago SIEMPRE tiene que sacar al cliente de `morosos`. Si la app no
  // manda IP (campo "IP antena" vacío, o el DHCP de la antena le cambió la
  // IP después del corte), el comando igual se encola: `cola.js` borra por
  // `comment=` con el mismo nombre con el que se hizo el corte.
  encolar(apikey, { accion: 'desbloquear', ip, nombre });
  // Portal de pago opcional: restaura el bypass del hotspot para ese IP.
  // Sin IP no hay a quién devolvérselo, pero el corte de `morosos` ya salió,
  // así que no se rechaza la petición: sólo se avisa en el log.
  if (portal === true || portal === 'true') {
    if (esIpValida(ip)) encolar(apikey, { accion: 'hotspot-desbloquear', ip, nombre });
    else
      console.log(
        `[${String(apikey).substring(0,12)}] DESBLOQUEAR: ${nombre} sin IP antena, bypass del hotspot NO restaurado`
      );
  }
  console.log(
    `[${String(apikey).substring(0,12)}] DESBLOQUEAR: ${nombre} (${_rosIp(ip) || 'sin IP'})${portal === true || portal === 'true' ? ' + portal' : ''}`
  );
  res.json({ ok: true });
});

app.post('/limitar', async (req, res) => {
  const { apikey, ip, nombre, subida, bajada, burstBajada, burstSubida, umbralBajada, umbralSubida, tiempo, ordenVelocidad } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  if (!nombre || !subida || !bajada) return res.status(400).json({ error: 'Faltan datos' });
  // Sin IP válida la Simple Queue no se puede armar (target=IP/32). Antes se
  // encolaba igual, `construirComandos` devolvía '' y los megas NUNCA se
  // aplicaban sin que nadie se enterara.
  if (!esIpValida(ip))
    return res.status(400).json({
      error: 'IP de antena inválida o vacía: revisá el campo IP antena del cliente',
    });
  // Una velocidad que RouterOS no entiende ("10 Megas") dejaba la cola en
  // 1M/1M: el cambio de megas "no funcionaba" y nadie se enteraba.
  if (!esVelocidadValida(subida) || !esVelocidadValida(bajada))
    return res.status(400).json({
      error: 'Velocidad inválida (formato RouterOS, ej: subida 5M / bajada 10M)',
    });
  // El mismo cliente sólo tiene UNA cola: reemplazamos la pendiente.
  descartarPendiente(apikey, (c) => c.accion === 'limitarMegas' && c.nombre === nombre);
  encolar(apikey, { accion: 'limitarMegas', ip, nombre, subida, bajada, burstBajada, burstSubida, umbralBajada, umbralSubida, tiempo, ordenVelocidad });
  console.log(`[${String(apikey).substring(0,12)}] LIMITAR: ${nombre} ${subida}/${bajada} → ${_rosIp(ip)}`);
  res.json({ ok: true });
});

// POST /encolar — encolado genérico (lo usa VpsService.encolar de la app).
// Sólo se aceptan las acciones conocidas y se copian únicamente los campos
// permitidos: nada de comandos RouterOS arbitrarios.
// La validación (lista blanca + IP obligatoria) vive en ./cola.js → testeada.

app.post('/encolar', async (req, res) => {
  const body = req.body || {};
  const { apikey } = body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });

  const { cmd, error } = prepararComando(body);
  if (error) return res.status(400).json({ error });

  // El mismo cliente sólo tiene UNA cola: reemplazamos la pendiente.
  if (cmd.accion === 'limitarMegas')
    descartarPendiente(apikey, (c) => c.accion === 'limitarMegas' && c.nombre === cmd.nombre);
  if (cmd.accion === 'pppoeCrear')
    descartarPendiente(apikey, (c) => c.accion === 'pppoeCrear' && c.usuario === cmd.usuario);

  encolar(apikey, cmd);
  console.log(`[${String(apikey).substring(0,12)}] ENCOLAR: ${cmd.accion} ${cmd.nombre || cmd.usuario || cmd.ip || ''}`);
  res.json({ ok: true });
});

app.post('/pppoe-crear', async (req, res) => {
  const { apikey, usuario, clave, nombre, subida, bajada, perfil } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  if (!usuario || !clave || !nombre || !subida || !bajada)
    return res.status(400).json({ error: 'Faltan datos' });
  const perfilNombre = (perfil && perfil.trim()) ? perfil.trim() : `starkgo_${usuario}`;
  descartarPendiente(apikey, (c) => c.accion === 'pppoeCrear' && c.usuario === usuario);
  encolar(apikey, { accion: 'pppoeCrear', usuario, clave, nombre, subida, bajada, perfil: perfilNombre });
  console.log(`[${String(apikey).substring(0,12)}] PPPOE-CREAR: ${usuario}`);
  res.json({ ok: true, perfil: perfilNombre });
});

app.post('/pppoe-eliminar', async (req, res) => {
  const { apikey, usuario } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  if (!usuario) return res.status(400).json({ error: 'Falta: usuario' });
  encolar(apikey, { accion: 'pppoeEliminar', usuario });
  console.log(`[${apikey.substring(0,12)}] PPPOE-ELIMINAR: ${usuario}`);
  res.json({ ok: true });
});

app.get('/', (req, res) => {
  const { pendientes: resumen, vuelo } = resumenColas();
  res.json({
    status: 'StarkGo API v3.0',
    // Marcador de despliegue: si acá NO aparecen los endpoints de WireGuard,
    // el VPS sigue con la versión vieja de index.js (falta subirla/reiniciar).
    endpoints_wireguard: [
      '/wg/info',
      '/wg/diag',
      '/wg/register',
      '/wg/register-mikrotik',
      '/wg/peers/:publicKey',
      '/wg/init',
    ],
    // Cola con entrega confirmada (Simple Queues / bindings / PPPoE).
    endpoints_cola: ['/cola', '/cola/ack', '/cola/estado', '/cola/diag', '/encolar'],
    // Marcador de despliegue de PAGOS: si acá no aparece `/paypal/verificar`,
    // el VPS sigue con un index.js viejo y la auto-reparación de los pagos
    // de PayPal (órdenes guardadas + re-verificación) todavía no está activa.
    endpoints_pagos: [
      '/rapid/verificar',
      '/mp/verificar',
      '/epayco/verificar',
      '/paypal/crear-orden',
      '/paypal/capturar',
      '/paypal/verificar',
    ],
    // Marcador de despliegue de ADMIN: si acá no aparece
    // `/admin/eliminar-operador`, el VPS sigue con un index.js viejo
    // (falta subirlo y reiniciar) y el botón "Eliminar" de la lista de
    // operadores va a fallar con 404.
    endpoints_admin: ['/admin/eliminar-operador'],
    // Marcador de despliegue de ePAYCO (31/10/2026): si acá no aparece
    // `/epayco/reconciliar`, el VPS sigue con un index.js viejo: los pagos en
    // efectivo acreditados tarde y los reversos del panel de ePayco NO se
    // concilian (ver EPAYCO_INSTRUCCIONES.md → §6.c).
    endpoints_epayco: [
      '/epayco/crear-orden',
      '/epayco/estado',
      '/epayco/verificar',
      '/epayco/reparar',
      '/epayco/reconciliar',
      '/epayco/config',
      '/epayco/diag',
    ],
    asistente_instalado: Boolean(asistente),
    // Marcador de despliegue del ASISTENTE IA: si acá no aparece
    // `/asistente`, el VPS sigue con un index.js viejo y el chat de
    // ayuda de la app va a responder 404 (ver ASISTENTE_IA.md).
    endpoints_ia: ['/asistente', '/asistente/estado'],
    colas_activas: resumen,
    colas_en_vuelo: vuelo,
    cola_ttl_segundos: Math.round(COLA_TTL_MS / 1000),
  });
});

// ═══════════════════════════════════════════════════════════
//  ASISTENTE IA (DeepSeek) — chat de ayuda DENTRO de la app
//
//  La app NO lleva la clave de DeepSeek: manda la pregunta acá y este
//  servidor la reenvía al modelo con el prompt de sistema de
//  `./asistente.js` (todo el mapa de funciones de StarkGo).
//
//  Ventajas de hacerlo así:
//    · la API key no se puede sacar del APK,
//    · se puede enseñar/actualizar al asistente sin publicar la app,
//    · se controla el gasto (tope de preguntas por cuenta y minuto).
//
//  Configuración en el VPS (ver ASISTENTE_IA.md):
//      export DEEPSEEK_API_KEY=sk-...
//      pm2 restart starkgo
//  Variables opcionales:
//      DEEPSEEK_MODELO       (def. deepseek-flash)
//      DEEPSEEK_URL          (def. https://api.deepseek.com/chat/completions)
//      DEEPSEEK_TIMEOUT_MS   (def. 45000)
//      ASISTENTE_MAX_POR_MIN (def. 20 preguntas por cuenta y minuto)
//      ASISTENTE_TTL_SEG     (def. 60: cada cuánto se relee Firestore)
// ═══════════════════════════════════════════════════════════
//  CARGA DEFENSIVA de ./asistente.js
//
//  Si ese archivo falta, quedó a medias o es una versión vieja (sin
//  `normalizarClaveDeApi`), un `require` normal tira abajo TODO el
//  proceso: pagos, VPN, vouchers, cola… dejan de responder y la app
//  dice "No se pudo conectar con el servidor".
//  Así, en el peor caso, sólo el asistente queda apagado (503).
// ═══════════════════════════════════════════════════════════
function cargarAsistente() {
  const requeridas = [
    'construirMensajes',
    'extraerRespuesta',
    'crearLimitador',
    'contextoDeCuenta',
    'normalizarClaveDeApi',
    'configDesdeFirestore',
  ];
  let mod = null;
  try {
    mod = require('./asistente');
  } catch (e) {
    console.error(
      '[Asistente] ⚠️ No se pudo cargar ./asistente.js ' +
        '(subí functions/asistente.js junto a index.js):',
      e && e.message
    );
    return null;
  }
  const faltan = requeridas.filter((f) => typeof mod[f] !== 'function');
  if (faltan.length) {
    console.error(
      `[Asistente] ⚠️ asistente.js está incompleto (falta ${faltan.join(
        ', '
      )}): subí la versión nueva de functions/asistente.js.`
    );
    return null;
  }
  return mod;
}
const asistente = cargarAsistente();
// ── Clave y ajustes del asistente ─────────────────────────────
//  FUENTE DE VERDAD: Firestore → `config_ia/asistente`
//  (se cambia desde la consola de Firebase y se aplica en ~60 s,
//   sin entrar al VPS ni reiniciar pm2):
//      deepseekApiKey   "sk-..."                 ← la clave
//      activo           true | false             ← false apaga el chat
//      modelo           "deepseek-flash"         (o "deepseek-v4-pro")
//      limitePorMinuto  20                       (por cuenta y minuto)
//
//  RESPALDO (si el documento no existe o no tiene clave):
//   1) export DEEPSEEK_API_KEY=sk-...  + pm2 restart starkgo --update-env
//   2) o "DEEPSEEK_API_KEY": "sk-..." en functions/credenciales.local.json
//      (ese archivo está en .gitignore; este index.js SÍ va a git).
//  ⚠️ `credencial()` recibe el NOMBRE de la variable, NO la clave.
const DEEPSEEK_URL =
  process.env.DEEPSEEK_URL || 'https://api.deepseek.com/chat/completions';
// `Number(env)` puede ser NaN si en el VPS quedó un valor basura: en ese caso
// se usan los valores por defecto (un NaN en setTimeout abortaría al instante
// y un NaN en la caché haría consultar Firestore en cada mensaje).
const DEEPSEEK_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.DEEPSEEK_TIMEOUT_MS) || 45000
);
// Cada cuánto se relee `config_ia/asistente` (por defecto 60 s).
const ASISTENTE_TTL_MS =
  Math.max(5, Number(process.env.ASISTENTE_TTL_SEG) || 60) * 1000;
const ASISTENTE_MAX_DEF = Math.max(
  1,
  Number(process.env.ASISTENTE_MAX_POR_MIN) || 20
);
const ASISTENTE_MODELO_DEF = process.env.DEEPSEEK_MODELO || 'deepseek-flash';

// Config en uso (mutable: se refresca desde Firestore cada ASISTENTE_TTL_MS).
let configAsistente = {
  clave: asistente
    ? asistente.normalizarClaveDeApi(credencial('DEEPSEEK_API_KEY'))
    : '',
  modelo: ASISTENTE_MODELO_DEF,
  activo: true,
  limitePorMinuto: ASISTENTE_MAX_DEF,
  fuente: 'entorno',
};
// 0 = todavía no se leyó → la primera petición ya consulta Firestore.
let configAsistenteLeida = 0;

// Lee `config_ia/asistente` y deja `configAsistente` actualizado.
// Si Firestore falla (sin red, permisos, documento raro) se sigue usando el
// respaldo del entorno y se reintenta 15 s después: el chat no se cae por esto.
async function refrescarConfigAsistente({ forzar = false } = {}) {
  if (!asistente) return configAsistente;
  if (!forzar && Date.now() - configAsistenteLeida < ASISTENTE_TTL_MS) {
    return configAsistente;
  }
  try {
    const doc = await db.collection('config_ia').doc('asistente').get();
    configAsistente = asistente.configDesdeFirestore(
      doc.exists ? doc.data() : null,
      {
        clave: credencial('DEEPSEEK_API_KEY'),
        modelo: ASISTENTE_MODELO_DEF,
        limitePorMinuto: ASISTENTE_MAX_DEF,
      }
    );
    configAsistenteLeida = Date.now();
    if (forzar) {
      // La clave NUNCA se escribe en el log: sólo si está o no.
      console.log(
        '[Asistente] config · fuente=%s · modelo=%s · activo=%s · clave=%s · limite=%s/min',
        configAsistente.fuente,
        configAsistente.modelo,
        configAsistente.activo,
        configAsistente.clave ? 'sí' : 'NO',
        configAsistente.limitePorMinuto
      );
    }
  } catch (e) {
    console.error(
      '[Asistente] No pude leer config_ia/asistente (uso respaldo):',
      e && e.message
    );
    // Reintenta en 15 s (o antes si el TTL configurado es más corto).
    configAsistenteLeida = Date.now() - Math.max(ASISTENTE_TTL_MS - 15000, 0);
  }
  return configAsistente;
}
// Se lee al arrancar: si algo falta, queda dicho en el log de pm2.
refrescarConfigAsistente({ forzar: true });

// Tope de preguntas por cuenta. Si desde Firestore cambian `limitePorMinuto`
// se rearma el limitador (perder el conteo es aceptable: sólo pasa cuando el
// operador cambia el valor a mano).
// Sin asistente.js no hay limitador: el endpoint corta con 503 antes de usarlo.
let limiteAsistente = asistente
  ? asistente.crearLimitador({ max: ASISTENTE_MAX_DEF, ventanaMs: 60 * 1000 })
  : null;
let limiteAsistenteMax = ASISTENTE_MAX_DEF;
function limitadorAsistente(max) {
  if (!limiteAsistente) return null;
  const tope = Number(max) > 0 ? Math.floor(Number(max)) : ASISTENTE_MAX_DEF;
  if (tope !== limiteAsistenteMax) {
    limiteAsistente = asistente.crearLimitador({
      max: tope,
      ventanaMs: 60 * 1000,
    });
    limiteAsistenteMax = tope;
    console.log(`[Asistente] límite por minuto = ${tope}`);
  }
  return limiteAsistente;
}

// Estado del asistente (la app lo usa para no mostrar el chat si no
// está configurado en el VPS). No expone nada sensible.
app.get('/asistente/estado', async (req, res) => {
  const cfg = await refrescarConfigAsistente();
  res.json({
    instalado: Boolean(asistente),
    // Nombre con el que se presenta el chat: "Zeus" (asistente.js → NOMBRE).
    nombre: (asistente && asistente.NOMBRE) || 'Zeus',
    activo: Boolean(asistente) && cfg.activo && cfg.clave.length > 0,
    modelo: cfg.modelo,
    // 'firestore' = config_ia/asistente · 'entorno' = variable de entorno o
    // credenciales.local.json. Sirve para saber de dónde salió la clave.
    fuente: cfg.fuente,
    limitePorMinuto: cfg.limitePorMinuto,
  });
});

app.post('/asistente', async (req, res) => {
  const { apikey, mensaje, historial, contexto } = req.body || {};
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  if (!asistente) {
    return res.status(503).json({
      error:
        'Este servidor no tiene el asistente instalado (falta functions/asistente.js).',
    });
  }
  // Config vigente: Firestore (config_ia/asistente) o, si no hay, el entorno.
  const cfg = await refrescarConfigAsistente();
  if (!cfg.activo) {
    return res.status(503).json({
      error:
        'El asistente está desactivado por el operador (config_ia/asistente → activo=false).',
    });
  }
  if (!cfg.clave) {
    return res.status(503).json({
      error:
        'El asistente todavía no está activado: falta la clave de DeepSeek (config_ia/asistente → deepseekApiKey).',
    });
  }
  // Arma system + historial + pregunta (y valida que haya mensaje).
  const mensajes = asistente.construirMensajes({ mensaje, historial, contexto });
  if (!mensajes) return res.status(400).json({ error: 'Falta la pregunta' });
  const limitador = limitadorAsistente(cfg.limitePorMinuto);
  if (limitador && !limitador.permitir(apikey)) {
    return res.status(429).json({
      error: 'Demasiadas preguntas seguidas. Espera un minuto y vuelve a intentar.',
    });
  }

  const ctrl = new AbortController();
  const temporizador = setTimeout(() => ctrl.abort(), DEEPSEEK_TIMEOUT_MS);
  try {
    const resp = await fetch(DEEPSEEK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.clave}`,
      },
      body: JSON.stringify({
        model: cfg.modelo,
        messages: mensajes,
        temperature: 0.3,
        max_tokens: 700,
        stream: false,
      }),
      signal: ctrl.signal,
    });
    const cuerpo = await resp.text();
    if (!resp.ok) {
      console.error(`[Asistente] DeepSeek HTTP ${resp.status}: ${cuerpo.slice(0, 300)}`);
      // Errores que el operador puede resolver: se le dice qué hacer.
      if (resp.status === 401 || resp.status === 403) {
        return res.status(502).json({
          error:
            'La clave de DeepSeek no es válida o fue revocada (revisá config_ia/asistente → deepseekApiKey).',
        });
      }
      if (resp.status === 402) {
        return res.status(502).json({
          error: 'La cuenta de DeepSeek no tiene saldo. Recargala en platform.deepseek.com.',
        });
      }
      if (resp.status === 429) {
        return res.status(429).json({
          error: 'DeepSeek está limitando las consultas. Espera unos segundos.',
        });
      }
      return res.status(502).json({
        error: `El asistente no respondió (HTTP ${resp.status})`,
      });
    }
    let json = {};
    try {
      json = JSON.parse(cuerpo);
    } catch (e) {
      console.error('[Asistente] Respuesta no es JSON:', cuerpo.slice(0, 200));
    }
    const respuesta = asistente.extraerRespuesta(json);
    if (!respuesta) {
      return res.status(502).json({ error: 'El asistente devolvió una respuesta vacía.' });
    }
    console.log(
      `[Asistente] ok · cuenta=${String(apikey).substring(0, 12)} · ${respuesta.length} caracteres`
    );
    res.json({ ok: true, respuesta, modelo: cfg.modelo });
  } catch (e) {
    const abortado = e && e.name === 'AbortError';
    console.error('[Asistente] Error:', e && e.message);
    res.status(abortado ? 504 : 502).json({
      error: abortado
        ? 'El asistente tardó demasiado. Intenta de nuevo.'
        : 'No se pudo contactar al asistente.',
    });
  } finally {
    clearTimeout(temporizador);
  }
});

// ═══════════════════════════════════════════════════════════
//  PORTAL VPS — página de pago remota para morosos
//  Guarda/sirve el HTML del portal (login.html) desde Firestore
//  para que se pueda editar desde cualquier lado (sin FTP local).
//  Colección: portal_vps/<apikey> → { paginas: { login.html: "<html>" } }
// ═══════════════════════════════════════════════════════════
function sanitizarArchivo(nombre) {
  return String(nombre || '').replace(/[^a-zA-Z0-9._-]/g, '');
}

// Lee una página tolerando las formas en que pudo quedar guardada:
//  - paginas.login.html  (mapa anidado, lo normal)
//  - "paginas.login.html" (campo plano con punto literal)
//  - html                (compatibilidad antigua, solo login)
function leerPaginaDelPortal(snap, nombre) {
  if (!snap.exists) return null;
  const data = snap.data() || {};
  if (data.paginas && typeof data.paginas === 'object') {
    const v = data.paginas[nombre];
    if (v) return v;
  }
  const plano = data[`paginas.${nombre}`];
  if (plano) return plano;
  if (nombre === 'login.html' && data.html) return data.html;
  return null;
}

function listarPaginasDelPortal(snap) {
  if (!snap.exists) return [];
  const data = snap.data() || {};
  const nombres = new Set();
  if (data.paginas && typeof data.paginas === 'object') {
    for (const k of Object.keys(data.paginas)) nombres.add(k);
  }
  for (const k of Object.keys(data)) {
    const m = /^paginas\.(.+)$/.exec(k);
    if (m) nombres.add(m[1]);
  }
  return Array.from(nombres);
}

// POST /hotspot/pagina  → guarda el HTML de una página del portal.
//   body: { apikey, archivo: "login.html", html: "<!DOCTYPE html>..." }
app.post('/hotspot/pagina', async (req, res) => {
  const { apikey, archivo, html } = req.body || {};
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  const nombre = sanitizarArchivo(archivo);
  if (!nombre || !html) return res.status(400).json({ error: 'Faltan archivo/html' });
  try {
    await db
      .collection('portal_vps')
      .doc(apikey)
      .set({ [`paginas.${nombre}`]: String(html), actualizado: new Date() }, { merge: true });
    console.log(`[PORTAL] ${String(apikey).substring(0, 12)} guardo ${nombre}`);
    res.json({ ok: true });
  } catch (e) {
    console.error('[PORTAL] Error guardando:', e.message);
    res.status(500).json({ error: 'Error guardando la pagina' });
  }
});

// ── Datos dinámicos del portal (nombre / saldo por cliente) ──────────
const formatearNumero = new Intl.NumberFormat('es-CO');

// Busca el cliente por su IP (la misma que está en la lista "morosos").
async function buscarClientePorIp(apikey, ip) {
  if (!ip) return null;
  try {
    const cfg = await db
      .collection('config_mikrotik')
      .where('vpsApiKey', '==', apikey)
      .limit(1)
      .get();
    if (cfg.empty) return null;
    const uid = cfg.docs[0].id;
    const clientes = await db
      .collection('clientes')
      .where('propietarioUid', '==', uid)
      .where('ipatn', '==', ip)
      .limit(1)
      .get();
    if (clientes.empty) return null;
    return clientes.docs[0].data() || null;
  } catch (e) {
    console.error('[PORTAL] Error buscando cliente por IP:', e.message);
    return null;
  }
}

// Rellena los marcadores del HTML con los datos reales del cliente.
// Marcadores: {{nombre}}, {{saldo}}, {{plan}}, {{ip}}, {{fecha}}
function rellenarDatosPortal(html, cliente, ip) {
  const nombre = cliente
    ? `${cliente.nombre || ''} ${cliente.apellido || ''}`.trim()
    : '';
  const plan = cliente ? String(cliente.planCliente || '') : '';
  let saldo = '';
  if (cliente) {
    const valor = Number(cliente.planValor || 0);
    const simbolo = String(cliente.planSimbolo || '$').trim();
    saldo = valor > 0
      ? `${simbolo} ${formatearNumero.format(valor)}`.trim()
      : '';
  }
  const reemplazos = {
    '{{nombre}}': nombre || 'Cliente',
    '{{saldo}}': saldo || '(consulta tu valor a pagar)',
    '{{plan}}': plan || 'plan de internet',
    '{{ip}}': ip || '',
    '{{fecha}}': new Date().toLocaleDateString('es-CO'),
  };
  let out = String(html);
  for (const k of Object.keys(reemplazos)) {
    out = out.split(k).join(reemplazos[k]);
  }
  return out;
}

// GET /portal/:apikey/:archivo → página pública (la carga el navegador del
// moroso / la vista previa de la app). Sin autenticacion a proposito.
// Si llega ?ip=... se rellenan los datos dinámicos del cliente.
// Si llega ?raw=1 se devuelve el HTML guardado tal cual (sin reemplazar los
// marcadores), para poder ver/copiar el código fuente desde la app.
app.get('/portal/:apikey/:archivo', async (req, res) => {
  const { apikey, archivo } = req.params;
  const nombre = sanitizarArchivo(archivo);
  try {
    const snap = await db.collection('portal_vps').doc(apikey).get();
    const html = leerPaginaDelPortal(snap, nombre);
    if (!html) return res.status(404).type('text/plain').send('Pagina no encontrada');

    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    // ?raw=1 → devuelve el código guardado sin reemplazar marcadores.
    const raw = (req.query.raw || '').toString().toLowerCase();
    if (raw === '1' || raw === 'true') {
      return res.send(html);
    }

    const ip = (req.query.ip || '').toString().trim();
    const cliente = await buscarClientePorIp(apikey, ip);
    const finalHtml = rellenarDatosPortal(html, cliente, ip);

    res.send(finalHtml);
  } catch (e) {
    console.error('[PORTAL] Error leyendo:', e.message);
    res.status(500).type('text/plain').send('Error leyendo el portal');
  }
});

// GET /portal/:apikey → lista de paginas publicadas (para depuracion).
app.get('/portal/:apikey', async (req, res) => {
  const { apikey } = req.params;
  try {
    const snap = await db.collection('portal_vps').doc(apikey).get();
    res.json({ archivos: listarPaginasDelPortal(snap) });
  } catch (e) {
    res.status(500).json({ error: 'Error leyendo el portal' });
  }
});

// ═══════════════════════════════════════
//  MERCADOPAGO - Renovar Membresía
// ═══════════════════════════════════════
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');

// Token de Mercado Pago: variable de entorno → `functions/credenciales.local.json`
// → valor histórico de respaldo. (Antes estaba fijo acá: así se puede rotar sin
// tocar el código.)
const MP_ACCESS_TOKEN =
  credencial('MP_ACCESS_TOKEN') ||
  'APP_USR-2192060784339362-042316-e4103c6eba088eef4bf579cc39cff8cb-166839613';

const mpClient = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });

// Caché corto en memoria para las consultas a las pasarelas durante el
// "auto-chequeo": la app pregunta cada pocos segundos mientras el pago está
// pendiente y no queremos golpear la API de ePayco/Mercado Pago en cada intento.
const cacheConsultas = new Map();
function conCache(clave, ttlMs, fn) {
  const hit = cacheConsultas.get(clave);
  if (hit && Date.now() - hit.t < ttlMs) return Promise.resolve(hit.v);
  return Promise.resolve()
    .then(fn)
    .then((v) => {
      if (cacheConsultas.size > 500) cacheConsultas.clear();
      cacheConsultas.set(clave, { t: Date.now(), v });
      return v;
    });
}

// ════════════════════════════════════════════════════════════════
//  PLANES MERCADOPAGO — Incluye planes de acceso completo Y vouchers
// ════════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════════
//  MONEDA DE LAS PASARELAS
//  Las cuentas de Colombia (Mercado Pago y Rapid) SOLO admiten COP.
//  `precio` = valor en USD, que es lo que muestra la app al cliente.
//  El COP se CALCULA con la tasa USD_A_COP (más abajo) → el precio que
//  se cobra siempre coincide con el equivalente que el cliente ve.
// ════════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════════
//  MONEDA / TASA DE CAMBIO  (USD → COP)  —  AUTOMÁTICA
//
//  Los planes están en USD (lo que ve el cliente) y las pasarelas
//  colombianas (Mercado Pago y Rapid) cobran en COP. La tasa se consulta
//  SOLA y se cachea; el COP de cada plan se calcula con ella, así el precio
//  que el cliente ve y el que se le cobra siempre son equivalentes.
//
//  Orden de fuentes (la primera que responda y sea razonable gana):
//    1. TRM oficial de Colombia (Superfinanciera · datos.gov.co)
//    2. currency-api (jsDelivr, sin key, con fecha)
//    3. open.er-api.com
//    4. exchangerate-api.com
//    5. Última tasa guardada en Firestore (sobrevive reinicios)
//
//  Variables opcionales:
//    USD_A_COP=3200          → fuerza una tasa FIJA (desactiva lo automático)
//    USD_A_COP_MARGEN=0      → % extra sobre la tasa (ej: 2 = +2%)
//    USD_A_COP_TTL_MIN=360   → cada cuántos minutos se re-consulta (6 h)
// ════════════════════════════════════════════════════════════════
const MP_CURRENCY = process.env.MP_CURRENCY || 'COP';
// Países donde Mercado Pago está disponible. La cuenta es de Colombia y solo
// cobra ahí, así que por defecto es "CO". La app pide el país del teléfono y
// solo muestra el botón si está en esta lista (`pasarelas.mercadoPago.paises`).
//   MP_PAISES=CO         → solo Colombia (por defecto)
//   MP_PAISES=CO,AR,BR   → varios países
//   MP_FORZAR=true       → mostrar el botón en TODO el mundo (solo pruebas)
const MP_PAISES = String(process.env.MP_PAISES || 'CO')
  .split(',')
  .map((p) => p.trim().toUpperCase())
  .filter((p) => p.length === 2);
const USD_A_COP_FIJA = process.env.USD_A_COP ? Number(process.env.USD_A_COP) : 0;
const USD_A_COP_MARGEN = Number(process.env.USD_A_COP_MARGEN || 0);
const TASA_TTL_MS = Number(process.env.USD_A_COP_TTL_MIN || 360) * 60 * 1000;
const TASA_MIN = 1000; // sanidad: fuera de este rango no se acepta
const TASA_MAX = 20000;

let tasaCache = { valor: 0, fuente: '', fecha: 0, actualizado: null };
let tasaEnCurso = null;

const tasaValida = (n) => Number.isFinite(n) && n >= TASA_MIN && n <= TASA_MAX;

// Tasa efectiva = tasa del día (+ margen configurado, si lo hay).
function tasaConMargen(valor) {
  return valor * (1 + USD_A_COP_MARGEN / 100);
}

// Consulta las fuentes públicas en orden. Devuelve { valor, fuente } o null.
async function consultarTasaFuentes() {
  const fuentes = [
    {
      nombre: 'TRM oficial (Superfinanciera)',
      url: 'https://www.datos.gov.co/resource/32sa-8pi3.json?$limit=1&$order=vigenciadesde%20DESC',
      leer: (j) => (Array.isArray(j) && j[0] ? Number(j[0].valor) : NaN),
    },
    {
      nombre: 'currency-api',
      url: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json',
      leer: (j) => Number(j && j.usd && j.usd.cop),
    },
    {
      nombre: 'open.er-api.com',
      url: 'https://open.er-api.com/v6/latest/USD',
      leer: (j) => Number(j && j.rates && j.rates.COP),
    },
    {
      nombre: 'exchangerate-api.com',
      url: 'https://api.exchangerate-api.com/v4/latest/USD',
      leer: (j) => Number(j && j.rates && j.rates.COP),
    },
  ];

  for (const f of fuentes) {
    try {
      const resp = await fetch(f.url, {
        headers: { 'User-Agent': 'starkgo/1.0' },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) continue;
      const valor = f.leer(await resp.json());
      if (tasaValida(valor)) {
        console.log(`[TASA] USD→COP = ${valor} (${f.nombre})`);
        return { valor, fuente: f.nombre };
      }
      console.warn(`[TASA] ${f.nombre} devolvió un valor inválido: ${valor}`);
    } catch (e) {
      console.warn(`[TASA] ${f.nombre} falló: ${e.message}`);
    }
  }
  return null;
}

// Tasa USD→COP del día (caché de 6 h + persistencia en Firestore).
async function obtenerTasaUsdCop({ forzar = false } = {}) {
  // 0) Tasa fija por variable de entorno (override manual).
  if (USD_A_COP_FIJA > 0) {
    return {
      valor: tasaConMargen(USD_A_COP_FIJA),
      fuente: 'USD_A_COP (fija por entorno)',
      fecha: Date.now(),
      actualizado: null,
    };
  }

  // 1) Caché en memoria.
  if (!forzar && tasaCache.valor > 0 && Date.now() - tasaCache.fecha < TASA_TTL_MS) {
    return tasaCache;
  }

  // 2) Evita consultas simultáneas (varias ventas a la vez).
  if (tasaEnCurso) return tasaEnCurso;

  tasaEnCurso = (async () => {
    // 2a) Última tasa guardada (sobrevive reinicios del VPS).
    let respaldo = null;
    try {
      const doc = await db.collection('config_precios').doc('tasa').get();
      if (doc.exists) respaldo = doc.data() || null;
    } catch (e) {
      console.warn('[TASA] No pude leer la tasa guardada:', e.message);
    }

    // 2b) Fuentes online.
    const nueva = await consultarTasaFuentes();
    if (nueva) {
      const item = {
        valor: tasaConMargen(nueva.valor),
        fuente: nueva.fuente,
        fecha: Date.now(),
        actualizado: new Date().toISOString(),
      };
      tasaCache = item;
      try {
        await db.collection('config_precios').doc('tasa').set(
          {
            valor: nueva.valor,
            valorConMargen: item.valor,
            margen: USD_A_COP_MARGEN,
            fuente: nueva.fuente,
            actualizado: admin.firestore.Timestamp.now(),
          },
          { merge: true }
        );
      } catch (e) {
        console.warn('[TASA] No pude guardar la tasa:', e.message);
      }
      return item;
    }

    // 2c) Último recurso: la última tasa guardada.
    if (respaldo && tasaValida(Number(respaldo.valorConMargen || respaldo.valor))) {
      console.warn('[TASA] Sin internet: uso la última tasa guardada');
      tasaCache = {
        valor: Number(respaldo.valorConMargen || respaldo.valor),
        fuente: (respaldo.fuente || 'guardada') + ' (última conocida)',
        fecha: Date.now(),
        actualizado: respaldo.actualizado ? String(respaldo.actualizado) : null,
      };
      return tasaCache;
    }

    throw new Error('No se pudo obtener la tasa USD→COP');
  })();

  try {
    return await tasaEnCurso;
  } finally {
    tasaEnCurso = null;
  }
}

// Monto en COP de un plan (redondeado a la centena).
function montoCop(plan, tasa) {
  if (!plan) return 0;
  if (plan.precioCop) return plan.precioCop; // override manual del plan
  const t = Number(tasa || 0);
  const cop = Math.round((Number(plan.precio) * t) / 100) * 100;
  return cop > 0 ? cop : 0;
}

// ── GET /precios — público: la app lo usa para mostrar el precio en COP ──
// ?refrescar=1 fuerza una consulta nueva de la tasa del dólar.
app.get('/precios', async (req, res) => {
  try {
    const tasa = await obtenerTasaUsdCop({ forzar: req.query.refrescar === '1' });
    await refrescarConfigRapid(); // para informar si Rapid está en producción
    const planes = {};
    for (const [id, p] of Object.entries(PLANES_MP)) {
      planes[id] = {
        usd: p.precio,
        cop: montoCop(p, tasa.valor),
        meses: p.meses,
        titulo: p.titulo,
        tipo: p.tipo,
      };
    }
    res.json({
      ok: true,
      usdACop: Math.round(tasa.valor * 100) / 100,
      fuente: tasa.fuente,
      actualizado: tasa.actualizado,
      margen: USD_A_COP_MARGEN,
      moneda: MP_CURRENCY,
      // La app usa esto para mostrar/ocultar los botones de pago:
      // produccion=false → botón OCULTO · true → botón VISIBLE.
      pasarelas: {
        // Rapid quedó reemplazada por ePayco: se muestra solo si
        // RAPID_ACTIVO=true en el VPS (así sigue oculta sin recompilar la app).
        rapid: {
          produccion: rapidProduccionPublicada(),
          modo: RAPID_CFG.modo,
          activo: RAPID_ACTIVO,
        },
        // ePayco: la pasarela del RESTO DEL MUNDO (en Colombia cobra MP).
        epayco: {
          produccion: EPAYCO_CFG.produccion,
          modo: EPAYCO_CFG.modo,
          paises: EPAYCO_CFG.paises,
          excluirPaises: EPAYCO_CFG.excluirPaises,
          forzar: EPAYCO_CFG.forzar,
          // En COP (la app lo compara contra el precio en COP): si el tope está
          // en USD, se convierte aquí con la tasa del día.
          montoMax: await epaycoMontoMaxCop(EPAYCO_CFG, tasa.valor),
        },
        // Mercado Pago solo opera en Colombia (la cuenta es CO): la app
        // muestra el botón únicamente si el teléfono está en uno de estos
        // países (variable MP_PAISES, ej: "CO" o "CO,AR").
        mercadoPago: {
          paises: MP_PAISES,
          forzar: aBool(process.env.MP_FORZAR),
        },
      },
      planes,
    });
  } catch (e) {
    console.error('[TASA] /precios:', e.message);
    res
      .status(503)
      .json({ ok: false, error: 'No se pudo obtener la tasa del dólar' });
  }
});

const PLANES_MP = {
  // ── Planes de acceso completo ──
  '1m': { precio: 15,  meses: 1,  titulo: '1 Mes StarkGo',   tipo: 'completo' },
  '3m': { precio: 39,  meses: 3,  titulo: '3 Meses StarkGo', tipo: 'completo' },
  '6m': { precio: 69,  meses: 6,  titulo: '6 Meses StarkGo', tipo: 'completo' },
  '1a': { precio: 120, meses: 12, titulo: '1 Año StarkGo',   tipo: 'completo' },
  // ── Planes Solo Vouchers ──
  'v1m': { precio: 3,  meses: 1,  titulo: 'Vouchers 1 Mes StarkGo',   tipo: 'vouchers' },
  'v3m': { precio: 8,  meses: 3,  titulo: 'Vouchers 3 Meses StarkGo', tipo: 'vouchers' },
  'v6m': { precio: 15, meses: 6,  titulo: 'Vouchers 6 Meses StarkGo', tipo: 'vouchers' },
  'v1a': { precio: 30, meses: 12, titulo: 'Vouchers 1 Año StarkGo',   tipo: 'vouchers' },
};

async function verificarTokenUsuario(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  try {
    req.user = await admin.auth().verifyIdToken(auth.split('Bearer ')[1]);
    next();
  } catch (e) {
    console.error('[MP] Token inválido:', e.message);
    return res.status(401).json({ error: 'Token inválido' });
  }
}

app.post('/mp/crear-preferencia', verificarTokenUsuario, async (req, res) => {
  const { planId, nombre } = req.body;
  const { uid, email } = req.user;
  const plan = PLANES_MP[planId];
  if (!plan) return res.status(400).json({ error: 'Plan inválido' });
  try {
    // Precio en COP con la tasa del día (automática).
    const tasa = await obtenerTasaUsdCop();
    const preference = new Preference(mpClient);
    const result = await preference.create({
      body: {
        items: [{
          title: plan.titulo,
          quantity: 1,
          unit_price: montoCop(plan, tasa.valor),
          currency_id: MP_CURRENCY,
        }],
        payer: { email, name: nombre ?? '' },
        external_reference: `${uid}|${planId}`,
        back_urls: {
          success: 'starkgo://pago/exitoso',
          failure: 'starkgo://pago/fallido',
          pending: 'starkgo://pago/pendiente',
        },
        auto_return: 'approved',
        notification_url: 'http://5.161.88.42:3000/mp/webhook',
      },
    });
    console.log(`[MP] Preferencia creada uid=${uid} plan=${planId} valor=${montoCop(plan, tasa.valor)} ${MP_CURRENCY} (tasa ${tasa.valor.toFixed(2)})`);
    // Guardamos la orden: sirve para que "Verificar estado" (y el auto-chequeo
    // de la pantalla de pendiente) sepa qué compra está esperando este usuario.
    try {
      await db.collection('mp_ordenes').doc(String(result.id)).set(
        {
          uid,
          planId,
          plan: plan.titulo,
          monto: montoCop(plan, tasa.valor),
          moneda: MP_CURRENCY,
          preferenceId: String(result.id),
          estado: 'CREADA',
          creadoEn: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );
    } catch (e) {
      console.warn('[MP] No pude guardar la orden:', e.message);
    }
    res.json({
      initPoint: result.init_point,
      sandboxInitPoint: result.sandbox_init_point,
      ordenId: String(result.id),
    });
  } catch (e) {
    console.error('[MP] Error crear preferencia:', e.message);
    res.status(500).json({ error: 'Error al crear preferencia' });
  }
});

app.post('/mp/webhook', async (req, res) => {
  const { type, data } = req.body;
  if (type !== 'payment') return res.sendStatus(200);
  try {
    const paymentClient = new Payment(mpClient);
    const pago = await paymentClient.get({ id: data.id });
    console.log(
      `[MP] Webhook pago=${data.id} status=${pago.status} motivo=${pago.status_detail} ` +
      `tipo=${pago.payment_type_id} tarjeta=${pago.payment_method?.id} ` +
      `monto=${pago.transaction_amount} ${pago.currency_id}`
    );
    if (pago.status !== 'approved') {
      // Motivos típicos de rechazo:
      //  cc_rejected_high_risk          -> antifraude de Mercado Pago
      //  cc_rejected_call_for_authorize -> el banco pide autorizar (compra internacional)
      //  cc_rejected_insufficient_amount-> sin fondos
      //  cc_rejected_bad_filled_card_number / _date / _security_code -> datos mal
      console.warn(`[MP] ⚠️ Pago NO aprobado (${pago.status_detail}) — no se activa membresía`);
    }
    if (pago.status === 'approved') {
      const ref = String(pago.external_reference || '');
      if (!ref.includes('|')) {
        console.warn(`[MP] Pago ${pago.id} aprobado pero sin external_reference usable`);
        return res.sendStatus(200);
      }
      const [uid, planId] = ref.split('|');
      if (!uid || !PLANES_MP[planId]) return res.sendStatus(200);
      // ⚠️ Activación IDEMPOTENTE: antes esto extendía la membresía en cada
      //    notificación (si Mercado Pago repetía el webhook, se sumaban meses
      //    de más). Ahora usa la misma puerta que las demás pasarelas.
      const fecha = await activarMembresia(uid, planId, 'MP', `pago_${pago.id}`, 'mp_ordenes');
      await db.collection('mp_ordenes').doc(`pago_${pago.id}`).set(
        {
          uid,
          planId,
          pagoId: String(pago.id),
          estado: 'PAGADO',
          activado: true,
          monto: pago.transaction_amount,
          moneda: pago.currency_id,
          pagadoEn: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );
      if (!fecha) console.log(`[MP] Pago ${pago.id} ya estaba activado (se omite)`);
    }
    res.sendStatus(200);
  } catch (e) {
    console.error('[MP] Error webhook:', e.message);
    res.sendStatus(500);
  }
});

// ── Verificación de pagos de Mercado Pago ("Verificar estado") ──
// La app (y el auto-chequeo de la pantalla de pendiente) preguntan acá si el
// pago ya se acreditó. Antes esa pantalla consultaba sólo a Rapid, así que un
// pago con Mercado Pago quedaba "pendiente" para siempre.
async function mpBuscarPagosAprobados(uid, planId) {
  const ref = `${uid}|${planId}`;
  // Caché de 20 s: el auto-chequeo pregunta cada pocos segundos.
  return conCache(`mp:${ref}`, 20000, async () => {
    const url =
      'https://api.mercadopago.com/v1/payments/search' +
      `?sort=date_created&criteria=desc&limit=20&external_reference=${encodeURIComponent(ref)}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` } });
    const j = await r.json().catch(() => null);
    if (!r.ok) {
      console.warn(`[MP] Búsqueda de pagos HTTP ${r.status}: ${j ? JSON.stringify(j).slice(0, 200) : ''}`);
      return [];
    }
    const res = j && Array.isArray(j.results) ? j.results : [];
    return res.filter((p) => p && p.status === 'approved');
  });
}

// Activa lo que falte de los pagos APROBADOS de Mercado Pago (idempotente).
// Devuelve { activados, yaActivos } igual que `epaycoVerificarPagos()`.
async function mpVerificarPagos(uidFiltro, planFiltro) {
  const activados = [];
  const yaActivos = [];
  if (!uidFiltro) return { activados, yaActivos };

  // Qué planes buscar: el que pidió la app o, si no vino ninguno, los de las
  // compras registradas de ese usuario (una sola consulta a Firestore, así no
  // disparamos 8 búsquedas en la API de Mercado Pago en cada intento).
  let planes = planFiltro && PLANES_MP[planFiltro] ? [planFiltro] : [];
  if (!planes.length) {
    try {
      const snap = await db
        .collection('mp_ordenes')
        .where('uid', '==', String(uidFiltro))
        .limit(10)
        .get();
      planes = [
        ...new Set(
          snap.docs
            .map((d) => String((d.data() || {}).planId || ''))
            .filter((p) => PLANES_MP[p])
        ),
      ];
    } catch (e) {
      console.warn('[MP] No pude leer mp_ordenes:', e.message);
    }
    if (!planes.length) planes = Object.keys(PLANES_MP);
  }

  for (const planId of planes) {
    let pagos = [];
    try {
      pagos = await mpBuscarPagosAprobados(uidFiltro, planId);
    } catch (e) {
      console.warn(`[MP] No pude consultar los pagos (${planId}):`, e.message);
      continue;
    }
    for (const p of pagos) {
      const fecha = await activarMembresia(uidFiltro, planId, 'MP', `pago_${p.id}`, 'mp_ordenes');
      await db.collection('mp_ordenes').doc(`pago_${p.id}`).set(
        {
          uid: uidFiltro,
          planId,
          pagoId: String(p.id),
          estado: 'PAGADO',
          activado: true,
          monto: p.transaction_amount,
          moneda: p.currency_id,
          pagadoEn: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );
      const item = {
        pagoId: String(p.id),
        planId,
        monto: p.transaction_amount,
        moneda: p.currency_id,
      };
      if (fecha) activados.push(item);
      else yaActivos.push(item);
    }
  }
  return { activados, yaActivos };
}

// ── POST /mp/verificar — el botón "Verificar estado" (Mercado Pago) ──
app.post('/mp/verificar', verificarTokenUsuario, async (req, res) => {
  const { uid } = req.user;
  const planId = (req.body && req.body.planId) || '';
  try {
    let r = await mpVerificarPagos(uid, planId);
    if (!r.activados.length && !r.yaActivos.length && planId) {
      r = await mpVerificarPagos(uid, '');
    }
    const planes = [...r.activados, ...r.yaActivos].map((a) => a.planId);
    const pagado = planes.length > 0;
    console.log(
      `[MP] Verificar uid=${uid} plan=${planId || 'cualquiera'} → ` +
        `activados=${r.activados.length} yaActivos=${r.yaActivos.length} pagado=${pagado}`
    );
    res.json({
      ok: true,
      pagado,
      activados: r.activados.length,
      yaActivos: r.yaActivos.length,
      planes,
      pagos: [...r.activados, ...r.yaActivos],
    });
  } catch (e) {
    console.error('[MP] Error verificar:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ════════════════════════════════════════════════════════════════
//  EPAYCO — pasarela de pago (por defecto en TODOS los países,
//  incluida Colombia; en Colombia además está Mercado Pago)
//
//  Credenciales del panel de ePayco (Integraciones → Llaves de API):
//     EPAYCO_PUBLIC_KEY      = public_key   ← OBLIGATORIA (API + checkout)
//     EPAYCO_PRIVATE_KEY     = private_key  ← OBLIGATORIA (API)
//     EPAYCO_CUST_ID_CLIENTE = p_cust_id_cliente  (sólo para validar la
//     EPAYCO_P_KEY           = p_key              firma del webhook)
//     EPAYCO_MODE            = 'test' (pruebas) | 'live' (cobros reales)
//
//  🎛️  TODO SE MANEJA DESDE FIRESTORE → `config_pagos/epayco`
//       produccion     : false = botón OCULTO · true = VISIBLE en la app
//       modo           : 'test' cobra en pruebas · 'live' cobra de verdad
//       custIdCliente  : p_cust_id_cliente
//       pKey           : p_key
//       publicKey/privateKey : llaves del API (opcionales)
//       paises         : lista blanca (vacía = todos los países)
//       excluirPaises  : lista negra (vacía = ninguno excluido;
//                        poné ["CO"] si querés ocultarlo en Colombia)
//       forzar         : true = mostrar en TODO el mundo (pruebas)
//     Se relee cada PAGOS_TTL_MS y se publica el espejo público, así que
//     cambiás las llaves de producción y prendés el botón SIN tocar la app.
//
//  Flujo (idéntico al de Mercado Pago / Rapid para la app):
//     1. La app llama POST /epayco/crear-orden  → { initPoint }
//     2. El VPS crea la SESIÓN en la API de ePayco y devuelve
//        https://secure.epayco.co/checkout.php?sessionId=<id>
//     3. La app abre ese checkout en el WebView; el cliente paga
//     4. ePayco avisa por POST /epayco/confirmacion (activa la membresía)
//        y devuelve el navegador a GET /epayco/respuesta?ref_payco=<id>
//
//  ⚠️  El checkout CLÁSICO por URL (p_cust_id_cliente + p_key + x_signature)
//      YA NO EXISTE: la página del checkout es una SPA que sólo entiende
//      `sessionId`, así que con la URL clásica el cliente veía una **página
//      404**. Por eso ahora la orden se crea por API (ver abajo).
//
//  En el panel de ePayco, si hay que registrar URLs, usá:
//        URL de respuesta:     http://5.161.88.42:3000/epayco/respuesta
//        URL de confirmación:  http://5.161.88.42:3000/epayco/confirmacion
//
//  Firmas MD5 del checkout viejo (sólo se usan para *intentar* validar la
//  firma del webhook de confirmación; si no coincide se avisa en el log y,
//  por defecto, NO se bloquea el pago — ver `firmaObligatoria`):
//     x_signature (respuesta) = md5(p_cust_id_cliente ^ p_key ^ x_ref_payco
//                                   ^ x_transaction_id ^ x_amount ^ x_currency_code)
//     Si ePayco llegara a usar otra variante, revisá `epaycoFirmaRespuesta()`
//     y los logs: la firma recibida se compara y se avisa en el log.
//
//  Códigos de respuesta (x_cod_response):
//     1 = aceptada · 2 = rechazada · 3 = pendiente · 4 = fallida
// ════════════════════════════════════════════════════════════════
// Credenciales de RESPALDO: variables de entorno o `credenciales.local.json`.
// La fuente de verdad es `config_pagos/epayco` en Firestore (igual que
// Rapid): ahí podés cambiar llaves y pasar a producción sin tocar el VPS.
const EPAYCO_CUST_ID = credencial('EPAYCO_CUST_ID_CLIENTE');
const EPAYCO_P_KEY = credencial('EPAYCO_P_KEY');
// Llaves del API de ePayco (no las usa el checkout hospedado, pero quedan
// disponibles y se muestran enmascaradas en /epayco/diag).
const EPAYCO_PUBLIC_KEY = credencial('EPAYCO_PUBLIC_KEY');
const EPAYCO_PRIVATE_KEY = credencial('EPAYCO_PRIVATE_KEY');
const EPAYCO_MODE = (process.env.EPAYCO_MODE || 'test').toLowerCase(); // 'test' | 'live'
const EPAYCO_MONEDA = process.env.EPAYCO_CURRENCY || 'COP';
const EPAYCO_PAIS = process.env.EPAYCO_COUNTRY || 'CO';
const EPAYCO_VPS = process.env.EPAYCO_VPS_URL || 'http://5.161.88.42:3000';
const EPAYCO_CHECKOUT_URL =
  process.env.EPAYCO_CHECKOUT_URL || 'https://secure.epayco.co/checkout.php';

// 🚧 Tope de monto de ePayco (en COP). 0 = sin tope.
//   En modo PRUEBAS ePayco rechaza montos fuera de 5.000–200.000 COP.
//   Si lo cargás (Firestore `montoMax` o env EPAYCO_MONTO_MAX), la app
//   avisa con un mensaje claro "supera el monto máximo" en lugar del error
//   técnico de ePayco. En LIVE poné el tope real de tu cuenta (o 0).
const EPAYCO_MONTO_MAX = Number(process.env.EPAYCO_MONTO_MAX || 0);

// ¿En qué países se muestra el botón de ePayco?
//   EPAYCO_PAISES         → lista blanca (vacía = TODOS los países)
//   EPAYCO_EXCLUIR_PAISES → lista negra (VACÍA por defecto = TODOS los países,
//                           incluida Colombia). Si algún día querés que en
//                           Colombia solo cobre Mercado Pago, poné "CO".
//   EPAYCO_FORZAR=true    → mostrarlo en TODO el mundo (solo para pruebas)
const listaPaises = (valor) =>
  String(valor === undefined || valor === null ? '' : valor)
    .split(',')
    .map((p) => p.trim().toUpperCase())
    .filter((p) => p.length === 2);
const EPAYCO_PAISES = listaPaises(process.env.EPAYCO_PAISES);
const EPAYCO_EXCLUIR_PAISES = listaPaises(process.env.EPAYCO_EXCLUIR_PAISES);

// Config en uso (mutable: se refresca desde Firestore cada PAGOS_TTL_MS).
let EPAYCO_CFG = {
  // OJO: `produccion` sólo decide si el BOTÓN se muestra en la app
  // (el cobro real de pruebas/live lo decide `modo`).
  produccion: aBool(process.env.EPAYCO_PRODUCCION),
  modo: EPAYCO_MODE,
  custIdCliente: EPAYCO_CUST_ID,
  pKey: EPAYCO_P_KEY,
  publicKey: EPAYCO_PUBLIC_KEY,
  privateKey: EPAYCO_PRIVATE_KEY,
  moneda: EPAYCO_MONEDA,
  pais: EPAYCO_PAIS,
  paises: EPAYCO_PAISES,
  excluirPaises: EPAYCO_EXCLUIR_PAISES,
  forzar: aBool(process.env.EPAYCO_FORZAR),
  montoMax: EPAYCO_MONTO_MAX,
  checkoutUrl: EPAYCO_CHECKOUT_URL,
  firmaObligatoria: aBool(process.env.EPAYCO_FIRMA_OBLIGATORIA),
  // ¿Se corta la membresía sola si ePayco informa que el cobro se reversó o se
  // anuló? Por defecto NO (false): primero se marca la orden como REVERSADO y
  // soporte decide. Se prende desde `config_pagos/epayco` → `revertirAuto: true`.
  revertirAuto: aBool(process.env.EPAYCO_REVERTIR_AUTO),
  // Conciliación periódica contra la API (activa/reversa cobros que ePayco no
  // notificó por webhook). Apagable con `config_pagos/epayco.conciliarAuto=false`.
  conciliarAuto:
    process.env.EPAYCO_CONCILIAR_AUTO === undefined
      ? true
      : aBool(process.env.EPAYCO_CONCILIAR_AUTO),
};
let epaycoCfgLeido = 0;

// MD5 en hexadecimal — es la firma que usa ePayco. Se hace el require acá
// adentro para que este módulo no dependa del `crypto` del bloque de PayPal.
function md5Hex(txt) {
  return require('crypto')
    .createHash('md5')
    .update(String(txt), 'utf8')
    .digest('hex');
}

// Firma de la ORDEN (la que viaja en la URL del checkout).
function epaycoFirmaOrden(cfg, idInvoice, monto, moneda) {
  return md5Hex(
    [cfg.custIdCliente, cfg.pKey, idInvoice, monto, moneda].join('^')
  );
}

// Firma que ePayco devuelve en la respuesta / confirmación.
function epaycoFirmaRespuesta(cfg, d) {
  return md5Hex(
    [
      cfg.custIdCliente,
      cfg.pKey,
      d.x_ref_payco,
      d.x_transaction_id,
      d.x_amount,
      d.x_currency_code,
    ].join('^')
  );
}

// ¿La firma que envió ePayco coincide con la esperada?
function epaycoFirmaOk(cfg, d) {
  const recibida = String(d.x_signature || '').trim().toLowerCase();
  if (!recibida) return false;
  return recibida === epaycoFirmaRespuesta(cfg, d).toLowerCase();
}

// ¿La transacción quedó APROBADA? (1 = aceptada · 3 = pendiente)
// La lógica pura vive en `./epayco_estado.js` (con tests: npm test).
//
// ⚠️ CARGA DEFENSIVA. Subir `index.js` sin `epayco_estado.js` tiraba TODO el
// servidor con "Cannot find module './epayco_estado'" (comprobado en el VPS:
// 101 reinicios y el puerto 3000 muerto → la app decía "no se pudo conectar
// con el servidor" en TODAS las pantallas). Una dependencia de más no puede
// dejar sin servicio a todos los clientes: si falta, se usa esta copia.
let esAprobada, esPendiente, estadoFinal, esReverso, paresFacturaRef;
try {
  ({ esAprobada, esPendiente, estadoFinal, esReverso, paresFacturaRef } = require('./epayco_estado'));
} catch (e) {
  console.error(
    '[EPAYCO] ⚠️ No pude cargar ./epayco_estado.js (subilo junto a index.js): ' +
      'uso la copia interna.',
    e && e.message
  );
  const normCod = (v) => String(v == null ? '' : v).trim();
  const codigosMalos = ['2', '4', '6'];
  esAprobada = (codigo) => normCod(codigo) === '1';
  esPendiente = (codigo) => normCod(codigo) === '3';
  estadoFinal = (estadoPrevio, codigo) => {
    const previo = normCod(estadoPrevio).toUpperCase();
    if (previo === 'REVERSADO') return 'REVERSADO';
    const nuevo = esAprobada(codigo)
      ? 'PAGADO'
      : esPendiente(codigo)
        ? 'PENDIENTE'
        : 'RECHAZADO';
    if (nuevo === 'PENDIENTE' && previo === 'PAGADO') return 'PAGADO';
    return nuevo;
  };
  esReverso = (estadoApi, codigo) =>
    /revers|anulad|refund|devol|rechaz|fallid|declinad|cancel|void/i.test(
      normCod(estadoApi)
    ) || codigosMalos.includes(normCod(codigo));
  // Misma regla que el módulo: factura SG-XXXXXX-XXXXXXXX + el número más
  // largo de la línea como ref_payco.
  paresFacturaRef = (texto) => {
    const re = /SG-[A-Za-z0-9]{6}-[A-Za-z0-9]{8}/gi;
    const salida = [];
    const yaEsta = new Set();
    for (const linea of normCod(texto).split(/\r?\n/)) {
      const facturas = normCod(linea).match(re);
      if (!facturas || !facturas.length) continue;
      const numeros = (normCod(linea).replace(re, ' ').match(/\d{3,}/g) || []).filter(
        (n) => n.length >= 6
      );
      if (!numeros.length) continue;
      const ref = numeros.slice().sort((a, b) => b.length - a.length)[0];
      // Mismo criterio que el módulo: se respeta el caso del ID (Firestore
      // distingue mayúsculas) y sólo se usa en mayúsculas para deduplicar.
      const factura = normCod(facturas[0]);
      const clave = factura.toUpperCase();
      if (yaEsta.has(clave)) continue;
      yaEsta.add(clave);
      salida.push({ factura, ref });
    }
    return salida;
  };
}
const epaycoAprobada = (codigo) => esAprobada(codigo);
const epaycoPendiente = (codigo) => esPendiente(codigo);

// Tope de ePayco EN COP **para la app**.
//
// ⚠️ El `montoMax` de Firebase está en la MISMA moneda que `moneda` (o sea, en
//    USD si cobrás en dólares), pero la app compara ese tope contra el precio
//    del plan en COP (`PreciosService.epaycoPermiteMonto(precioCop)`). Si le
//    mandábamos el número crudo (ej: 62), la app escondía el botón en TODOS los
//    planes. Por eso lo publicamos convertido con la tasa del día:
//      · moneda COP → se manda tal cual (no cambia nada).
//      · moneda USD → se convierte a COP con `montoCop` (mismo redondeo/margen
//        que usan los precios de `/precios`, así el tope y el precio son
//        directamente comparables).
//      · montoMax = 0 → 0 (sin tope).
//    El VPS sigue validando contra el valor crudo en `cfg.moneda`, así que el
//    tope real del cobro no cambia.
async function epaycoMontoMaxCop(cfg, tasa) {
  const max = Number((cfg && cfg.montoMax) || 0);
  if (!(max > 0)) return 0;
  if (String((cfg && cfg.moneda) || 'COP').toUpperCase() !== 'USD') return max;
  try {
    const t = Number(tasa) > 0 ? Number(tasa) : (await obtenerTasaUsdCop()).valor;
    return montoCop({ precio: max }, t);
  } catch (e) {
    // Sin tasa no inventamos un tope: 0 = sin tope (el botón se muestra y el
    // cobro real lo valida ePayco).
    console.warn('[EPAYCO] No pude convertir montoMax a COP:', e.message);
    return 0;
  }
}

// ════════════════════════════════════════════════════════════════
//  API DE ePayco — el checkout actual trabaja con SESIÓN, no con URL
//
//  ⚠️ IMPORTANTE (verificado contra ePayco el 2026-09-20):
//  el "checkout clásico" por URL (p_cust_id_cliente + p_key + x_signature)
//  YA NO EXISTE: la página del checkout es una SPA que sólo entiende
//  `sessionId` (por eso daba una página 404). El flujo correcto es:
//
//    1. POST {API}/login  (Basic base64(public_key:private_key)) → { token }
//    2. POST {API}/payment/session/create (Bearer token)         → { data.sessionId }
//    3. El cliente abre  https://secure.epayco.co/checkout.php?sessionId=<id>
//
//  Las llaves que valen son PUBLIC_KEY + PRIVATE_KEY (panel de ePayco).
//  custIdCliente/pKey quedan sólo para intentar validar la firma del
//  webhook de confirmación (si no coincide se avisa en el log; no bloquea).
// ════════════════════════════════════════════════════════════════
const EPAYCO_API_URL = process.env.EPAYCO_API_URL || 'https://apify.epayco.co';

// Token de la API (dura ~20 min: se renueva solo cuando está por vencer).
let epaycoToken = { valor: '', expira: 0 };

async function epaycoLogin({ forzar = false } = {}) {
  const cfg = await refrescarConfigEpayco();
  if (!cfg.publicKey || !cfg.privateKey) {
    throw new Error('faltan publicKey/privateKey de ePayco');
  }
  if (!forzar && epaycoToken.valor && Date.now() < epaycoToken.expira) {
    return epaycoToken.valor;
  }
  const basic = Buffer.from(`${cfg.publicKey}:${cfg.privateKey}`).toString('base64');
  const resp = await fetch(`${EPAYCO_API_URL}/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${basic}`,
    },
    body: '{}',
  });
  const txt = await resp.text();
  let json = null;
  try {
    json = JSON.parse(txt);
  } catch (_) {
    json = null;
  }
  if (!json || !json.token) {
    throw new Error(`ePayco login ${resp.status}: ${txt.slice(0, 200)}`);
  }
  epaycoToken = { valor: json.token, expira: Date.now() + 15 * 60 * 1000 };
  console.log('[EPAYCO] Token de API obtenido (válido 15 min)');
  return json.token;
}

// Crea la sesión de pago y devuelve el sessionId.
// ¿ePayco espera el checkout V2 para nuestra cuenta? (sólo informativo)
//   GET …/commerce/v2/check?publicKey=<PUB>  → { isV2: true|false }
// Con `false` (nuestro caso) el checkout válido es el CLÁSICO (V1) por JS:
//   ePayco.checkout.configure({ key, test }).open(datos)
async function epaycoEsV2(cfg) {
  try {
    const r = await fetch(
      'https://ms-checkout-create-transaction.epayco.co/commerce/v2/check?publicKey=' +
        encodeURIComponent(cfg.publicKey || ''),
      { headers: { Accept: 'application/json' } }
    );
    const j = await r.json();
    return j && (j.isV2 === true || j.isv2 === true);
  } catch (e) {
    console.warn('[EPAYCO] No pude consultar si la cuenta es V2:', e.message);
    return null;
  }
}

// Crea la sesión de pago (API V2 de ePayco) — sólo se usa en /epayco/diag.
// ⚠️ Límites de ePayco: en modo PRUEBAS el monto debe estar entre 5.000 y
// 200.000 COP (los planes de 6 meses y 1 año superan ese tope → hay que
// probarlos en LIVE o consultar con ePayco el tope de la cuenta).
async function epaycoCrearSesion(datos) {
  const token = await epaycoLogin();
  const resp = await fetch(`${EPAYCO_API_URL}/payment/session/create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(datos),
  });
  const txt = await resp.text();
  let json = null;
  try {
    json = JSON.parse(txt);
  } catch (_) {
    json = null;
  }
  const sessionId = json && json.data && json.data.sessionId;
  if (!sessionId) {
    // ePayco responde 200 con success:false y una lista de errores muy
    // explicativa (ej: "property Amount must be between 5000 and 200000"):
    // la mostramos tal cual para no perder tiempo adivinando.
    const errores = json && json.data && Array.isArray(json.data.errors)
      ? json.data.errors.map((e) => e.errorMessage || e.codError).join(' | ')
      : '';
    const detalle = errores || (json && json.textResponse) || txt.slice(0, 400);
    throw new Error(`ePayco sesión ${resp.status}: ${detalle}`);
  }
  return sessionId;
}

// Busca una orden por su `ref_payco` (la vuelta del checkout trae ese id).
async function epaycoBuscarOrdenPorRef(ref) {
  if (!ref) return null;
  try {
    const snap = await db
      .collection('epayco_ordenes')
      .where('refPayco', '==', String(ref))
      .limit(1)
      .get();
    if (snap.docs && snap.docs.length) return snap.docs[0].data();
  } catch (e) {
    console.warn('[EPAYCO] No pude buscar la orden por ref:', e.message);
  }
  return null;
}

// Lee (o crea) `config_pagos/epayco` y deja EPAYCO_CFG actualizado.
// Mismo comportamiento que Rapid: si el documento no existe se crea en
// PRUEBAS (`produccion=false`) → el botón queda OCULTO en la app hasta que
// lo pongas en `true` desde la consola de Firebase.
async function refrescarConfigEpayco({ forzar = false } = {}) {
  if (!forzar && Date.now() - epaycoCfgLeido < PAGOS_TTL_MS) return EPAYCO_CFG;
  try {
    const ref = db.collection('config_pagos').doc('epayco');
    const doc = await ref.get();
    if (!doc.exists) {
      const base = {
        produccion: aBool(process.env.EPAYCO_PRODUCCION),
        modo: EPAYCO_MODE,
        custIdCliente: EPAYCO_CUST_ID,
        pKey: EPAYCO_P_KEY,
        publicKey: EPAYCO_PUBLIC_KEY,
        privateKey: EPAYCO_PRIVATE_KEY,
        pais: EPAYCO_PAIS,
        moneda: EPAYCO_MONEDA,
        paises: EPAYCO_PAISES,
        excluirPaises: EPAYCO_EXCLUIR_PAISES,
        forzar: aBool(process.env.EPAYCO_FORZAR),
        montoMax: EPAYCO_MONTO_MAX,
        firmaObligatoria: aBool(process.env.EPAYCO_FIRMA_OBLIGATORIA),
        revertirAuto: aBool(process.env.EPAYCO_REVERTIR_AUTO),
        conciliarAuto: true,
        nota:
          'produccion=false → botón OCULTO en la app · true → VISIBLE. modo: test|live (decide si se cobra de verdad). ' +
          'paises=lista blanca (vacía = todos) · excluirPaises=lista negra (vacía = TODOS, incluida Colombia; poné CO para ocultarlo en Colombia). ' +
          'revertirAuto=true → si ePayco informa un reverso/anulación, se corta la membresía sola. ' +
          'conciliarAuto=false → apaga la conciliación periódica contra la API de ePayco.',
        actualizado: admin.firestore.Timestamp.now(),
      };
      await ref.set(base, { merge: true });
      EPAYCO_CFG = { ...base, checkoutUrl: EPAYCO_CHECKOUT_URL };
      epaycoCfgLeido = Date.now();
      console.log('[PAGOS] config_pagos/epayco CREADA (botón oculto)');
      await publicarEspejoPasarelas();
      return EPAYCO_CFG;
    }
    const d = doc.data() || {};
    const produccion = aBool(d.produccion);
    // OJO: si falta `modo` se usa el del VPS / archivo local (test|live).
    // NO se deduce de `produccion`, para que prender el botón nunca active
    // cobros reales por accidente.
    const modo = String(d.modo || EPAYCO_MODE).toLowerCase();
    EPAYCO_CFG = {
      produccion,
      produccionCrudo: d.produccion === undefined ? '(falta el campo)' : String(d.produccion),
      modo,
      custIdCliente: String(d.custIdCliente || EPAYCO_CUST_ID).trim(),
      pKey: String(d.pKey || EPAYCO_P_KEY).trim(),
      publicKey: String(d.publicKey || EPAYCO_PUBLIC_KEY).trim(),
      privateKey: String(d.privateKey || EPAYCO_PRIVATE_KEY).trim(),
      moneda: String(d.moneda || EPAYCO_MONEDA).trim(),
      pais: String(d.pais || EPAYCO_PAIS).trim(),
      paises: listaPaises(d.paises === undefined ? EPAYCO_PAISES : d.paises),
      excluirPaises: listaPaises(
        d.excluirPaises === undefined ? EPAYCO_EXCLUIR_PAISES : d.excluirPaises
      ),
      forzar: d.forzar === undefined ? aBool(process.env.EPAYCO_FORZAR) : aBool(d.forzar),
      montoMax: Number(d.montoMax === undefined ? EPAYCO_MONTO_MAX : d.montoMax) || 0,
      checkoutUrl: String(d.checkoutUrl || EPAYCO_CHECKOUT_URL).trim(),
      firmaObligatoria:
        d.firmaObligatoria === undefined
          ? aBool(process.env.EPAYCO_FIRMA_OBLIGATORIA)
          : aBool(d.firmaObligatoria),
      revertirAuto:
        d.revertirAuto === undefined
          ? aBool(process.env.EPAYCO_REVERTIR_AUTO)
          : aBool(d.revertirAuto),
      conciliarAuto: d.conciliarAuto === undefined ? true : aBool(d.conciliarAuto),
    };
    epaycoCfgLeido = Date.now();
    await publicarEspejoPasarelas();
  } catch (e) {
    console.error('[EPAYCO] No pude leer config_pagos/epayco (uso respaldo):', e.message);
    epaycoCfgLeido = Date.now() - PAGOS_TTL_MS + 10000; // reintenta en 10 s
  }
  return EPAYCO_CFG;
}

// Número de factura único que le mandamos a ePayco (x_id_invoice).
// Formato: SG-<6 del uid>-<tiempo en base 36>.
function epaycoIdInvoice(uid) {
  return `SG-${String(uid || '').slice(0, 6)}-${Date.now().toString(36).toUpperCase()}`;
}

// Activa la membresía de una transacción de ePayco (IDEMPOTENTE).
// `datos` = lo que manda ePayco (respuesta del navegador o confirmación).
// Devuelve true si quedó activa (o ya lo estaba) y false si no aplica.
async function epaycoActivarTransaccion(datos, cfg, origen) {
  // ⚠️ ¿POR QUÉ `x_extra3`?
  //   Cuando el cliente vuelve del checkout, ePayco muchas veces SÓLO manda
  //   `?ref_payco=<id>` (sin `x_id_invoice`). Sin la factura no se puede saber
  //   de quién es el cobro y el pago quedaba "perdido" en la app. Por eso el
  //   checkout viaja con `extra3 = <factura>` (ver `/epayco/checkout`): así la
  //   factura vuelve SIEMPRE, aunque ePayco no repita `x_id_invoice`.
  const idInvoice = String(datos.x_id_invoice || datos.x_extra3 || '').trim();
  const refPayco = String(datos.x_ref_payco || datos.ref_payco || '').trim();
  const codigo = String(datos.x_cod_response || '').trim();

  // uid / planId: primero en la orden guardada; si no, en x_extra1/x_extra2.
  let uid = String(datos.x_extra1 || '').trim();
  let planId = String(datos.x_extra2 || '').trim();
  let monto = Number(datos.x_amount || 0);
  let estadoActual = '';
  if (idInvoice) {
    const snap = await db.collection('epayco_ordenes').doc(idInvoice).get();
    if (snap.exists) {
      const o = snap.data() || {};
      estadoActual = String(o.estado || '').trim().toUpperCase();
      uid = uid || o.uid || '';
      planId = planId || o.planId || '';
      monto = monto || Number(o.monto || 0);
    }
  }

  // Estado nuevo. Los reintentos de ePayco pueden llegar desordenados: un
  // "pendiente" (3) atrasado NO puede deshacer un cobro ya PAGADO (y un cobro
  // REVERSADO no revive). La regla vive en `./epayco_estado.js`.
  const estadoNuevo = estadoFinal(estadoActual, codigo);

  // Guardamos SIEMPRE lo que respondió ePayco (sirve de auditoría).
  const datosOrden = {
    idInvoice: idInvoice || null,
    refPayco: refPayco || null,
    transaccionId: String(datos.x_transaction_id || '') || null,
    // Estado legible para soporte (en `epayco_ordenes/<factura>`):
    // PAGADO · PENDIENTE · RECHAZADO (y REVERSADO desde la conciliación)
    estado: estadoNuevo,
    codResponse: codigo || null,
    respuesta: String(datos.x_response || '') || null,
    motivo: String(datos.x_response_reason_text || '') || null,
    franquicia: String(datos.x_franchise || '') || null,
    emailCliente: String(datos.x_customer_email || '') || null,
    monto,
    moneda: String(datos.x_currency_code || '').trim() || null,
    origen,
    actualizadoEn: admin.firestore.Timestamp.now(),
  };
  await db
    .collection('epayco_ordenes')
    .doc(idInvoice || refPayco || `sin-factura-${Date.now()}`)
    .set(datosOrden, { merge: true });

  if (!uid || !planId) {
    // Respaldo: buscar la orden por `ref_payco` (por si el webhook no trae
    // x_extra1/x_extra2 ni la factura nuestra).
    const otra = await epaycoBuscarOrdenPorRef(refPayco);
    if (otra) {
      uid = uid || otra.uid || '';
      planId = planId || otra.planId || '';
      monto = monto || Number(otra.monto || 0);
    }
  }
  if (!uid || !planId) {
    console.warn(`[EPAYCO] (${origen}) No pude identificar uid/plan: factura=${idInvoice} ref=${refPayco}`);
    return false;
  }
  if (!epaycoAprobada(codigo)) {
    console.log(`[EPAYCO] (${origen}) Transacción NO aprobada: cod=${codigo} factura=${idInvoice}`);
    return false;
  }
  const fecha = await activarMembresia(
    uid,
    planId,
    'ePayco',
    refPayco ? `pago_${refPayco}` : null,
    'epayco_ordenes'
  );
  if (fecha) {
    // Deja la factura marcada como activada (para soporte).
    await db
      .collection('epayco_ordenes')
      .doc(idInvoice || `pago_${refPayco}`)
      .set({ activado: true, activadoEn: admin.firestore.Timestamp.now() }, { merge: true });
  }
  return !!fecha;
}

// Busca una clave en un JSON de ePayco sin depender del nivel ni de las
// mayúsculas (la API usa nombres distintos según el endpoint).
function buscarClaveEnJson(obj, nombres, profundidad = 3) {
  if (!obj || typeof obj !== 'object' || profundidad < 0) return undefined;
  const buscados = nombres.map((n) => String(n).toLowerCase());
  for (const [k, v] of Object.entries(obj)) {
    if (buscados.includes(String(k).toLowerCase())) return v;
  }
  for (const v of Object.values(obj)) {
    const r = buscarClaveEnJson(v, nombres, profundidad - 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

// Estado REAL de una transacción en ePayco.
//   GET {API}/transaction/detail?refPayco=<ref>
// Verificado contra la API (21/09/2026): existe y responde 200.
// Sirve para no depender del webhook de confirmación: si el cliente pagó y la
// notificación no llegó, igual sabemos que está aprobada.
/// ⚠️ CONTRATO IMPORTANTE: devuelve
///   · `null`  → **no sé** (la API no contestó / error HTTP / llaves malas).
///   · objeto  → ePayco contestó: `ok=true` sólo si la transacción está
///               APROBADA, y `ok=false` si existe pero NO está aprobada
///               (pendiente, rechazada o reversada).
/// La diferencia importa: un `null` NO prueba que el pago esté mal (puede ser
/// un corte de red), mientras que `ok=false` sí es una respuesta de ePayco.
async function epaycoConsultarEstado(refPayco) {
  if (!refPayco) return null;
  const token = await epaycoLogin();
  const resp = await fetch(
    `${EPAYCO_API_URL}/transaction/detail?refPayco=${encodeURIComponent(refPayco)}`,
    { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } }
  );
  const txt = await resp.text();
  let json = null;
  try {
    json = JSON.parse(txt);
  } catch (_) {
    json = null;
  }
  if (!resp.ok) {
    // 401/403/404/500… = la API no nos dijo nada útil sobre el cobro.
    console.warn(
      `[EPAYCO] transaction/detail ${refPayco} → HTTP ${resp.status}: ${txt.slice(0, 200)}`
    );
    return null;
  }
  if (!json) return null;
  const j = json.data && typeof json.data === 'object' ? json.data : json;
  const codigo = String(
    buscarClaveEnJson(j, ['x_cod_response', 'codresponse', 'cod_response', 'x_cod_respuesta']) ?? ''
  ).trim();
  const estado = String(
    buscarClaveEnJson(j, ['x_transaction_state', 'transaction_state', 'estado', 'status']) ?? ''
  ).trim();
  const ok =
    codigo === '1' || /aceptad|aprobad|exitos|paid|complet/i.test(estado);
  // ePayco contesta `success:false` cuando la ref NO existe en la cuenta
  // ("referencePayco invalid"), y eso NO es lo mismo que "existe pero está
  // pendiente": para soporte (reparar un cobro) la diferencia es todo.
  const errorApi =
    json.success === false
      ? String(
          json.textResponse ||
            (Array.isArray(j.errores) && j.errores[0]
              ? j.errores[0].errorMessage || j.errores[0].codError
              : '') ||
            ''
        ).trim()
      : '';
  // ¿ePayco la marcó como cobro de PRUEBA? (sirve para distinguir un pago real)
  const testRequest = String(
    buscarClaveEnJson(j, ['x_test_request', 'test_request']) ?? ''
  ).trim();
  return {
    ok,
    codigo: codigo || (ok ? '1' : ''),
    estado,
    errorApi,
    testRequest,
    idInvoice: String(buscarClaveEnJson(j, ['x_id_invoice', 'id_invoice', 'invoice']) ?? ''),
    refPayco: String(buscarClaveEnJson(j, ['x_ref_payco', 'ref_payco', 'referencepayco']) ?? refPayco),
    transaccionId: String(buscarClaveEnJson(j, ['x_transaction_id', 'transaction_id']) ?? ''),
    monto: Number(buscarClaveEnJson(j, ['x_amount', 'amount']) ?? 0) || null,
    moneda: String(buscarClaveEnJson(j, ['x_currency_code', 'currency_code', 'currency']) ?? ''),
    franquicia: String(buscarClaveEnJson(j, ['x_franchise', 'franchise']) ?? ''),
    email: String(buscarClaveEnJson(j, ['x_customer_email', 'customer_email', 'email']) ?? ''),
    crudo: json,
  };
}

// ── ¿El cobro SIGUE aprobado en ePayco? (reversos / anulaciones) ──
// ePayco NO avisa por webhook cuando una transacción se reversa o se anula
// desde su panel (y en el panel de pruebas se puede "actualizar" o "remover"
// sin que llegue ninguna notificación), así que el estado local se contrasta
// contra la API:
//   · 'ok'         → sigue aprobada.
//   · 'reversado'  → ePayco dice que YA NO está aprobada → la orden se marca
//                    REVERSADO y, si `revertirAuto` está prendido, se corta la
//                    membresía (`activo:false` + `pagoReversado`).
//   · 'desconocido'→ la API no contestó o no fue concluyente: NO se toca nada.
async function epaycoRevisarVigencia(factura, orden, cfg, ttlMs) {
  const o = orden || {};
  const refPayco = String(o.refPayco || '').trim();
  if (!refPayco) return 'desconocido';
  let det = null;
  try {
    det = await conCache(`epayco-vig:${refPayco}`, ttlMs || 120000, () =>
      epaycoConsultarEstado(refPayco)
    );
  } catch (e) {
    return 'desconocido';
  }
  if (!det) return 'desconocido';
  if (det.ok) return 'ok';

  // Sólo se da por reversado si ePayco lo dice EXPLÍCITAMENTE: un estado vacío
  // no alcanza (podría ser una respuesta incompleta de la API).
  const estadoApi = String(det.estado || '').trim();
  const codigo = String(det.codigo || '').trim();
  if (!esReverso(estadoApi, codigo)) return 'desconocido';

  const ahora = admin.firestore.Timestamp.now();
  await db.collection('epayco_ordenes').doc(factura).set(
    {
      estado: 'REVERSADO',
      estadoEpayco: estadoApi || null,
      codResponse: codigo || null,
      reversadoEn: ahora,
      reversadoDetectadoPor: 'conciliacion',
    },
    { merge: true }
  );
  console.log(
    `[EPAYCO] ⚠️ ${factura} estaba PAGADO pero ePayco ahora informa ` +
      `"${estadoApi || codigo}" → REVERSADO`
  );

  if (cfg && cfg.revertirAuto && o.uid) {
    await db
      .collection('user')
      .doc(String(o.uid))
      .set(
        {
          activo: false,
          pagoReversado: true,
          pagoReversadoEn: ahora,
          pagoReversadoFactura: factura,
        },
        { merge: true }
      );
    console.log(
      `[EPAYCO] ⛔ uid=${o.uid} quedó inactivo por el reverso de ${factura} (revertirAuto=true)`
    );
  } else {
    console.warn(
      `[EPAYCO] El reverso de ${factura} (uid=${o.uid || '?'}) NO corta la membresía: ` +
        'poné `revertirAuto: true` en config_pagos/epayco si querés que se corte sola.'
    );
  }
  return 'reversado';
}

// ── Pagos de ePayco ya ACREDITADOS de un usuario (activa lo que falte) ──
// Lo usa el botón "Verificar estado" de la app y `/epayco/reparar` (soporte).
//
// Se apoya en `epayco_ordenes/<factura>`, que el VPS escribe tanto cuando vuelve
// el navegador (`/epayco/respuesta`) como cuando llega el webhook
// (`/epayco/confirmacion`): si ahí quedó `estado: PAGADO`, el cobro existe.
//
// · `activado` lo pone `epaycoActivarTransaccion` cuando ya extendió la
//   membresía → en ese caso lo contamos como pagado pero NO se extiende de nuevo.
// · Sin `orderBy` a propósito: así no hace falta crear un índice compuesto
//   (uid + fecha) en Firestore para que esto funcione.
async function epaycoVerificarPagos(uidFiltro, planFiltro) {
  const activados = [];
  const yaActivos = [];
  const reversados = [];
  if (!uidFiltro) return { activados, yaActivos, reversados };
  // ⚠️ Sin `orderBy` (para no exigir un índice compuesto) Firestore devuelve
  // los documentos en orden de ID: `SG-<uid>-<base36 del tiempo>` crece con el
  // tiempo, así que con `limit(25)` se quedaban AFUERA justo los pagos MÁS
  // NUEVOS, que son los que el cliente está reclamando. Se traen 50 y se
  // ordenan en memoria (más nuevos primero), como en `paypalVerificarPagos`.
  const snap = await db
    .collection('epayco_ordenes')
    .where('uid', '==', String(uidFiltro))
    .limit(50)
    .get();
  const docs = snap.docs
    .slice()
    .sort(
      (a, b) =>
        (fechaAMs(b.data().creadoEn) || fechaAMs(b.data().actualizadoEn)) -
        (fechaAMs(a.data().creadoEn) || fechaAMs(a.data().actualizadoEn))
    );
  const cfg = await refrescarConfigEpayco();
  let consultas = 0; // para no golpear la API de ePayco si hay muchas órdenes
  let revisiones = 0; // ídem, para el control de reversos (cobros ya pagados)
  for (const d of docs) {
    const o = d.data() || {};
    const factura = d.id;
    // El espejo de idempotencia (`pago_<ref>`) no es una orden de compra.
    if (factura.startsWith('pago_')) continue;
    if (String(o.uid || '') !== String(uidFiltro)) continue;
    const planId = String(o.planId || '');
    if (!PLANES_MP[planId]) continue;
    if (planFiltro && planId !== planFiltro) continue;
    const refPayco = String(o.refPayco || '');
    let estado = String(o.estado || '').toUpperCase();

    // Si la orden NO figura pagada pero tenemos la referencia, le preguntamos a
    // ePayco el estado REAL de la transacción: cubre el caso "el cliente pagó
    // pero el webhook de confirmación nunca llegó".
    if (estado !== 'PAGADO' && refPayco && consultas < 5) {
      consultas++;
      try {
        // Caché de 20 s: el auto-chequeo de la app pregunta cada pocos segundos.
        const det = await conCache(`epayco:${refPayco}`, 20000, () =>
          epaycoConsultarEstado(refPayco)
        );
        if (det && det.ok) {
          console.log(
            `[EPAYCO] Consulta ${refPayco} → ${det.estado || det.codigo} (APROBADA) factura=${factura}`
          );
          await epaycoActivarTransaccion(
            {
              x_id_invoice: det.idInvoice || factura,
              x_ref_payco: det.refPayco || refPayco,
              x_cod_response: det.codigo || '1',
              x_transaction_id: det.transaccionId || '',
              x_amount: det.monto || '',
              x_currency_code: det.moneda || '',
              x_franchise: det.franquicia || '',
              x_customer_email: det.email || '',
              // uid/planId explícitos (los saca de la orden guardada).
              x_extra1: String(o.uid || uidFiltro),
              x_extra2: planId,
            },
            cfg,
            'consulta'
          );
          estado = 'PAGADO';
        } else if (det && det.estado) {
          console.log(`[EPAYCO] Consulta ${refPayco} → ${det.estado} (no aprobada)`);
        }
      } catch (e) {
        console.warn(`[EPAYCO] No pude consultar ${refPayco}:`, e.message);
      }
    }
    if (estado !== 'PAGADO') continue;

    // La orden figura activada por nosotros, pero ESO NO PRUEBA que la
    // membresía esté en el perfil: si `user/{uid}` se pisó después (o la
    // activación quedó a medias), el botón "Verificar estado" nunca lo
    // reparaba porque acá se cortaba el proceso. Ahora se mira el perfil
    // (una lectura por orden marcada) y sólo se da por aplicada si tiene
    // rastro de renovación del momento del cobro (`activacionYaAplicada`,
    // con sus 5 min de holgura); si no, cae al camino normal y se repara.
    if (o.activado === true) {
      const refMarca = fechaAMs(o.activadoEn) || fechaAMs(o.creadoEn);
      let aplicada = true; // sin poder leer el perfil no se arriesga
      try {
        const perfil = (await db.collection('user').doc(String(uidFiltro)).get()).data() || {};
        // Sin fecha de referencia no hay con qué comparar: se respeta la marca.
        aplicada = refMarca <= 0 || activacionYaAplicada(perfil, refMarca);
      } catch (e) {
        console.warn(`[EPAYCO] No pude leer el perfil de ${uidFiltro}:`, e.message);
      }
      if (aplicada) {
        // ⚠️ Además de "ya está aplicada", se controla que el cobro SIGA
        // aprobado: si en el panel de ePayco se reversó o se anuló, acá queda
        // marcado (antes la orden decía PAGADO para siempre). Sólo se revisan
        // órdenes recientes y con un tope de consultas por llamada.
        const creadoMs = fechaAMs(o.creadoEn) || fechaAMs(o.activadoEn);
        const reciente = creadoMs > 0 && Date.now() - creadoMs < 45 * 24 * 3600 * 1000;
        if (refPayco && reciente && revisiones < 2) {
          revisiones++;
          const vig = await epaycoRevisarVigencia(factura, o, cfg, 300000);
          if (vig === 'reversado') {
            reversados.push({ factura, planId, refPayco });
            continue;
          }
        }
        yaActivos.push({ factura, planId, refPayco: refPayco || null });
        continue;
      }
      console.log(
        `[EPAYCO] ⚠️ Orden ${factura} figura ACTIVADA pero uid=${uidFiltro} no tiene rastro de ese cobro → se repara`
      );
    }
    const fecha = await activarMembresia(
      uidFiltro,
      planId,
      'ePayco',
      refPayco ? `pago_${refPayco}` : `epayco_${factura}`,
      'epayco_ordenes'
    );
    await db
      .collection('epayco_ordenes')
      .doc(factura)
      .set(
        {
          activado: true,
          activadoEn: admin.firestore.Timestamp.now(),
          activadoPor: 'verificar',
        },
        { merge: true }
      );
    if (fecha) {
      activados.push({ factura, planId, refPayco: refPayco || null });
    } else {
      // Ya estaba activada (la misma compra): no se extendió otra vez.
      yaActivos.push({ factura, planId, refPayco: refPayco || null });
    }
  }
  return { activados, yaActivos, reversados };
}

// ── POST /epayco/crear-orden — devuelve la URL del checkout hospedado ──
// Mismo contrato que /mp/crear-preferencia y /rapid/crear-orden:
// responde { initPoint } con la URL a la que el WebView debe navegar.
app.post('/epayco/crear-orden', verificarTokenUsuario, async (req, res) => {
  const { planId } = req.body || {};
  const { uid } = req.user;
  const plan = PLANES_MP[planId];
  if (!plan) return res.status(400).json({ error: 'Plan inválido' });
  try {
    const cfg = await refrescarConfigEpayco();
    if (!cfg.publicKey || !cfg.privateKey) {
      // Mensaje corto (se muestra en la app) + detalle en el log del VPS.
      console.warn(
        '[EPAYCO] Faltan llaves: cargá publicKey y privateKey en config_pagos/epayco ' +
          '(o en las variables de entorno / functions/credenciales.local.json).'
      );
      return res.status(503).json({
        error: 'ePayco todavía no está configurado (faltan las llaves public_key y private_key).',
      });
    }
    // Precio: en USD (lo que paga el cliente de otros países) o en COP.
    // ePayco acepta USD y lo convierte a COP internamente (y aplica su tope).
    const esUsd = String(cfg.moneda || 'COP').toUpperCase() === 'USD';
    const tasa = await obtenerTasaUsdCop();
    const monto = esUsd ? Number(plan.precio) : montoCop(plan, tasa.valor);
    // Tope de ePayco (en pruebas ≈ 200.000 COP ≈ USD 62). Si está configurado
    // `montoMax` (en la MISMA moneda), avisamos claro en vez del error técnico.
    if (cfg.montoMax > 0 && monto > cfg.montoMax) {
      console.warn(`[EPAYCO] Monto ${monto} ${cfg.moneda} supera el tope configurado (${cfg.montoMax})`);
      return res.status(400).json({
        error:
          `ePayco no acepta ${monto} ${cfg.moneda} en este plan (su máximo es ${cfg.montoMax} ${cfg.moneda}). ` +
          'Elegí otro plan o pagá con Mercado Pago.',
      });
    }
    const idInvoice = epaycoIdInvoice(uid);

    // Validamos las llaves contra la API (login). El checkout CLÁSICO (V1)
    // crea la transacción él mismo desde la página /epayco/checkout.
    await epaycoLogin();

    await db.collection('epayco_ordenes').doc(idInvoice).set(
      {
        uid,
        planId,
        plan: plan.titulo,
        monto,
        moneda: cfg.moneda,
        estado: 'CREADA',
        modo: cfg.modo,
        produccion: cfg.produccion,
        creadoEn: admin.firestore.Timestamp.now(),
      },
      { merge: true }
    );
    console.log(
      `[EPAYCO] Orden ${idInvoice} uid=${uid} plan=${planId} ` +
        `monto=${monto} ${cfg.moneda} (${cfg.modo}, tasa ${tasa.valor.toFixed(2)})`
    );
    res.json({
      // La app abre ESTA página nuestra: ella lanza el checkout de ePayco
      // con TODOS los datos del plan (monto incluido).
      initPoint: `${EPAYCO_VPS}/epayco/checkout?factura=${idInvoice}`,
      ordenId: idInvoice,
    });
  } catch (e) {
    console.error('[EPAYCO] Error crear orden:', e.message);
    // Se devuelve el motivo real: la app lo muestra en el aviso y así se
    // diagnostica en segundos (ej: "ePayco login 401", "ePayco sesión 400: …").
    res.status(500).json({ error: `No se pudo crear la orden de pago: ${e.message}` });
  }
});

// ── GET /epayco/checkout?factura=SG-…  (o ?sessionId=…) ──
// Página que abre el WebView (la URL que devuelve /epayco/crear-orden).
//
// ⚠️ CÓMO FUNCIONA EL CHECKOUT DE ePAYCO (verificado 20/09/2026):
//  · La página `secure.epayco.co/checkout.php?…` por URL ya NO sirve (da 404).
//  · Hay dos variantes y ePayco decide cuál con una API:
//        GET https://ms-checkout-create-transaction.epayco.co/commerce/v2/check?publicKey=<PUB>
//    → { "isV2": false }  ⇒ NUESTRA CUENTA ES **V1** (usa el checkout clásico por JS).
//  · Flujo correcto (V1):  ePayco.checkout.configure({ key, test }).open(datos)
//    donde `datos` lleva name, description, invoice, currency, amount, tax,
//    tax_base, country, lang, external, response, confirmation. El checkout
//    CREA la transacción y la muestra en un iframe de secure.epayco.co.
//    (Con el flujo V2 por `sessionId` el checkout quedaba en $0.00.)
//  · Los datos se leen de NUESTRA orden (`epayco_ordenes/<factura>`) y no del
//    query string, así nadie puede cambiar el monto desde la URL.
app.get('/epayco/checkout', async (req, res) => {
  try {
    const cfg = await refrescarConfigEpayco();
    const factura = String(req.query.factura || '').trim();
    let sessionId = String(req.query.sessionId || '').trim();
    let orden = null;
    if (factura) {
      const snap = await db.collection('epayco_ordenes').doc(factura).get();
      if (snap.exists) orden = snap.data() || null;
    }
    if (!sessionId && orden) sessionId = String(orden.sessionId || '');
    if (!factura && !sessionId) {
      return res.status(400).send('Falta la factura o el sessionId');
    }
    if (orden && String(orden.estado || '').toUpperCase() === 'PAGADO') {
      return res.redirect('starkgo://pago/exitoso');
    }

    // 📌 Deja constancia de que el cliente ABRIÓ el checkout.
    // Sin este dato, cuando un cobro no vuelve es imposible saber si el cliente
    // nunca llegó a ePayco (WebView en blanco / sin internet) o si llegó, pagó
    // y ePayco nunca redirigió ni mandó la confirmación. Con esto,
    // `/epayco/diag` → `resumenOrdenes` lo distingue en un segundo.
    if (factura) {
      db.collection('epayco_ordenes')
        .doc(factura)
        .set(
          {
            checkoutAbiertoEn: admin.firestore.Timestamp.now(),
            checkoutAbiertoVeces: admin.firestore.FieldValue.increment(1),
            checkoutAbiertoModo: cfg.modo,
          },
          { merge: true }
        )
        .catch((e) =>
          console.warn('[EPAYCO] No pude anotar la apertura del checkout:', e.message)
        );
    }

    const datos = {
      name: 'StarkGo',
      description: (orden && orden.plan) || 'Plan StarkGo',
      invoice: factura || sessionId,
      currency: (orden && orden.moneda) || cfg.moneda,
      amount: Number((orden && orden.monto) || 0),
      tax_base: 0,
      tax: 0,
      country: cfg.pais,
      lang: 'es',
      external: 'false',
      response: `${EPAYCO_VPS}/epayco/respuesta`,
      confirmation: `${EPAYCO_VPS}/epayco/confirmacion`,
      methodconfirmation: 'POST',
      // ⚠️ uid / planId / factura viajan como `extra1/2/3` y vuelven en la
      // respuesta del navegador y en la confirmación (x_extra1/x_extra2/
      // x_extra3). Sin esto, cuando ePayco devuelve SÓLO `ref_payco` no hay
      // forma de saber a quién acreditarle el pago (y el cobro se perdía).
      extra1: String((orden && orden.uid) || ''),
      extra2: String((orden && orden.planId) || ''),
      extra3: String(factura || ''),
    };

    // ⚠️ ¿POR QUÉ ESTA PÁGINA TIENE "RED DE SEGURIDAD"?
    //    Si ePayco rechaza el cobro (llaves de prueba en modo live, moneda no
    //    habilitada, cuenta sin producción, etc.) la SPA de ePayco se queda
    //    muda: NO redirige a `/epayco/respuesta` y NO manda `/epayco/confirmacion`.
    //    Resultado: el cliente queda atrapado en el WebView ("pagó y se quedó
    //    ahí") y la orden queda `CREADA` para siempre. Por eso ahora:
    //      · hay un enlace "Volver a la app" que se pinta ANTES de llamar a
    //        ePayco, así que está ahí si el checkout no abre, si el cliente lo
    //        cierra o si vuelve a esta página,
    //      · a los 20s sin checkout en pantalla se muestra un aviso claro,
    //      · si el cliente cierra el pago en ePayco (`onClosed`) se vuelve solo,
    //      · en modo pruebas se avisa en pantalla que el cobro NO es real.
    const pagina = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>StarkGo · Pago seguro</title>
<style>
  body{margin:0;font-family:-apple-system,Roboto,Arial,sans-serif;background:#0F172A;color:#fff;
       display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center}
  .caja{padding:24px;max-width:520px}
  .chico{font-size:13px;opacity:.65;margin-top:6px}
  .pruebas{background:#78350F;color:#FDE68A;border-radius:10px;padding:8px 12px;
           font-size:12px;margin:0 0 14px}
  .aviso{background:#7F1D1D;color:#FEE2E2;border-radius:12px;padding:10px 14px;
         font-size:13px;margin-top:14px;text-align:left;display:none}
  .pie{margin-top:18px;font-size:13px;line-height:1.9}
  a{color:#00C6AE}
</style>
</head>
<body>
<div class="caja">
  ${cfg.modo === 'live' ? '' : '<p class="pruebas">⚠️ MODO DE PRUEBAS: este cobro NO es real (no se cobra dinero).</p>'}
  <p id="msg">Abriendo el checkout de ePayco…</p>
  <p class="chico" id="detalle"></p>
  <div class="aviso" id="aviso"></div>
  <div class="pie" id="pie"></div>
</div>
<script src="https://checkout.epayco.co/checkout.js"></script>
<script>
(function () {
  var KEY = ${JSON.stringify(cfg.publicKey || '')};
  var TEST = ${cfg.modo === 'live' ? 'false' : 'true'};
  var DATOS = ${JSON.stringify(datos)};
  var FACTURA = ${JSON.stringify(factura || '')};
  var huboError = false;
  function msg(t) { document.getElementById('msg').textContent = t; }
  function detalle(t) { document.getElementById('detalle').textContent = t; }
  function aviso(t) {
    var a = document.getElementById('aviso');
    a.textContent = t;
    a.style.display = 'block';
  }
  // Salida SIEMPRE disponible: aunque ePayco no cargue, el cliente puede volver
  // y desde la pantalla de "pago pendiente" tocar "Verificar estado".
  document.getElementById('pie').innerHTML =
    '<a href="starkgo://pago/pendiente">Volver a la app</a><br>' +
    '<span class="chico">¿Ya pagaste? Volvé y tocá "Verificar estado".</span>';
  detalle(DATOS.description + ' · ' + DATOS.amount + ' ' + DATOS.currency +
          (FACTURA ? (' · ' + FACTURA) : ''));
  function error(d) {
    console.error('[StarkGo] checkout:', d);
    huboError = true;
    msg('No pudimos abrir el pago con ePayco.');
    aviso('Cerrá esta ventana y volvé a intentarlo desde la app. ' +
          'Si vuelve a pasar, escríbenos por WhatsApp con la factura ' + FACTURA + '.');
  }
  if (!window.ePayco || !ePayco.checkout || typeof ePayco.checkout.configure !== 'function') {
    return error('checkout.js no cargó');
  }
  try {
    // Si el cliente cierra el pago en ePayco, volvemos a la app (antes quedaba
    // mirando la pantalla de ePayco sin entender qué pasó).
    if (typeof ePayco.checkout.onClosed === 'function') {
      try {
        ePayco.checkout.onClosed(function () {
          // 2,5s de margen: si el pago salió bien, ePayco redirige a
          // /epayco/respuesta y ese redirect gana la carrera; si el cliente
          // cerró sin pagar, volvemos a la app igual.
          setTimeout(function () { window.location.href = 'starkgo://pago/pendiente'; }, 2500);
        });
      } catch (e) {}
    }
    // Flujo CLÁSICO (V1): la clave va en configure() y los datos en open().
    var handler = ePayco.checkout.configure({ key: KEY, test: TEST });
    if (!handler || typeof handler.open !== 'function') return error('sin handler');
    msg('Completá el pago en la ventana de ePayco');
    var p = handler.open(DATOS);
    if (p && typeof p.catch === 'function') p.catch(function (e) { error((e && e.message) || 'error'); });
  } catch (e) {
    error((e && e.message) || 'excepcion');
  }
  // Red de seguridad: si a los 20s el checkout de ePayco no pintó NADA en la
  // página (ni iframe ni overlay) y tampoco hubo error explícito, avisamos y
  // dejamos el enlace de salida a la vista. Antes esta pantalla se quedaba
  // muda para siempre.
  setTimeout(function () {
    if (huboError) return;
    var pintado = document.querySelector('iframe, .epayco-modal, #epayco_checkout') ||
                  document.body.getAttribute('data-epayco-abierto') === '1';
    if (!pintado) {
      aviso('El checkout de ePayco no terminó de cargar. Podés reintentar desde ' +
            'la app o tocar "Volver a la app" y después "Verificar estado".');
    }
    detalle('Pago: ' + DATOS.amount + ' ' + DATOS.currency + (FACTURA ? (' · ' + FACTURA) : '') +
            '. Si ya pagaste y la app no se actualizó, tocá "Volver a la app".');
  }, 20000);
})();
</script>
</body>
</html>`;
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(pagina);
  } catch (e) {
    console.error('[EPAYCO] checkout:', e.message);
    res.status(500).send('Error abriendo el checkout');
  }
});

// ── GET /epayco/respuesta — el navegador del cliente volvió de ePayco ──
// ePayco manda TODO por la URL (GET): factura, referencia, estado y firma.
// Activamos la membresía si la transacción fue aceptada y volvemos a la app
// con el deep link que ya entiende el WebView.
app.get('/epayco/respuesta', async (req, res) => {
  try {
    const d = req.query || {};
    const cfg = await refrescarConfigEpayco();
    const codigo = String(d.x_cod_response || '').trim();
    const ref = String(d.ref_payco || d.x_ref_payco || '').trim();
    console.log(
      `[EPAYCO] Volvió el cliente: factura=${d.x_id_invoice || '-'} cod=${codigo || '(sin cod)'} ` +
        `ref=${ref || '-'} session=${d.sessionId || '-'}`
    );

    // (1) Postback completo (trae x_cod_response): se activa al instante.
    if (codigo) {
      const firmaOk = epaycoFirmaOk(cfg, d);
      if (!firmaOk) {
        console.warn(
          '[EPAYCO] ⚠️ La firma de la respuesta no coincide con la esperada. ' +
            'Revisá que las llaves del VPS sean las de la MISMA cuenta de ePayco.'
        );
        if (cfg.firmaObligatoria) return res.redirect('starkgo://pago/fallido');
      }
      // 🔒 OJO: esta URL la puede abrir cualquiera (`?x_cod_response=1&
      //    x_id_invoice=<su factura>`) y regalarse una membresía. Si dice
      //    APROBADA y la firma no valida, se contrasta con la API de ePayco
      //    antes de activar. Si no hay cómo probarlo → queda PENDIENTE (el
      //    webhook firmado, o "Verificar estado", la activan cuando corresponda).
      if (epaycoAprobada(codigo) && !firmaOk) {
        let apiOk = false;
        if (ref) {
          try {
            const det = await epaycoConsultarEstado(ref);
            apiOk = !!(det && det.ok);
          } catch (e) {
            console.warn(`[EPAYCO] No pude verificar ${ref} con la API:`, e.message);
          }
        }
        if (!apiOk) {
          console.warn(
            '[EPAYCO] ⛔ /respuesta dice APROBADO pero sin firma válida ni ' +
              'confirmación de la API → NO se activa (queda pendiente).'
          );
          // Se guarda la referencia igual, para que "Verificar estado" pueda
          // reconsultar la pasarela más tarde.
          const facturaResp = String(d.x_extra3 || d.x_id_invoice || '').trim();
          if (facturaResp && ref) {
            await db
              .collection('epayco_ordenes')
              .doc(facturaResp)
              .set(
                { refPayco: ref, actualizadoEn: admin.firestore.Timestamp.now() },
                { merge: true }
              );
          }
          return res.redirect('starkgo://pago/pendiente');
        }
      }
      // Se guarda siempre (auditoría); se activa sólo si fue aceptada.
      await epaycoActivarTransaccion(d, cfg, 'respuesta');
      if (epaycoAprobada(codigo)) return res.redirect('starkgo://pago/exitoso');
      if (epaycoPendiente(codigo)) return res.redirect('starkgo://pago/pendiente');
      return res.redirect('starkgo://pago/fallido');
    }

    // (2) Vuelta del checkout: sólo trae ?ref_payco=<id> (sin `x_cod_response`).
    //     Antes esto quedaba en "pendiente" hasta que llegara el webhook.
    //     Ahora, si tenemos la referencia, le preguntamos a ePayco el estado
    //     REAL de la transacción y activamos si ya está aprobada → la app ve el
    //     éxito al volver, sin depender de la confirmación.
    const idInvHint = String(d.x_extra3 || d.x_id_invoice || '').trim();
    let orden = await epaycoBuscarOrdenPorRef(ref);
    let facturaOrden = idInvHint;
    if (idInvHint) {
      const od = await db.collection('epayco_ordenes').doc(idInvHint).get();
      if (od.exists) orden = orden || od.data() || null;
    }
    if (!facturaOrden && orden) facturaOrden = String(orden.idInvoice || '').trim();
    let estado = String((orden && orden.estado) || '').toUpperCase();
    if (orden) {
      console.log(`[EPAYCO] ref=${ref} factura=${facturaOrden || '-'} → orden en estado ${estado || '(sin estado)'}`);
    } else {
      console.log(`[EPAYCO] ref=${ref} factura=${facturaOrden || '-'} todavía sin confirmación registrada`);
    }

    // Estado REAL en ePayco (sólo si hace falta y sabemos la factura).
    let det = null;
    let codigoApi = '';
    if (facturaOrden && ref && estado !== 'PAGADO') {
      try {
        det = await epaycoConsultarEstado(ref);
        if (det) {
          codigoApi = det.ok ? det.codigo || '1' : det.codigo || '3';
          console.log(
            `[EPAYCO] ref=${ref} → ePayco dice: ${det.estado || '(sin estado)'} ` +
              `cod=${codigoApi || '(sin cod)'}`
          );
          if (!det.ok && det.estado) estado = det.estado.toUpperCase();
        } else {
          console.log(`[EPAYCO] ref=${ref} → no pude consultar el estado (sigo sin datos)`);
        }
      } catch (e) {
        console.warn(`[EPAYCO] No pude consultar ${ref}:`, e.message);
      }
    }

    // Se guarda SIEMPRE (así queda `refPayco` en la orden y, si el pago en
    // efectivo se acredita horas después, "Verificar estado" puede volver a
    // consultarlo) y se activa sólo si está aprobada.
    if (facturaOrden && ref) {
      const activo = await epaycoActivarTransaccion(
        {
          x_id_invoice: facturaOrden,
          x_extra3: facturaOrden,
          x_ref_payco: ref,
          x_extra1: String(d.x_extra1 || (orden && orden.uid) || ''),
          x_extra2: String(d.x_extra2 || (orden && orden.planId) || ''),
          x_cod_response: estado === 'PAGADO' ? '1' : codigoApi || '3',
          x_transaction_id: (det && det.transaccionId) || '',
          x_amount: (det && det.monto) || '',
          x_currency_code: (det && det.moneda) || '',
          x_franchise: (det && det.franquicia) || '',
          x_customer_email: (det && det.email) || '',
        },
        cfg,
        'respuesta'
      );
      if (activo) {
        estado = 'PAGADO';
      } else if (estado !== 'PAGADO' && codigoApi === '1') {
        // ePayco dice APROBADA pero no pudimos aplicarla: se avisa para soporte.
        console.warn(
          `[EPAYCO] ref=${ref} está aprobada pero no pude activarla ` +
            `(factura=${facturaOrden || 'sin factura'}). ` +
            `Revisá /epayco/reparar?factura=${facturaOrden}`
        );
        const od = await db.collection('epayco_ordenes').doc(facturaOrden).get();
        if (od.exists && od.data().activado === true) estado = 'PAGADO';
      }
    }

    const estadoNorm = /rechaz|fallid|declinad|cancel|revers/i.test(estado)
      ? 'RECHAZADO'
      : estado;
    if (estadoNorm === 'PAGADO') return res.redirect('starkgo://pago/exitoso');
    if (estadoNorm === 'RECHAZADO') return res.redirect('starkgo://pago/fallido');
    return res.redirect('starkgo://pago/pendiente');
  } catch (e) {
    console.error('[EPAYCO] Error respuesta:', e.message);
    return res.redirect('starkgo://pago/fallido');
  }
});

// ── POST /epayco/confirmacion — notificación de ePayco (respaldo) ──
// Llega por `application/x-www-form-urlencoded` y SIN sesión del cliente.
// Es la vía que activa la membresía cuando el cliente cierra el WebView
// antes de volver a la app.
app.post('/epayco/confirmacion', async (req, res) => {
  try {
    const d = { ...(req.body || {}), ...(req.query || {}) };
    const cfg = await refrescarConfigEpayco();
    const codigo = String(d.x_cod_response || '').trim();
    const ref = String(d.x_ref_payco || d.ref_payco || '').trim();
    const firmaOk = epaycoFirmaOk(cfg, d);
    console.log(
      `[EPAYCO] Confirmación factura=${d.x_id_invoice || d.x_extra3 || ''} ` +
        `cod=${codigo || '(falta)'} firma=${firmaOk ? 'OK' : 'NO COINCIDE'} ref=${ref || ''}`
    );
    if (!firmaOk && cfg.firmaObligatoria) {
      // ⚠️ ANTES se descartaba con 401 SIN consultar la API: si las llaves del
      // VPS no eran las de la cuenta que cobró (o ePayco rota `p_key`), TODOS
      // los cobros reales se perdían y la membresía nunca se activaba.
      // Ahora, si la notificación dice APROBADA, se contrasta con la API (que
      // sólo responde con nuestras llaves privadas): si ePayco confirma el
      // cobro, se activa igual. Si no se puede verificar, se mantiene el 401.
      if (!epaycoAprobada(codigo)) {
        console.warn('[EPAYCO] Confirmación descartada: firma inválida (firmaObligatoria=true)');
        return res.status(401).send('firma inválida');
      }
      console.warn(
        '[EPAYCO] ⚠️ Firma inválida pero el cobro dice APROBADO: verifico con la ' +
          'API antes de descartarlo (revisá que las llaves del VPS sean las de la MISMA cuenta de ePayco).'
      );
    }

    // 🔒 ESTE ENDPOINT NO PIDE SESIÓN: cualquiera puede hacerle un POST con
    //    `x_cod_response=1&x_id_invoice=SG-…` y regalarse una membresía. Antes
    //    se activaba igual (la firma sólo bloqueaba si `firmaObligatoria=true`,
    //    que por defecto es false). Ahora, si la notificación dice APROBADA, se
    //    exige UNA de estas dos pruebas:
    //      a) la firma MD5 (sólo la puede calcular quien tenga `p_key`), o
    //      b) que la API de ePayco confirme que ese `ref_payco` está aprobado.
    if (epaycoAprobada(codigo)) {
      let apiOk = false;
      if (!firmaOk && ref) {
        try {
          const det = await epaycoConsultarEstado(ref);
          apiOk = !!(det && det.ok);
          console.log(
            `[EPAYCO] Verificación con la API de ${ref}: ` +
              `${apiOk ? 'APROBADA' : 'NO aprobada, o la API no contestó'}`
          );
        } catch (e) {
          console.warn(`[EPAYCO] No pude verificar ${ref} con la API:`, e.message);
        }
      }
      if (!firmaOk && !apiOk) {
        console.warn(
          '[EPAYCO] ⛔ Confirmación de cobro RECHAZADA: sin firma válida y sin ' +
            'confirmación de la API (posible POST falsificado o llaves de otra cuenta).'
        );
        return res.status(401).send('cobro no verificado');
      }
    }
    const activado = await epaycoActivarTransaccion(d, cfg, 'confirmacion');
    // ePayco sólo espera un 200 para dar por recibida la notificación.
    res.status(200).send(activado ? 'activado' : 'recibido');
  } catch (e) {
    console.error('[EPAYCO] Error confirmación:', e.message);
    res.status(500).send('error');
  }
});

// ── GET /epayco/diag — comprueba la configuración en 1 segundo ──
// Abrí esta URL en el navegador: muestra si están las llaves, si la API de
// ePayco acepta el login y devuelve un CHECKOUT REAL de prueba para pagar.
app.get('/epayco/diag', async (req, res) => {
  try {
    const cfg = await refrescarConfigEpayco({ forzar: req.query.refrescar === '1' });
    const tasa = await obtenerTasaUsdCop();
    // Monto a probar (por defecto, el plan de 1 Mes):
    //   · ?planId=1a     → monto de ESE plan en la moneda configurada
    //   · ?monto=383100  → monto exacto en la moneda configurada (cfg.moneda)
    // Sirve para saber si TU cuenta acepta ese monto: con las llaves de
    // PRODUCCIÓN y `?planId=1a` sabés en un segundo si podés vender el plan de
    // 1 Año con ePayco, sin que el cliente tenga que intentarlo.
    const planPedido = PLANES_MP[String(req.query.planId || '').trim()] || null;
    const planIdDiag = planPedido ? String(req.query.planId).trim() : '1m';
    const planTituloDiag = planPedido
      ? planPedido.titulo
      : 'PRUEBA StarkGo (no activa membresía)';
    const esUsdDiag = String(cfg.moneda || 'COP').toUpperCase() === 'USD';
    // Tope de cordura para ?monto= (endpoint público): no dejamos que se pidan
    // montos absurdos sólo para probar el límite de la cuenta.
    const montoCrudo = Number(req.query.monto || 0);
    const topeSano = esUsdDiag ? 500 : 5000000;
    const montoPedido = Number.isFinite(montoCrudo)
      ? Math.min(Math.max(montoCrudo, 0), topeSano)
      : 0;
    const monto =
      montoPedido > 0
        ? montoPedido
        : esUsdDiag
          ? Number((planPedido || PLANES_MP['1m']).precio)
          : montoCop(planPedido || PLANES_MP['1m'], tasa.valor);

    // (1) ¿La API de ePayco acepta las llaves? (login)
    let apiOk = false;
    let apiError = '';
    try {
      await epaycoLogin({ forzar: true });
      apiOk = true;
    } catch (e) {
      apiError = e.message;
    }

    // (2) Sesión de pago REAL de prueba (se puede pagar desde el navegador)
    let sessionId = '';
    let errorSesion = '';
    if (apiOk) {
      try {
        sessionId = await epaycoCrearSesion({
          checkout_version: '2',
          name: 'StarkGo',
          description: `PRUEBA ${planTituloDiag} (no activa membresía)`,
          invoice: epaycoIdInvoice('DIAG'),
          currency: cfg.moneda,
          amount: monto,
          tax: 0,
          tax_base: 0,
          country: cfg.pais,
          lang: 'es',
          external: 'false',
          confirmation: `${EPAYCO_VPS}/epayco/confirmacion`,
          response: `${EPAYCO_VPS}/epayco/respuesta`,
        });
      } catch (e) {
        errorSesion = e.message;
      }
    }

    // (2.b) Si ePayco rechazó el monto, el error trae el rango EXACTO que
    //       acepta la cuenta:
    //       "[VALIDATION_ERROR] - property Amount must be between 5000 and 5000000"
    //       Lo exponemos para no tener que adivinar el tope (verificado
    //       21/09/2026 con las llaves de sandbox: 5.000–5.000.000 COP).
    let limiteEpayco = null;
    const rango = /between\s+(\d+)\s+and\s+(\d+)/i.exec(String(errorSesion || ''));
    if (rango) {
      limiteEpayco = {
        min: Number(rango[1]),
        max: Number(rango[2]),
        moneda: 'COP',
        fuente: 'ePayco (respuesta de la API)',
      };
    }

    // (3) ¿Se puede guardar la orden en Firestore? (misma escritura que hace
    //     /epayco/crear-orden: si esto falla, el pago da error 500)
    let ordenTest = '';
    let errorOrdenTest = '';
    if (sessionId) {
      ordenTest = epaycoIdInvoice('DIAG');
      try {
        await db.collection('epayco_ordenes').doc(ordenTest).set(
          {
            uid: 'DIAG',
            planId: planIdDiag,
            plan: `${planTituloDiag} · prueba de monto`,
            monto,
            moneda: cfg.moneda,
            sessionId,
            estado: 'PRUEBA',
            modo: cfg.modo,
            produccion: cfg.produccion,
            creadoEn: admin.firestore.Timestamp.now(),
          },
          { merge: true }
        );
      } catch (e) {
        errorOrdenTest = e.message;
      }
    }

    // (4) ¿Qué flujo de checkout espera ePayco para nuestra cuenta?
    const esV2 = await epaycoEsV2(cfg);

    // (5) AVISOS: las configuraciones que dejan los cobros "en el aire"
    //     (el cliente paga / intenta pagar y la membresía nunca se activa).
    const avisos = [];
    const publicKeyArchivo = String(EPAYCO_PUBLIC_KEY || '').trim();
    const pKeyArchivo = String(EPAYCO_P_KEY || '').trim();
    // Las llaves de PRUEBA que trae `credenciales.local.json` (cuenta sandbox
    // de ePayco). Si son las que están en uso, el checkout abre perfecto pero
    // ePayco NO cobra en producción.
    const LLAVES_DE_PRUEBA = {
      publicKey: 'e1c82497f0130487a0781d7f749414cb',
      custIdCliente: '1593290',
    };
    const esLlaveDePruebas =
      !!cfg.publicKey &&
      (cfg.publicKey === LLAVES_DE_PRUEBA.publicKey ||
        (!!publicKeyArchivo && cfg.publicKey === publicKeyArchivo));

    if (cfg.modo === 'live' && esLlaveDePruebas) {
      avisos.push(
        '🚨 modo=live con LLAVES DE PRUEBA: el cliente ve el checkout, ePayco ' +
          'rechaza el cobro y NUNCA vuelve a /epayco/respuesta ni manda ' +
          '/epayco/confirmacion → la orden queda CREADA para siempre. ' +
          'Pegá las llaves de PRODUCCIÓN en Firestore config_pagos/epayco ' +
          '(publicKey, privateKey, custIdCliente, pKey) y volvé a correr este diag.'
      );
    }
    if (cfg.modo !== 'live' && cfg.produccion === true) {
      avisos.push(
        'El botón de ePayco está VISIBLE (produccion=true) pero modo=' +
          cfg.modo +
          ': los cobros son SIMULADOS (no entra dinero). Poné modo=live cuando ' +
          'tengas las llaves de producción.'
      );
    }
    if (esLlaveDePruebas && String(cfg.custIdCliente || '') !== LLAVES_DE_PRUEBA.custIdCliente) {
      avisos.push(
        'La publicKey es la de pruebas pero el custIdCliente no: las llaves son ' +
          'de cuentas distintas → la firma del webhook nunca va a coincidir.'
      );
    }
    if (cfg.firmaObligatoria && pKeyArchivo && cfg.pKey === pKeyArchivo && esLlaveDePruebas === false) {
      avisos.push(
        'firmaObligatoria=true y `pKey` es la de pruebas de credenciales.local.json: ' +
          'si la cuenta que cobra es otra, ePayco rechaza la firma.'
      );
    }
    if (String(cfg.moneda || '').toUpperCase() !== 'COP' && String(cfg.pais || '').toUpperCase() === 'CO') {
      avisos.push(
        'moneda=' +
          cfg.moneda +
          ' con pais=CO: confirmá en el panel de ePayco que la cuenta tenga ' +
          'habilitado el cobro en ' +
          cfg.moneda +
          ' (si no, el checkout rechaza el pago sin avisar a la app).'
      );
    }
    if (!cfg.pKey || !cfg.custIdCliente) {
      avisos.push(
        'Falta pKey y/o custIdCliente: la firma del webhook NO se puede validar ' +
          '(se depende sólo de la API para acreditar cobros).'
      );
    }

    // (6) RESUMEN de las últimas órdenes: ¿los clientes llegan a abrir el
    //     checkout y no vuelven? Es el dato que delata el problema.
    //     · checkoutAbierto pero sin refPayco → llegó a ePayco y el pago no volvió.
    //     · ni siquiera checkoutAbierto      → el WebView no cargó la página.
    let resumenOrdenes = null;
    try {
      const snapO = await db.collection('epayco_ordenes').limit(60).get();
      let abiertos = 0;
      let creadas = 0;
      let pagadas = 0;
      let conRefPayco = 0;
      let volvieronPorNavegador = 0;
      let sinAbrir = 0;
      snapO.forEach((doc) => {
        const o = doc.data() || {};
        const est = String(o.estado || '').toUpperCase();
        if (o.checkoutAbiertoEn) abiertos++;
        if (est === 'PAGADO') pagadas++;
        if (o.refPayco) conRefPayco++;
        if (String(o.origen || '') === 'respuesta') volvieronPorNavegador++;
        if (est === 'CREADA' || est === 'PRUEBA') {
          creadas++;
          if (!o.checkoutAbiertoEn) sinAbrir++;
        }
      });
      resumenOrdenes = {
        muestra: snapO.size,
        checkoutAbierto: abiertos,
        nuncaAbrieronCheckout: sinAbrir,
        sinConfirmar: creadas,
        pagadas,
        conRefPayco,
        volvieronPorNavegador,
      };
      if (abiertos > 0 && conRefPayco === 0) {
        avisos.push(
          'Diagnóstico: ' +
            abiertos +
            ' órdenes abrieron el checkout de ePayco y NINGUNA tiene `refPayco` → ' +
            'los cobros no se están completando del lado de ePayco (llaves/modo/moneda). ' +
            'Revisá el panel de ePayco → Transacciones: si ahí tampoco aparecen, ' +
            'ePayco ni siquiera intentó el cobro (cuenta/llaves).'
        );
      }
    } catch (e) {
      resumenOrdenes = { error: e.message };
    }

    res.json({
      ok: apiOk && !!ordenTest,
      produccion: cfg.produccion,
      produccionCrudo: cfg.produccionCrudo,
      modo: cfg.modo,
      apiOk,
      apiError: apiError || null,
      esV2,
      flujoCheckout: esV2 === true ? 'V2 (sessionId)' : 'V1 (clásico por JS)',
      sessionId: sessionId || null,
      errorSesion: errorSesion || null,
      // Qué monto se probó y si la cuenta lo aceptó. Probar otro plan/monto:
      //   /epayco/diag?planId=1a&refrescar=1      (monto del plan 1 Año)
      //   /epayco/diag?monto=383100&refrescar=1   (monto exacto, en cfg.moneda)
      planProbado: planIdDiag,
      montoProbado: monto,
      monedaProbada: cfg.moneda,
      montoAceptado: !!sessionId,
      urlProbarPlan1a: `${EPAYCO_VPS}/epayco/diag?planId=1a&refrescar=1`,
      // Rango permitido que informa ePayco cuando el monto no entra (null si
      // el monto pasó: en ese caso tu cuenta acepta ese monto).
      limiteEpayco,
      ordenTest: ordenTest || null,
      errorOrdenTest: errorOrdenTest || null,
      custIdCliente: cfg.custIdCliente || '(falta)',
      pKey: cfg.pKey ? maskClave(cfg.pKey) : '(falta)',
      publicKey: cfg.publicKey || '(falta)',
      privateKey: cfg.privateKey ? maskClave(cfg.privateKey) : '(falta)',
      moneda: cfg.moneda,
      paises: cfg.paises,
      excluirPaises: cfg.excluirPaises,
      forzar: cfg.forzar,
      montoMax: cfg.montoMax,
      // Tope que ve la app: en COP (si `moneda` es USD, va convertido).
      montoMaxAppCop: await epaycoMontoMaxCop(cfg, tasa.valor),
      firmaObligatoria: cfg.firmaObligatoria,
      tasaUsdCop: tasa.valor,
      // ¿Sospechas de un cobro que no se activó? Empezá por acá:
      //   avisos        → configuración que rompe el cobro (vacío = todo bien)
      //   resumenOrdenes→ cuántos clientes abrieron el checkout y cuántos pagos
      //                   volvieron (checkoutAbierto > 0 y conRefPayco = 0 →
      //                   ePayco no está completando los cobros)
      avisos,
      resumenOrdenes,
      // Pegá esto en el navegador del celular para ver el checkout de ePayco:
      urlCheckoutPrueba: ordenTest ? `${EPAYCO_VPS}/epayco/checkout?factura=${ordenTest}` : null,
    });
  } catch (e) {
    console.error('[EPAYCO] diag:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── GET /epayco/test-orden?planId=1m — prueba el PAGO completo ──
// Hace exactamente lo mismo que /epayco/crear-orden (sesión en ePayco +
// guardar la orden en Firestore) pero con un uid ficticio, así se puede
// diagnosticar sin usar el celular. Sólo funciona en modo `test`.
app.get('/epayco/test-orden', async (req, res) => {
  try {
    const cfg = await refrescarConfigEpayco({ forzar: req.query.refrescar === '1' });
    if (cfg.modo === 'live') {
      return res.status(403).json({
        ok: false,
        error: 'Este endpoint sólo funciona en modo test (modo=live).',
      });
    }
    const planId = String(req.query.planId || '1m');
    const plan = PLANES_MP[planId];
    if (!plan) {
      return res.status(400).json({
        ok: false,
        error: 'Plan inválido (usá 1m, 3m, 6m, 1a, v1m, v3m, v6m o v1a)',
      });
    }
    const uid = 'DIAGTEST';
    const tasa = await obtenerTasaUsdCop();
    const esUsd = String(cfg.moneda || 'COP').toUpperCase() === 'USD';
    const monto = esUsd ? Number(plan.precio) : montoCop(plan, tasa.valor);
    // Mismo control que /epayco/crear-orden (tope configurado, en cfg.moneda).
    if (cfg.montoMax > 0 && monto > cfg.montoMax) {
      return res.status(400).json({
        ok: false,
        paso: 'tope',
        planId,
        monto,
        montoMax: cfg.montoMax,
        moneda: cfg.moneda,
        error: `El plan supera el tope de ePayco (${cfg.montoMax} ${cfg.moneda}): ${monto} ${cfg.moneda}`,
      });
    }
    const idInvoice = epaycoIdInvoice(uid);

    try {
      // Sólo validamos las llaves (el checkout V1 crea la transacción él mismo).
      await epaycoLogin();
    } catch (e) {
      console.error('[EPAYCO] test-orden (login):', e.message);
      return res.status(500).json({ ok: false, paso: 'login', planId, monto, error: e.message });
    }

    try {
      await db.collection('epayco_ordenes').doc(idInvoice).set(
        {
          uid,
          planId,
          plan: plan.titulo,
          monto,
          moneda: cfg.moneda,
          estado: 'CREADA',
          modo: cfg.modo,
          produccion: cfg.produccion,
          creadoEn: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );
    } catch (e) {
      console.error('[EPAYCO] test-orden (firestore):', e.message);
      return res.status(500).json({ ok: false, paso: 'firestore', planId, monto, error: e.message });
    }

    res.json({
      ok: true,
      planId,
      monto,
      ordenId: idInvoice,
      urlCheckout: `${EPAYCO_VPS}/epayco/checkout?factura=${idInvoice}`,
    });
  } catch (e) {
    console.error('[EPAYCO] test-orden:', e.message);
    res.status(500).json({ ok: false, paso: 'general', error: e.message });
  }
});

// ── GET /epayco/estado?factura=SG-... — qué pasó con una orden ──
// Útil para soporte: devuelve lo que guardó el VPS de esa factura.
app.get('/epayco/estado', async (req, res) => {
  try {
    const factura = String(req.query.factura || '').trim();
    if (!factura) return res.status(400).json({ error: 'Falta ?factura=' });
    const doc = await db.collection('epayco_ordenes').doc(factura).get();
    if (!doc.exists) return res.status(404).json({ ok: false, error: 'No existe esa factura' });
    res.json({ ok: true, factura, orden: doc.data() });
  } catch (e) {
    console.error('[EPAYCO] estado:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── POST /epayco/verificar — el botón "Verificar estado" (ePayco) ──
// La app lo llama con el token de Firebase. Busca las órdenes de ePayco del
// usuario que ya estén PAGADAS y activa lo que falte (idempotente).
// Devuelve el mismo contrato que `/rapid/verificar`: { pagado, activados, planes }.
app.post('/epayco/verificar', verificarTokenUsuario, async (req, res) => {
  const { uid } = req.user;
  const planId = (req.body && req.body.planId) || '';
  try {
    let r = await epaycoVerificarPagos(uid, planId);
    // Nada de ESE plan → buscamos cualquier pago acreditado del usuario.
    if (!r.activados.length && !r.yaActivos.length && planId) {
      r = await epaycoVerificarPagos(uid, '');
    }
    const planes = [...r.activados, ...r.yaActivos].map((a) => a.planId);
    const pagado = planes.length > 0;
    console.log(
      `[EPAYCO] Verificar uid=${uid} plan=${planId || 'cualquiera'} → ` +
        `activados=${r.activados.length} yaActivos=${r.yaActivos.length} ` +
        `reversados=${(r.reversados || []).length} pagado=${pagado}`
    );
    res.json({
      ok: true,
      pagado,
      activados: r.activados.length,
      yaActivos: r.yaActivos.length,
      // Cobros que figuraban PAGADOS y ePayco ya reporta reversados/anulados.
      // NO se cuentan como pagados (ver `epaycoRevisarVigencia`).
      reversados: r.reversados || [],
      planes,
      ordenes: [...r.activados, ...r.yaActivos],
    });
  } catch (e) {
    console.error('[EPAYCO] Error verificar:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── GET /epayco/reconciliar — soporte: conciliar TODO contra ePayco ──
// (sólo con la apikey admin)
//   /epayco/reconciliar?apikey=…                  → últimas 40 órdenes
//   /epayco/reconciliar?apikey=…&uid=UID          → las de ese cliente
//   /epayco/reconciliar?apikey=…&dias=90          → ventana de tiempo
//
// Qué hace con CADA orden que tenga `refPayco` guardado:
//   · PENDIENTE / CREADA / RECHAZADA → si ePayco ya la acredita, ACTIVA.
//   · PAGADO                         → si ePayco la reversó/anuló, marca
//                                      REVERSADO (y con `revertirAuto` corta la
//                                      membresía).
// Es la herramienta para "actualicé/removí un pago en el panel de ePayco y la
// app no cambió de estado".
app.get('/epayco/reconciliar', async (req, res) => {
  if (req.query.apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  const uidFiltro = String(req.query.uid || '').trim();
  const dias = Math.max(1, Math.min(365, Number(req.query.dias) || 60));
  const limite = Math.max(1, Math.min(100, Number(req.query.limite) || 40));
  try {
    const cfg = await refrescarConfigEpayco();
    let q = db.collection('epayco_ordenes');
    if (uidFiltro) q = q.where('uid', '==', uidFiltro);
    const snap = await q.limit(limite).get();

    const desdeMs = Date.now() - dias * 24 * 3600 * 1000;
    const resultado = [];
    for (const d of snap.docs) {
      const o = d.data() || {};
      const factura = d.id;
      if (factura.startsWith('pago_')) continue; // espejo de idempotencia
      const refPayco = String(o.refPayco || '').trim();
      if (!refPayco) {
        resultado.push({ factura, uid: o.uid || null, accion: 'sin-refpayco' });
        continue;
      }
      const creadoMs = fechaAMs(o.creadoEn) || fechaAMs(o.actualizadoEn);
      if (creadoMs > 0 && creadoMs < desdeMs) continue;

      const estadoAntes = String(o.estado || '').toUpperCase();
      const det = await epaycoConsultarEstado(refPayco);
      if (!det) {
        resultado.push({ factura, uid: o.uid || null, antes: estadoAntes, accion: 'api-sin-respuesta' });
        continue;
      }

      if (det.ok && estadoAntes !== 'PAGADO') {
        const fecha = await epaycoActivarTransaccion(
          {
            x_id_invoice: factura,
            x_extra3: factura,
            x_ref_payco: refPayco,
            x_cod_response: det.codigo || '1',
            x_transaction_id: det.transaccionId || '',
            x_amount: det.monto || '',
            x_currency_code: det.moneda || '',
          },
          cfg,
          'reconciliar'
        );
        if (fecha) {
          await db
            .collection('epayco_ordenes')
            .doc(factura)
            .set(
              {
                activado: true,
                activadoEn: admin.firestore.Timestamp.now(),
                activadoPor: 'reconciliar',
              },
              { merge: true }
            );
        }
        resultado.push({ factura, uid: o.uid || null, antes: estadoAntes, accion: 'activado' });
        continue;
      }

      if (!det.ok && estadoAntes === 'PAGADO') {
        const vig = await epaycoRevisarVigencia(factura, o, cfg, 0);
        resultado.push({
          factura,
          uid: o.uid || null,
          antes: estadoAntes,
          despues: vig === 'reversado' ? 'REVERSADO' : estadoAntes,
          accion: vig === 'reversado' ? 'reversado' : 'revisar-manual',
          estadoEpayco: det.estado || det.codigo || null,
        });
        continue;
      }

      resultado.push({
        factura,
        uid: o.uid || null,
        antes: estadoAntes,
        accion: 'sin-cambios',
        estadoEpayco: det.estado || det.codigo || null,
      });
    }

    const cuenta = (accion) => resultado.filter((r) => r.accion === accion).length;
    console.log(
      `[EPAYCO] Reconciliar uid=${uidFiltro || '*'} dias=${dias} → ` +
        `activados=${cuenta('activado')} reversados=${cuenta('reversado')} ` +
        `sinRespuesta=${cuenta('api-sin-respuesta')}`
    );
    res.json({
      ok: true,
      uid: uidFiltro || null,
      dias,
      ordenes: resultado.length,
      activados: cuenta('activado'),
      reversados: cuenta('reversado'),
      sinRespuesta: cuenta('api-sin-respuesta'),
      detalle: resultado,
    });
  } catch (e) {
    console.error('[EPAYCO] reconciliar:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── /epayco/config — soporte: VER y CAMBIAR la config sin abrir Firestore ──
// (sólo con la apikey admin, igual que /epayco/reparar)
//   GET  /epayco/config?apikey=…                 → config efectiva (llaves enmascaradas)
//   POST /epayco/config?apikey=…&modo=test&moneda=COP&produccion=true
//        (los campos también se aceptan por body JSON o form-urlencoded)
//
// Para qué sirve: `modo` decide si ePayco cobra de verdad (`live`) o simula
// (`test`), y `produccion` si el botón se VE en la app. En la consola de
// Firebase es fácil dejar `produccion` como texto ("true") o cambiar la
// `moneda` sin querer; acá se valida, se escribe y se responde la config que
// quedó + los avisos de configuraciones que dejan cobros "en el aire".
// El VPS re-lee `config_pagos/epayco` cada 15 s → NO hay que reiniciar nada.
const CAMPOS_CONFIG_EPAYCO = [
  'modo',
  'moneda',
  'pais',
  'produccion',
  'custIdCliente',
  'publicKey',
  'privateKey',
  'pKey',
  'firmaObligatoria',
  'revertirAuto',
  'conciliarAuto',
];

// Las llaves de PRUEBA que trae `credenciales.local.json` (cuenta sandbox).
const EPAYCO_LLAVE_PUBLICA_DE_PRUEBA = 'e1c82497f0130487a0781d7f749414cb';

function resumenConfigEpayco(cfg) {
  return {
    doc: 'config_pagos/epayco',
    modo: cfg.modo,
    produccion: cfg.produccion,
    moneda: cfg.moneda,
    pais: cfg.pais,
    custIdCliente: cfg.custIdCliente,
    publicKey: maskClave(cfg.publicKey),
    privateKey: maskClave(cfg.privateKey),
    pKey: maskClave(cfg.pKey),
    firmaObligatoria: cfg.firmaObligatoria,
    revertirAuto: cfg.revertirAuto,
    conciliarAuto: cfg.conciliarAuto,
    // Es lo que termina en `TEST` dentro de /epayco/checkout.
    checkoutUsaTest: cfg.modo !== 'live',
    llavesDePrueba: String(cfg.publicKey || '') === EPAYCO_LLAVE_PUBLICA_DE_PRUEBA,
  };
}

// Avisos de configuraciones que hacen que el cliente "pague" y la membresía
// nunca se active (mismo criterio que /epayco/diag).
function avisosConfigEpayco(cfg) {
  const avisos = [];
  const esPrueba = String(cfg.publicKey || '') === EPAYCO_LLAVE_PUBLICA_DE_PRUEBA;
  if (cfg.modo === 'live' && esPrueba) {
    avisos.push(
      'modo=live con LLAVES DE PRUEBA: ePayco rechaza el cobro y no manda ' +
        '/epayco/confirmacion → las órdenes quedan CREADA para siempre. ' +
        'O poné modo=test, o cargá las llaves de PRODUCCIÓN (publicKey, privateKey, ' +
        'custIdCliente, pKey).'
    );
  }
  if (cfg.modo !== 'live' && cfg.produccion === true) {
    avisos.push(
      `El botón está VISIBLE (produccion=true) pero modo=${cfg.modo}: los cobros son ` +
        'SIMULADOS (no entra dinero).'
    );
  }
  if (String(cfg.moneda || '').toUpperCase() !== 'COP' && String(cfg.pais || '').toUpperCase() === 'CO') {
    avisos.push(
      `moneda=${cfg.moneda} con pais=CO: confirmá que la cuenta tenga habilitado el ` +
        `cobro en ${cfg.moneda} (si no, ePayco rechaza sin avisar a la app).`
    );
  }
  if (!cfg.pKey || !cfg.custIdCliente) {
    avisos.push('Falta pKey y/o custIdCliente: la firma del webhook no se puede validar.');
  }
  return avisos;
}

app.get('/epayco/config', async (req, res) => {
  if (req.query.apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  try {
    const cfg = await refrescarConfigEpayco({ forzar: true });
    res.json({ ok: true, ...resumenConfigEpayco(cfg), avisos: avisosConfigEpayco(cfg) });
  } catch (e) {
    console.error('[EPAYCO] config GET:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/epayco/config', async (req, res) => {
  if (req.query.apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  // Los campos se pueden mandar por query (?modo=test) o por body (JSON/form).
  const fuente = { ...(req.query || {}), ...(req.body || {}) };
  const trae = (k) => fuente[k] !== undefined && fuente[k] !== null && String(fuente[k]).trim() !== '';
  const aBooleano = (v) => {
    const s = String(v).trim().toLowerCase();
    if (['true', '1', 'si', 'sí', 'yes', 'on', 'activo'].includes(s)) return true;
    if (['false', '0', 'no', 'off', 'inactivo'].includes(s)) return false;
    return null; // valor no reconocido
  };
  const cambios = {};
  const errores = [];
  try {
    // `modo`: test = sandbox (no entra dinero) · live = cobra de verdad.
    if (trae('modo')) {
      const m = String(fuente.modo).trim().toLowerCase();
      if (['test', 'sandbox', 'pruebas', 'prueba'].includes(m)) cambios.modo = 'test';
      else if (m === 'live') cambios.modo = 'live';
      else errores.push(`modo="${fuente.modo}" no es válido (usá test o live)`);
    }
    // `moneda` / `pais`: ePayco trabaja con ISO-4217 / ISO-3166 de 3 y 2 letras.
    if (trae('moneda')) {
      const mon = String(fuente.moneda).trim().toUpperCase();
      if (/^[A-Z]{3}$/.test(mon)) cambios.moneda = mon;
      else errores.push(`moneda="${fuente.moneda}" no es válida (3 letras: COP, USD…)`);
    }
    if (trae('pais')) {
      const p = String(fuente.pais).trim().toUpperCase();
      if (/^[A-Z]{2}$/.test(p)) cambios.pais = p;
      else errores.push(`pais="${fuente.pais}" no es válido (2 letras: CO, US…)`);
    }
    // Interruptores booleanos.
    for (const k of ['produccion', 'firmaObligatoria', 'revertirAuto', 'conciliarAuto']) {
      if (!trae(k)) continue;
      const b = aBooleano(fuente[k]);
      if (b === null) errores.push(`${k}="${fuente[k]}" no es un booleano (true|false)`);
      else cambios[k] = b;
    }
    // Llaves. Se validan sólo si las mandan (no se tocan las que ya están).
    if (trae('custIdCliente')) {
      const c = String(fuente.custIdCliente).trim();
      if (c.length >= 3) cambios.custIdCliente = c;
      else errores.push(`custIdCliente="${c}" parece incompleto`);
    }
    for (const k of ['publicKey', 'privateKey', 'pKey']) {
      if (!trae(k)) continue;
      const v = String(fuente[k]).trim();
      if (v.length >= 8) cambios[k] = v;
      else errores.push(`${k} parece incompleta (${v.length} caracteres)`);
    }

    const campos = Object.keys(cambios);
    if (!campos.length && !errores.length) {
      return res.status(400).json({
        ok: false,
        error: 'No mandaste ningún campo para cambiar.',
        camposAceptados: CAMPOS_CONFIG_EPAYCO,
        ejemplo: '/epayco/config?apikey=…&modo=test&moneda=COP&produccion=true',
      });
    }
    if (errores.length) {
      return res.status(400).json({ ok: false, error: 'Revisá los valores', errores });
    }

    cambios.actualizado = admin.firestore.Timestamp.now();
    await db.collection('config_pagos').doc('epayco').set(cambios, { merge: true });
    // Releer YA (sin esperar los 15 s) para devolver la config que quedó activa.
    const cfg = await refrescarConfigEpayco({ forzar: true });
    console.log(
      `[EPAYCO] Config actualizada por soporte: ${campos.join(', ')} ` +
        `→ modo=${cfg.modo} moneda=${cfg.moneda} produccion=${cfg.produccion}`
    );
    res.json({
      ok: true,
      cambios: campos,
      ...resumenConfigEpayco(cfg),
      avisos: avisosConfigEpayco(cfg),
    });
  } catch (e) {
    console.error('[EPAYCO] config POST:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ════════════════════════════════════════════════════════════════════
//  REPARAR UN COBRO DE ePAYCO (soporte) — núcleo compartido
//
//  Lo usan dos endpoints:
//    · GET  /epayco/reparar?factura=…[&ref=…]   → UNA factura (o `?uid=`)
//    · POST /epayco/reparar                     → LOTE (pegar muchas juntas)
//
//  Devuelve SIEMPRE un objeto `{ http, … }` en vez de lanzar: así un lote de
//  70 facturas no se corta porque una de ellas no exista.
//
//  ⚠️ Caso real (09/11/2026): 69 órdenes (13/10 → 09/11) quedaron en CREADA
//  con `refPayco: null`. Como "Verificar estado", /epayco/reconciliar y el
//  cron sólo le consultan la API a una orden CON `refPayco`, esas compras no
//  se podían acreditar NI a mano: el operador veía el cobro aprobado en el
//  panel de ePayco y no había forma de pasarlo a la app. Ahora `&ref=` lo
//  completa (verificado contra la API) y el POST lo hace en lote.
// ════════════════════════════════════════════════════════════════════
async function repararFacturaEpayco(
  facturaPedida,
  { refManual = '', pisarRef = false, dry = false } = {}
) {
  const factura = String(facturaPedida || '').trim();
  if (!factura) return { http: 400, ok: false, error: 'Falta la factura' };
  const doc = await db.collection('epayco_ordenes').doc(factura).get();
  if (!doc.exists) {
    return { http: 404, ok: false, factura, error: 'No existe esa factura' };
  }
  const o = doc.data() || {};
  let estado = String(o.estado || '').toUpperCase();
  const refGuardada = String(o.refPayco || '').trim();

  // ── (1) `&ref=` : completar la referencia que nunca se guardó ──
  // Sólo dígitos (el `ref_payco` de ePayco es un entero). Se escribe en
  // `o.refPayco` para que TODO lo de abajo (consulta a la API, firma,
  // idempotencia `pago_<ref>`) funcione igual que en un cobro normal.
  if (refManual) {
    if (!/^\d{3,}$/.test(refManual)) {
      return {
        http: 400,
        ok: false,
        factura,
        error: `ref inválida: "${refManual}" (el ref_payco de ePayco son sólo números)`,
      };
    }
    if (refGuardada && refGuardada !== refManual && !pisarRef) {
      return {
        http: 409,
        ok: false,
        factura,
        refPayco: refGuardada,
        error:
          `La orden ya tiene refPayco=${refGuardada} y no coincide con ${refManual}. ` +
          'No se pisa sola para no activar dos veces la misma compra; si estás ' +
          'SEGURO de que la guardada está mal, agregá &pisarRef=1.',
      };
    }
    if (refGuardada && refGuardada !== refManual) {
      console.warn(
        `[EPAYCO] Reparar: se PISA la ref de ${factura} ` +
          `(${refGuardada} → ${refManual}) por pedido explícito (pisarRef=1)`
      );
    }
    o.refPayco = refManual;
  }

  // ── (2) El árbitro es ePayco, no el estado local ──
  // El estado local puede estar VIEJO (webhook perdido) o marcado REVERSADO
  // por error. Se consulta la API y, si ePayco lo da por aprobado, se sigue.
  // En modo `dry` se consulta igual: la idea es veredicto + no escribir nada.
  const refLocal = String(o.refPayco || '').trim();
  let det = null;
  if (refLocal && (estado !== 'PAGADO' || dry)) {
    try {
      det = await epaycoConsultarEstado(refLocal);
    } catch (e) {
      console.warn(`[EPAYCO] Reparar: no pude consultar ${refLocal}:`, e.message);
    }
  }

  // La API devuelve también la factura que ePayco tiene guardada: si no es la
  // misma, esa ref es de OTRA compra (error típico al copiar del panel) y
  // activarla sería acreditar un pago que no es de esta orden.
  const facturaEpayco = det && det.idInvoice ? String(det.idInvoice).trim() : '';
  if (facturaEpayco && facturaEpayco.toUpperCase() !== factura.toUpperCase() && !pisarRef) {
    return {
      http: 409,
      ok: false,
      factura,
      refPayco: refLocal,
      facturaEpayco,
      error:
        `La ref ${refLocal} es de la factura ${facturaEpayco}, no de ${factura}. ` +
        'No se activa (sería acreditar la compra de otro); si estás SEGURO, agregá &pisarRef=1.',
    };
  }

  if (estado !== 'PAGADO' && !(det && det.ok)) {
    return {
      http: 200,
      ok: true,
      activado: false,
      factura,
      estado: estado || '(todavía sin estado)',
      refPayco: refLocal || null,
      estadoEpayco: det ? det.estado || det.codigo || null : null,
      errorEpayco: det ? det.errorApi || null : null,
      prueba: det && det.testRequest ? det.testRequest : null,
      pista:
        'ePayco no confirmó este cobro como PAGADO. Mirá el pago en el panel ' +
        'de ePayco y, si está aprobado, revisá que la URL de confirmación ' +
        'apunte a /epayco/confirmacion. Si la orden no tiene refPayco, pasá la ' +
        'referencia del panel con &ref=REF_PAYCO (se verifica contra la API).',
    };
  }

  // (3) Si lo aprobó la API (no estaba PAGADO), la orden queda en PAGADO.
  if (estado !== 'PAGADO' && !dry) {
    console.log(
      `[EPAYCO] Reparar: ${factura} figuraba ${estado || '(sin estado)'} pero ` +
        'ePayco lo da por APROBADO → se activa'
    );
    await db
      .collection('epayco_ordenes')
      .doc(factura)
      .set(
        {
          estado: 'PAGADO',
          codResponse: (det && det.codigo) || null,
          // Si la ref la trajo el operador (`&ref=`), queda guardada: a
          // partir de acá "Verificar estado" y la conciliación ya pueden
          // consultarle el estado a ePayco por su cuenta.
          ...(refLocal ? { refPayco: refLocal } : {}),
          actualizadoEn: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );
    estado = 'PAGADO';
  }

  const planId = String(o.planId || '');
  const uidOrden = String(o.uid || '');
  const refPayco = String(o.refPayco || '');
  if (!PLANES_MP[planId] || !uidOrden) {
    return {
      http: 400,
      ok: false,
      factura,
      error: `La orden no tiene datos usables (planId=${planId || '-'}, uid=${uidOrden || '-'})`,
    };
  }
  // La clave de idempotencia (`pago_<ref>`) es lo que impide que la MISMA
  // compra sume dos veces los meses, aunque se repare varias veces.
  const claveIdempotencia = refPayco ? `pago_${refPayco}` : `epayco_${factura}`;

  // (4) SIMULACIÓN: se verificó contra ePayco pero NO se escribe nada. Sirve
  // para pegar 70 facturas y ver primero cuáles se van a activar.
  if (dry) {
    return {
      http: 200,
      ok: true,
      dry: true,
      activado: false,
      // Si la orden ya estaba PAGADO y con `activado: true`, la clave
      // `pago_<ref>` ya existe: repararla no sumaría meses (sería "ya estaba").
      activaria: !(estado === 'PAGADO' && o.activado === true),
      yaEstaba: estado === 'PAGADO' && o.activado === true,
      quedariaEn: 'PAGADO',
      factura,
      uid: uidOrden,
      planId,
      refPayco: refPayco || null,
      estado,
      estadoEpayco: det ? det.estado || det.codigo || null : null,
      montoEpayco: det && det.monto ? `${det.monto} ${det.moneda || ''}`.trim() : null,
      prueba: det && det.testRequest ? det.testRequest : null,
      claveIdempotencia,
    };
  }

  // Esta es una reparación MANUAL de soporte (va con la apikey admin), así
  // que se pasa `forzar`: si el cobro ya figura aplicado pero el cliente
  // reclama que no tiene acceso, se vuelve a activar a propósito.
  const fecha = await activarMembresia(
    uidOrden,
    planId,
    'ePayco',
    claveIdempotencia,
    'epayco_ordenes',
    { forzar: true }
  );
  await db
    .collection('epayco_ordenes')
    .doc(factura)
    .set(
      {
        activado: true,
        activadoEn: admin.firestore.Timestamp.now(),
        activadoPor: 'reparar',
        ...(refPayco ? { refPayco } : {}),
      },
      { merge: true }
    );
  console.log(
    `[EPAYCO] Reparar factura=${factura} uid=${uidOrden} plan=${planId} → ${
      fecha ? 'ACTIVADO' : 'ya estaba'
    }`
  );
  return {
    http: 200,
    ok: true,
    activado: !!fecha,
    yaEstaba: !fecha,
    factura,
    uid: uidOrden,
    planId,
    refPayco: refPayco || null,
    vence: fecha ? fecha.toISOString() : null,
  };
}

// ── GET /epayco/reparar — soporte: activar un pago que quedó pendiente ──
// (sólo con la apikey admin, igual que /consumo/manual)
//   /epayco/reparar?apikey=…&factura=SG-XXXXXX-YYYY   → activa ESA factura
//   /epayco/reparar?apikey=…&uid=UID_DEL_CLIENTE      → activa todas sus
//                                                        órdenes PAGADAS
//   /epayco/reparar?apikey=…&factura=…&ref=386621824  → la orden quedó SIN
//        `refPayco` (el webhook nunca llegó): se pasa la referencia que
//        muestra el panel de ePayco, se VERIFICA contra la API (esa es la
//        prueba real del cobro) y se guarda en la orden.
//   …&dry=1  → veredicto de ePayco SIN escribir nada (simulación).
app.get('/epayco/reparar', async (req, res) => {
  if (req.query.apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  const factura = String(req.query.factura || '').trim();
  const uid = String(req.query.uid || '').trim();
  const refManual = String(req.query.ref || req.query.refPayco || '').trim();
  // `&pisarRef=1` = el operador confirma que la ref guardada está mal y que
  // hay que reemplazarla. Sin esto, una ref distinta se rechaza (409).
  const pisarRef = aBool(req.query.pisarRef);
  // `&dry=1` (o `&simular=1`) = consultar a ePayco y NO escribir nada.
  const dry = aBool(req.query.dry) || aBool(req.query.simular);
  try {
    // (a) Una factura concreta.
    if (factura) {
      const { http, ...cuerpo } = await repararFacturaEpayco(factura, {
        refManual,
        pisarRef,
        dry,
      });
      return res.status(http || 200).json(cuerpo);
    }

    // (b) Todas las órdenes PAGADAS de un usuario.
    if (!uid) {
      return res.status(400).json({ ok: false, error: 'Falta ?factura= o ?uid=' });
    }
    const r = await epaycoVerificarPagos(uid, '');
    res.json({
      ok: true,
      uid,
      activados: r.activados.length,
      yaActivos: r.yaActivos.length,
      ordenes: [...r.activados, ...r.yaActivos],
    });
  } catch (e) {
    console.error('[EPAYCO] reparar:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Normaliza lo que llegue al POST /epayco/reparar a `[{ factura, ref }]`.
// Acepta lo que sea más cómodo de pegar desde el panel de ePayco:
//   · texto/CSV   → SG-o6yXXG-MUA8VJN2;386594168  (una línea por cobro)
//   · {"refs":[{"factura":"SG-…","ref":"386…"}]}
//   · {"facturas":{"SG-…":"386…"}}
//   · {"factura":"SG-…","ref":"386…"}   (una sola)
function paresDeLote(cuerpo) {
  if (typeof cuerpo === 'string') return paresFacturaRef(cuerpo);
  let crudos = [];
  if (Array.isArray(cuerpo)) {
    crudos = cuerpo;
  } else if (cuerpo && typeof cuerpo === 'object') {
    if (Array.isArray(cuerpo.refs)) {
      crudos = cuerpo.refs;
    } else if (cuerpo.facturas && typeof cuerpo.facturas === 'object') {
      crudos = Object.keys(cuerpo.facturas).map((factura) => ({
        factura,
        ref: cuerpo.facturas[factura],
      }));
    } else if (cuerpo.factura) {
      crudos = [cuerpo];
    }
  }
  const salida = [];
  for (const c of crudos) {
    const factura = String((c && (c.factura || c.invoice || c.id)) || '').trim();
    const ref = String((c && (c.ref || c.refPayco || c.ref_payco)) || '').trim();
    if (factura && ref) salida.push({ factura, ref });
  }
  return salida;
}

// ── POST /epayco/reparar — soporte: reparar en LOTE ──
// Con 69 compras trabadas, repararlas de a una no es viable (caso real del
// 09/11/2026): se pega el texto del panel y se reparan todas juntas.
//
//   curl -X POST 'http://…/epayco/reparar?apikey=…&dry=1' \
//        -H 'Content-Type: text/plain' --data-binary @cobros.csv
//   curl -X POST 'http://…/epayco/reparar?apikey=…' \
//        -H 'Content-Type: application/json' \
//        -d '{"refs":[{"factura":"SG-…","ref":"386594168"}]}'
//
// ⚠️ Cada reparación se verifica contra la API de ePayco; si la ref no existe
// o no está aprobada, esa factura simplemente no se activa (no rompe el lote).
app.post('/epayco/reparar', async (req, res) => {
  if (req.query.apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  const pisarRef = aBool(req.query.pisarRef);
  const dry = aBool(req.query.dry) || aBool(req.query.simular);
  // Cada factura cuesta 1 consulta a la API: 200 es un techo sano.
  const TOPE_LOTE = 200;
  try {
    const pares = paresDeLote(req.body);
    if (!pares.length) {
      return res.status(400).json({
        ok: false,
        error:
          'No encontré pares (factura, ref). Pegá el texto del panel de ePayco ' +
          '(una línea por cobro, con la factura SG-… y el ref_payco) o mandá ' +
          '{"refs":[{"factura":"SG-…","ref":"386594168"}]}.',
        recibido: typeof req.body === 'string' ? req.body.slice(0, 400) : req.body || null,
      });
    }
    const lote = pares.slice(0, TOPE_LOTE);
    const resultados = [];
    for (const p of lote) {
      try {
        const r = await repararFacturaEpayco(p.factura, {
          refManual: p.ref,
          pisarRef,
          dry,
        });
        resultados.push(r || {});
      } catch (e) {
        resultados.push({
          http: 500,
          ok: false,
          factura: p.factura,
          refPayco: p.ref,
          error: e.message,
        });
      }
    }
    const cuenta = (f) => resultados.filter(f).length;
    const activadas = cuenta((r) => r.activado === true);
    const activaria = cuenta((r) => r.activaria === true);
    const yaEstaban = cuenta((r) => r.yaEstaba === true);
    const errores = cuenta((r) => r.ok === false);
    const resumen = {
      ok: true,
      dry,
      total: resultados.length,
      recortado: pares.length > lote.length ? pares.length - lote.length : 0,
      activadas,
      activaria,
      yaEstaban,
      sinConfirmar: resultados.length - activadas - activaria - yaEstaban - errores,
      errores,
      resultados,
    };
    console.log(
      `[EPAYCO] Reparar LOTE: ${resumen.total} facturas · activadas=${activadas}` +
        ` · simuladas=${activaria} · yaEstaban=${yaEstaban}` +
        ` · errores=${errores}${dry ? ' (DRY: no se escribió nada)' : ''}`
    );
    res.json(resumen);
  } catch (e) {
    console.error('[EPAYCO] reparar lote:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── GET /epayco/ordenes — soporte: últimas órdenes de ePayco ──
// (sólo con la apikey admin)
//   /epayco/ordenes?apikey=…&limite=20          → las 20 más recientes
//   /epayco/ordenes?apikey=…&uid=UID_DEL_CLIENTE
// Sirve para ver por qué un pago quedó en "pendiente" (estado, ref, activado).
app.get('/epayco/ordenes', async (req, res) => {
  if (req.query.apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  const uid = String(req.query.uid || '').trim();
  const limite = Math.min(Math.max(Number(req.query.limite || 20) || 20, 1), 100);
  try {
    const base = db.collection('epayco_ordenes');
    // Con `uid` no hace falta índice compuesto; sin `uid` ordenamos por fecha
    // (índice automático de un solo campo).
    const q = uid ? base.where('uid', '==', uid) : base.orderBy('creadoEn', 'desc');
    const snap = await q.limit(limite).get();
    res.json({
      ok: true,
      total: snap.size,
      ordenes: snap.docs.map((d) => {
        const o = d.data() || {};
        let creado = null;
        try {
          creado = o.creadoEn && o.creadoEn.toDate ? o.creadoEn.toDate().toISOString() : null;
        } catch (_) {}
        return {
          factura: d.id,
          uid: o.uid || null,
          planId: o.planId || null,
          monto: o.monto === undefined ? null : o.monto,
          moneda: o.moneda || null,
          estado: o.estado || null,
          codResponse: o.codResponse || null,
          refPayco: o.refPayco || null,
          activado: o.activado === true,
          origen: o.origen || null,
          creadoEn: creado,
        };
      }),
    });
  } catch (e) {
    console.error('[EPAYCO] ordenes:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ════════════════════════════════════════════════════════════════
//  RAPID (antes Rapyd) - Renovar Membresía
//
//  Credenciales del panel de Rapid (Developers → API keys):
//     RAPID_ACCESS_KEY = rak_...      RAPID_SECRET_KEY = rsk_...
//     RAPID_MODE       = 'sandbox' (pruebas) | 'live' (cobros reales)
//
//  Flujo (idéntico al de Mercado Pago):
//     1. La app llama POST /rapid/crear-orden   → { initPoint }
//     2. La app abre el WebView con el checkout hospedado de Rapid
//     3. El cliente paga y Rapid redirige a GET /rapid/retorno
//     4. Rapid además notifica POST /rapid/webhook (respaldo)
//
//  ⚠️  En el panel de Rapid hay que dar de alta la URL del webhook:
//        http://5.161.88.42:3000/rapid/webhook      (Sandbox Y Live)
//      La firma del webhook se calcula sobre ESA URL exacta; si cambia,
//      definí RAPID_WEBHOOK_URL con el valor real.
//
//  Firma de cada request (según el SDK oficial de Rapid):
//     base64( HMAC_SHA256_HEX(secret,
//             method + path + salt + timestamp + access_key + secret + body) )
// ════════════════════════════════════════════════════════════════
// Credenciales de RESPALDO: variables de entorno o `credenciales.local.json`
// (archivo local, está en .gitignore y NO se sube a git).
// La fuente de verdad es `config_pagos/rapid` en Firestore (ver abajo): ahí
// podés cambiar accessKey/secretKey y pasar a producción sin tocar el VPS.
const RAPID_ACCESS_KEY = credencial('RAPID_ACCESS_KEY');
const RAPID_SECRET_KEY = credencial('RAPID_SECRET_KEY');
if (!RAPID_ACCESS_KEY || !RAPID_SECRET_KEY) {
  console.warn(
    '[RAPID] ⚠️ Faltan RAPID_ACCESS_KEY / RAPID_SECRET_KEY. ' +
      'Ponelas en variables de entorno del VPS o en functions/credenciales.local.json ' +
      '(o cargá config_pagos/rapid en Firestore).'
  );
}
const RAPID_MODE = (process.env.RAPID_MODE || 'sandbox').toLowerCase(); // 'sandbox' | 'live'
// 🔌 INTERRUPTOR DE RAPID (sin recompilar la app):
//   RAPID_ACTIVO=true  → Rapid vuelve a mostrarse en la app
//   (por defecto queda APAGADO: ahora el cobro es Mercado Pago en Colombia y
//    ePayco en el resto del mundo)
// Los endpoints /rapid/* siguen funcionando, sólo se oculta el botón.
const RAPID_ACTIVO = aBool(process.env.RAPID_ACTIVO);
const RAPID_PAIS = process.env.RAPID_COUNTRY || 'CO';
const RAPID_MONEDA = process.env.RAPID_CURRENCY || 'COP';
const RAPID_VPS = process.env.RAPID_VPS_URL || 'http://5.161.88.42:3000';
const RAPID_WEBHOOK_URL = process.env.RAPID_WEBHOOK_URL || `${RAPID_VPS}/rapid/webhook`;

// ════════════════════════════════════════════════════════════════
//  CONFIG DINÁMICA DE PAGOS  →  Firestore:  config_pagos/rapid
//
//    produccion : false = SANDBOX  → el botón NO se muestra en la app
//                 true  = PRODUCCIÓN → el botón SÍ se muestra
//    modo       : 'sandbox' | 'live'  (opcional; si falta se deduce de
//                 `produccion`). Para probar en sandbox CON el botón
//                 visible: produccion=true + modo='sandbox'.
//    accessKey  : rak_...   (panel de Rapid)
//    secretKey  : rsk_...   (panel de Rapid)
//    pais/moneda: CO / COP
//    webhookUrl : URL pública del webhook (la firma se calcula sobre ella)
//
//  Si el documento NO existe, el VPS lo CREA con los valores de sandbox
//  del código → después lo editás desde Firebase y listo. Se relee cada
//  PAGOS_TTL_MS (1 minuto), sin reiniciar el VPS.
//
//  🔒 ESTA COLECCIÓN GUARDA LLAVES SECRETAS: en las reglas de Firestore
//     tiene que quedar sin acceso de clientes:
//        match /config_pagos/{doc} { allow read, write: if false; }
// ════════════════════════════════════════════════════════════════
const PAGOS_TTL_MS = process.env.PAGOS_TTL_SEG
  ? Number(process.env.PAGOS_TTL_SEG) * 1000
  : Number(process.env.PAGOS_TTL_MIN || 0.25) * 60 * 1000; // 15 s por defecto
const RAPID_HOST_SANDBOX = 'sandboxapi.rapyd.net';
const RAPID_HOST_LIVE = 'api.rapyd.net';

// Config en uso (mutable: se refresca desde Firestore).
let RAPID_CFG = {
  produccion: RAPID_MODE === 'live',
  modo: RAPID_MODE,
  accessKey: RAPID_ACCESS_KEY,
  secretKey: RAPID_SECRET_KEY,
  pais: RAPID_PAIS,
  moneda: RAPID_MONEDA,
  webhookUrl: RAPID_WEBHOOK_URL,
  host: RAPID_MODE === 'live' ? RAPID_HOST_LIVE : RAPID_HOST_SANDBOX,
};
let rapidCfgLeido = 0; // marca de la última lectura de Firestore

// Enmascara una clave para logs/diagnóstico (nunca la muestra completa).
function maskClave(k) {
  const s = String(k || '');
  return s.length < 10 ? '***' : `${s.slice(0, 6)}…${s.slice(-4)}`;
}

// Convierte a booleano de forma TOLERANTE: en la consola de Firebase es muy
// fácil que un campo quede como texto ("true") o número (1) en vez de booleano.
function aBool(v) {
  if (v === true) return true;
  if (v === false || v === null || v === undefined) return false;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    return ['true', '1', 'si', 'sí', 'yes', 'on', 'activo'].includes(
      v.trim().toLowerCase()
    );
  }
  return false;
}

// ── Espejo PÚBLICO (sin secretos) para que la app lo lea EN TIEMPO REAL ──
// `config_publica/pasarelas` la escribe SOLO el VPS; la app la escucha con
// un listener de Firestore → el botón cambia al instante cuando editás
// `config_pagos/rapid`, sin recompilar ni reiniciar nada.
let espejoPublicado = null;

async function publicarEspejoPasarelas() {
  // Tope de ePayco en COP (la app lo compara contra el precio en COP): si en
  // Firebase está en USD, se convierte con la tasa del día.
  const montoMaxEpayco = await epaycoMontoMaxCop(EPAYCO_CFG);
  const actual = JSON.stringify({
    rapid: rapidProduccionPublicada(),
    epayco: EPAYCO_CFG.produccion,
    epaycoModo: EPAYCO_CFG.modo,
    epaycoPaises: EPAYCO_CFG.paises,
    epaycoExcluir: EPAYCO_CFG.excluirPaises,
    epaycoForzar: EPAYCO_CFG.forzar,
    epaycoMontoMax: montoMaxEpayco,
    mpPaises: MP_PAISES,
    mpForzar: aBool(process.env.MP_FORZAR),
  });
  if (actual === espejoPublicado) return;
  try {
    await db
      .collection('config_publica')
      .doc('pasarelas')
      .set(
        {
          rapid: {
            produccion: rapidProduccionPublicada(),
            modo: RAPID_CFG.modo,
            activo: RAPID_ACTIVO,
          },
          epayco: {
            produccion: EPAYCO_CFG.produccion,
            modo: EPAYCO_CFG.modo,
            moneda: EPAYCO_CFG.moneda,
            paises: EPAYCO_CFG.paises,
            excluirPaises: EPAYCO_CFG.excluirPaises,
            forzar: EPAYCO_CFG.forzar,
            montoMax: montoMaxEpayco,
          },
          // Mercado Pago solo opera en Colombia: la app muestra el botón
          // únicamente si el teléfono está en uno de estos países.
          mercadoPago: {
            paises: MP_PAISES,
            forzar: aBool(process.env.MP_FORZAR),
          },
          actualizado: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );
    espejoPublicado = actual;
    console.log(
      `[PAGOS] Espejo público actualizado → rapid=${rapidProduccionPublicada()} epayco=${EPAYCO_CFG.produccion} ` +
        `epaycoPaises=[${EPAYCO_CFG.paises.join(',')}] epaycoExcluir=[${EPAYCO_CFG.excluirPaises.join(',')}] mpPaises=${MP_PAISES.join(',')}`
    );
  } catch (e) {
    console.warn('[PAGOS] No pude publicar el espejo público:', e.message);
  }
}

function hostDeModo(modo) {
  return String(modo).toLowerCase() === 'live' ? RAPID_HOST_LIVE : RAPID_HOST_SANDBOX;
}

// Producción REAL de Rapid para la app: hace falta el interruptor RAPID_ACTIVO
// (Rapid quedó reemplazada por ePayco) Y que su config esté en producción.
function rapidProduccionPublicada() {
  return RAPID_ACTIVO && RAPID_CFG.produccion;
}

// Lee (o crea) `config_pagos/rapid` y deja RAPID_CFG actualizado.
async function refrescarConfigRapid({ forzar = false } = {}) {
  if (!forzar && Date.now() - rapidCfgLeido < PAGOS_TTL_MS) return RAPID_CFG;
  try {
    const ref = db.collection('config_pagos').doc('rapid');
    const doc = await ref.get();
    if (!doc.exists) {
      const base = {
        produccion: false,
        modo: 'sandbox',
        accessKey: RAPID_ACCESS_KEY,
        secretKey: RAPID_SECRET_KEY,
        pais: RAPID_PAIS,
        moneda: RAPID_MONEDA,
        webhookUrl: RAPID_WEBHOOK_URL,
        nota: 'produccion=false → SANDBOX (botón oculto en la app) · true → PRODUCCIÓN (botón visible). modo: sandbox|live',
        actualizado: admin.firestore.Timestamp.now(),
      };
      await ref.set(base, { merge: true });
      RAPID_CFG = { ...base, host: hostDeModo(base.modo) };
      rapidCfgLeido = Date.now();
      console.log('[PAGOS] config_pagos/rapid CREADA con los valores de sandbox');
      await publicarEspejoPasarelas();
      return RAPID_CFG;
    }
    const d = doc.data() || {};
    const produccion = aBool(d.produccion);
    const modo = String(d.modo || (produccion ? 'live' : 'sandbox')).toLowerCase();
    RAPID_CFG = {
      produccion,
      produccionCrudo: d.produccion === undefined ? '(falta el campo)' : String(d.produccion),
      produccionTipo: typeof d.produccion,
      modo,
      accessKey: String(d.accessKey || RAPID_ACCESS_KEY).trim(),
      secretKey: String(d.secretKey || RAPID_SECRET_KEY).trim(),
      pais: String(d.pais || RAPID_PAIS).trim(),
      moneda: String(d.moneda || RAPID_MONEDA).trim(),
      webhookUrl: String(d.webhookUrl || RAPID_WEBHOOK_URL).trim(),
      host: hostDeModo(modo),
    };
    rapidCfgLeido = Date.now();
    await publicarEspejoPasarelas();
  } catch (e) {
    console.error('[PAGOS] No pude leer config_pagos/rapid (uso respaldo):', e.message);
    rapidCfgLeido = Date.now() - PAGOS_TTL_MS + 10000; // reintenta en 10 s
  }
  return RAPID_CFG;
}

// Firma de un REQUEST a la API de Rapid (hex → base64, tal cual el SDK).
// Usa las llaves de RAPID_CFG (que vienen de Firestore, dinámicas).
function rapidFirmaRequest(method, path, body, salt, timestamp) {
  return Buffer.from(
    crypto
      .createHmac('sha256', RAPID_CFG.secretKey)
      .update(String(method || '').toLowerCase())
      .update(path)
      .update(salt)
      .update(String(timestamp))
      .update(RAPID_CFG.accessKey)
      .update(RAPID_CFG.secretKey)
      .update(body || '')
      .digest('hex')
  ).toString('base64');
}

// Firma de un WEBHOOK entrante (incluye la URL pública del webhook).
function rapidFirmaWebhook(url, salt, timestamp, rawBody) {
  return Buffer.from(
    crypto
      .createHmac('sha256', RAPID_CFG.secretKey)
      .update(url)
      .update(salt || '')
      .update(String(timestamp || ''))
      .update(RAPID_CFG.accessKey)
      .update(RAPID_CFG.secretKey)
      .update(rawBody || '')
      .digest('hex')
  ).toString('base64');
}

// Llamada autenticada a la API de Rapid. Devuelve el JSON completo y
// lanza error si el `status` no es SUCCESS.
async function rapidRequest(method, path, bodyObj) {
  await refrescarConfigRapid(); // garantiza llaves/host al día (cache 1 min)
  const salt = crypto.randomBytes(8).toString('hex');
  const timestamp = Math.round(Date.now() / 1000);
  const body = bodyObj ? JSON.stringify(bodyObj) : '';
  const signature = rapidFirmaRequest(method, path, body, salt, timestamp);
  const resp = await fetch(`https://${RAPID_CFG.host}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      salt,
      timestamp: String(timestamp),
      signature,
      access_key: RAPID_CFG.accessKey,
      idempotency: String(Date.now()),
    },
    body: body || undefined,
  });
  const txt = await resp.text();
  let json = null;
  try {
    json = JSON.parse(txt);
  } catch (_) {
    json = null;
  }
  const estado = json && json.status ? json.status.status : '';
  if (!json || estado !== 'SUCCESS') {
    const detalle =
      (json && json.status && (json.status.message || json.status.error_code)) ||
      String(txt).slice(0, 200);
    throw new Error(`Rapid ${resp.status}: ${detalle}`);
  }
  return json;
}

// ── GET /rapid/diag — comprueba que las credenciales funcionan ──
// Útil para verificar en 1 segundo: abrí esta URL en el navegador.
app.get('/rapid/diag', async (req, res) => {
  try {
    await refrescarConfigRapid({ forzar: req.query.refrescar === '1' });
    const json = await rapidRequest(
      'GET',
      `/v1/payment_methods/country?country=${RAPID_CFG.pais}&currency=${RAPID_CFG.moneda}`,
      null
    );
    res.json({
      ok: true,
      produccion: RAPID_CFG.produccion, // false = sandbox → botón oculto en la app
      // Diagnóstico: qué leyó EXACTAMENTE de Firestore (por si quedó como texto)
      produccionCrudo: RAPID_CFG.produccionCrudo,
      produccionTipo: RAPID_CFG.produccionTipo,
      modo: RAPID_CFG.modo,
      host: RAPID_CFG.host,
      pais: RAPID_CFG.pais,
      moneda: RAPID_CFG.moneda,
      webhook: RAPID_CFG.webhookUrl,
      accessKey: maskClave(RAPID_CFG.accessKey),
      secretKey: maskClave(RAPID_CFG.secretKey),
      config: 'config_pagos/rapid',
      metodosDisponibles: (json.data || []).map((m) => m.type),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, modo: RAPID_CFG.modo });
  }
});

// ── POST /rapid/crear-orden — crea el checkout hospedado ──
// Mismo contrato que /mp/crear-preferencia: responde { initPoint }.
app.post('/rapid/crear-orden', verificarTokenUsuario, async (req, res) => {
  const { planId } = req.body || {};
  const { uid } = req.user;
  const plan = PLANES_MP[planId];
  if (!plan) return res.status(400).json({ error: 'Plan inválido' });
  try {
    // Config al día desde Firestore (llaves, modo, país, moneda).
    await refrescarConfigRapid();
    // Precio en COP con la tasa del día (automática, cacheada 6 h).
    const tasa = await obtenerTasaUsdCop();
    const monto = montoCop(plan, tasa.valor);
    const json = await rapidRequest('POST', '/v1/checkout', {
      amount: monto,
      currency: RAPID_CFG.moneda,
      country: RAPID_CFG.pais,
      merchant_reference_id: `${uid}|${planId}`,
      description: plan.titulo,
      complete_payment_url: `${RAPID_VPS}/rapid/retorno`,
      error_payment_url: `${RAPID_VPS}/rapid/error`,
      cancel_payment_url: `${RAPID_VPS}/rapid/cancelado`,
      language: 'es',
    });
    const d = json.data || {};
    if (!d.redirect_url) throw new Error('Rapid no devolvió redirect_url');
    await db.collection('rapid_ordenes').doc(String(d.id)).set(
      {
        uid,
        planId,
        monto,
        moneda: RAPID_CFG.moneda,
        estado: d.status || 'NEW',
        modo: RAPID_CFG.modo,
        produccion: RAPID_CFG.produccion,
        creadoEn: admin.firestore.Timestamp.now(),
      },
      { merge: true }
    );
    console.log(
      `[RAPID] Checkout ${d.id} uid=${uid} plan=${planId} monto=${monto} ${RAPID_CFG.moneda} (${RAPID_CFG.modo}, tasa ${tasa.valor.toFixed(2)})`
    );
    res.json({ initPoint: d.redirect_url, checkoutId: d.id });
  } catch (e) {
    console.error('[RAPID] Error crear checkout:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Busca en Rapid los pagos ACREDITADOS y activa las membresías ──
// Es la vía más confiable: no depende de parámetros en la URL de retorno ni
// del webhook. La activación es idempotente (`pago_<paymentId>`), así que
// llamarla varias veces NO extiende la membresía dos veces.
//   · uidFiltro   → sólo los pagos de ese usuario (ej: 'PZTs3w9…').
//   · planFiltro  → sólo ese plan (opcional).
//   · desdeSeg    → ventana de tiempo (0 = sin límite).
async function rapidActivarPagos(uidFiltro, planFiltro, desdeSeg) {
  const json = await rapidRequest('GET', '/v1/payments?limit=50', null);
  const desde = desdeSeg ? Math.floor(Date.now() / 1000) - desdeSeg : 0;
  const activados = [];
  for (const p of json.data || []) {
    const ref = String(p.merchant_reference_id || '');
    if (!ref.includes('|')) continue;
    if (p.refunded === true) continue;                       // devuelto → no cuenta
    if (!(p.paid === true || p.status === 'CLO')) continue;  // sólo acreditados
    if (uidFiltro && !ref.startsWith(`${uidFiltro}|`)) continue;
    if (planFiltro && ref !== `${uidFiltro}|${planFiltro}`) continue;
    if (desde && Number(p.created_at || 0) < desde) continue;

    const [uid, planId] = ref.split('|');
    const fecha = await activarMembresia(uid, planId, 'Rapid', `pago_${p.id}`, 'rapid_ordenes');
    if (fecha) {
      activados.push({ uid, planId, paymentId: p.id });
      await db.collection('rapid_ordenes').doc(String(p.checkout_id || p.id)).set(
        {
          uid,
          planId,
          paymentId: p.id,
          estado: 'PAGADO',
          pagadoEn: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );
    }
  }
  return activados;
}

// ── POST /rapid/verificar — la app consulta si el pago ya se acreditó ──
// Lo usa el botón "Verificar estado". Devuelve { pagado, activados, planes }.
//
// ⚠️ El APK instalado llama SIEMPRE a este endpoint (aunque el cliente haya
//    pagado con ePayco), así que acá verificamos **las dos pasarelas**:
//    Rapid y ePayco. Así un pago de ePayco que quedó "pendiente" en la app se
//    activa al tocar "Verificar estado", sin necesidad de actualizar la app.
app.post('/rapid/verificar', verificarTokenUsuario, async (req, res) => {
  const { uid } = req.user;
  const planId = (req.body && req.body.planId) || '';
  try {
    let activados = await rapidActivarPagos(uid, planId, 0);
    // Si no había nada de ESE plan, buscamos cualquier pago acreditado del
    // usuario (pagó otro plan, o quedó pendiente de una compra anterior).
    if (!activados.length && planId) {
      activados = await rapidActivarPagos(uid, '', 0);
    }

    // ePayco (misma idea: primero ese plan, después cualquiera).
    let epayco = { activados: [], yaActivos: [] };
    try {
      epayco = await epaycoVerificarPagos(uid, planId);
      if (!epayco.activados.length && !epayco.yaActivos.length && planId) {
        epayco = await epaycoVerificarPagos(uid, '');
      }
    } catch (e) {
      console.warn('[EPAYCO] Verificar (desde /rapid/verificar):', e.message);
    }

    // Mercado Pago (igual: primero ese plan, después cualquiera).
    let mp = { activados: [], yaActivos: [] };
    try {
      mp = await mpVerificarPagos(uid, planId);
      if (!mp.activados.length && !mp.yaActivos.length && planId) {
        mp = await mpVerificarPagos(uid, '');
      }
    } catch (e) {
      console.warn('[MP] Verificar (desde /rapid/verificar):', e.message);
    }

    // PayPal (igual: primero ese plan, después cualquiera). Importante para
    // los pagos con Google/PayPal que quedaron en "pendiente": la app entra
    // por aquí y la membresía se activa aunque el webhook no haya llegado.
    let paypal = { activados: [], yaActivos: [] };
    try {
      paypal = await paypalVerificarPagos(uid, planId);
      if (!paypal.activados.length && !paypal.yaActivos.length && planId) {
        paypal = await paypalVerificarPagos(uid, '');
      }
    } catch (e) {
      console.warn('[PP] Verificar (desde /rapid/verificar):', e.message);
    }

    const planes = [
      ...activados.map((a) => a.planId),
      ...epayco.activados.map((a) => a.planId),
      ...epayco.yaActivos.map((a) => a.planId),
      ...mp.activados.map((a) => a.planId),
      ...mp.yaActivos.map((a) => a.planId),
      ...paypal.activados.map((a) => a.planId),
      ...paypal.yaActivos.map((a) => a.planId),
    ];
    const pagado = planes.length > 0;
    console.log(
      `[VERIFICAR] uid=${uid} plan=${planId || 'cualquiera'} → rapid=${activados.length} ` +
        `epayco=${epayco.activados.length} (ya ${epayco.yaActivos.length}) ` +
        `mp=${mp.activados.length} (ya ${mp.yaActivos.length}) ` +
        `paypal=${paypal.activados.length} (ya ${paypal.yaActivos.length}) pagado=${pagado}`
    );
    res.json({
      ok: true,
      pagado,
      activados:
        activados.length +
        epayco.activados.length +
        mp.activados.length +
        paypal.activados.length,
      planes,
      rapid: { activados: activados.length },
      epayco: {
        activados: epayco.activados.length,
        yaActivos: epayco.yaActivos.length,
        ordenes: [...epayco.activados, ...epayco.yaActivos],
      },
      mercadopago: {
        activados: mp.activados.length,
        yaActivos: mp.yaActivos.length,
        pagos: [...mp.activados, ...mp.yaActivos],
      },
      paypal: {
        activados: paypal.activados.length,
        yaActivos: paypal.yaActivos.length,
        ordenes: [...paypal.activados, ...paypal.yaActivos],
      },
    });
  } catch (e) {
    console.error('[RAPID] Error verificar:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── GET /rapid/retorno — el cliente volvió del checkout ──
// Consulta el estado real en Rapid y activa la membresía (idempotente).
// Al final vuelve a la app con el deep link que ya entiende el WebView.
app.get('/rapid/retorno', async (req, res) => {
  try {
    const q = req.query || {};
    const candidato = String(
      q.checkout_id || q.checkoutId || q.rapyd_checkout || q.token ||
      q.payment_id || q.paymentId || q.id || ''
    );
    console.log(`[RAPID] Retorno query=${JSON.stringify(q)}`);

    // (1) Rapid devolvió el id del PAGO → verificamos directo.
    if (candidato.startsWith('payment_')) {
      try {
        const pj = await rapidRequest('GET', `/v1/payments/${candidato}`, null);
        const p = pj.data || {};
        const ref = String(p.merchant_reference_id || '');
        console.log(
          `[RAPID] Retorno pago=${candidato} estado=${p.status} paid=${p.paid} ref=${ref}`
        );
        if ((p.paid === true || p.status === 'CLO') && ref.includes('|')) {
          const [u, pl] = ref.split('|');
          await activarMembresia(u, pl, 'Rapid', `pago_${p.id}`, 'rapid_ordenes');
          return res.redirect('starkgo://pago/exitoso');
        }
      } catch (e) {
        console.error('[RAPID] Retorno: no pude leer el pago:', e.message);
      }
    }

    // (2) Si trae el id del CHECKOUT, consultamos su estado.
    const checkoutId = candidato.startsWith('checkout_') ? candidato : '';
    if (checkoutId) {
      let uid = '';
      let planId = '';
      const doc = await db.collection('rapid_ordenes').doc(checkoutId).get();
      if (doc.exists) {
        uid = doc.data().uid || '';
        planId = doc.data().planId || '';
      }
      let pagoId = null;
      let pagado = false;
      try {
        const json = await rapidRequest('GET', `/v1/checkout/${checkoutId}`, null);
        const d = json.data || {};
        const pago = d.payment || {};
        pagoId = pago.id || null;
        pagado =
          d.status === 'CLO' ||
          pago.status === 'CLO' ||
          pago.status === 'ACT' ||
          pago.paid === true;
        if (pago.merchant_reference_id) {
          const partes = String(pago.merchant_reference_id).split('|');
          if (!uid) uid = partes[0] || '';
          if (!planId) planId = partes[1] || '';
        }
        console.log(
          `[RAPID] Retorno checkout=${checkoutId} estado=${d.status} pago=${pago.status} paid=${pago.paid} ref=${pago.merchant_reference_id || ''}`
        );
      } catch (e) {
        console.error('[RAPID] No se pudo verificar el checkout:', e.message);
      }
      if (pagado && uid && planId) {
        await activarMembresia(
          uid,
          planId,
          'Rapid',
          `pago_${pagoId || checkoutId}`,
          'rapid_ordenes'
        );
        await db.collection('rapid_ordenes').doc(checkoutId).set(
          {
            estado: 'PAGADO',
            paymentId: pagoId,
            pagadoEn: admin.firestore.Timestamp.now(),
          },
          { merge: true }
        );
        return res.redirect('starkgo://pago/exitoso');
      }
    }

    // (3) RESPALDO: el cliente ACABA de pagar. Si Rapid no nos manda el id en
    //     la URL (ni el webhook está configurado), buscamos el pago acreditado
    //     de las últimas 6 horas y lo activamos. Es idempotente por paymentId.
    const activados = await rapidActivarPagos('', '', 6 * 3600);
    if (activados.length) {
      console.log(`[RAPID] Retorno: activado por respaldo → ${JSON.stringify(activados)}`);
      return res.redirect('starkgo://pago/exitoso');
    }
    return res.redirect('starkgo://pago/pendiente');
  } catch (e) {
    console.error('[RAPID] Error retorno:', e.message);
    return res.redirect('starkgo://pago/fallido');
  }
});

// ── GET /rapid/error y /rapid/cancelado — vuelven a la app ──
app.get('/rapid/error', (req, res) => res.redirect('starkgo://pago/fallido'));
app.get('/rapid/cancelado', (req, res) => res.redirect('starkgo://pago/pendiente'));

// ── POST /rapid/webhook — notificación de Rapid (respaldo) ──
// Verifica la firma (sobre el body CRUDO) y activa la membresía.
app.post('/rapid/webhook', async (req, res) => {
  try {
    const salt = req.headers.salt;
    const timestamp = req.headers.timestamp;
    const firma = req.headers.signature;
    const crudo = req.rawBody
      ? req.rawBody.toString('utf8')
      : JSON.stringify(req.body || {});

    await refrescarConfigRapid();

    const esperada = rapidFirmaWebhook(RAPID_CFG.webhookUrl, salt, timestamp, crudo);
    if (firma && esperada !== firma) {
      console.warn(
        '[RAPID] ⚠️ Firma de webhook inválida. Verificá que la URL configurada en el panel de ' +
          'Rapid sea exactamente ' + RAPID_CFG.webhookUrl
      );
      return res.sendStatus(401);
    }

    const tipo = (req.body && req.body.type) || '';
    const data = (req.body && req.body.data) || {};
    const ref = String(data.merchant_reference_id || '');
    const estado = String(data.status || '');
    console.log(
      `[RAPID] Webhook tipo=${tipo} estado=${estado} ref=${ref} id=${data.id || ''}`
    );

    const pagado = tipo === 'PAYMENT_COMPLETED' || estado === 'CLO' || data.paid === true;
    if (pagado && ref.includes('|')) {
      const [uid, planId] = ref.split('|');
      const pagoId = data.id || data.payment_id || null;
      await activarMembresia(
        uid,
        planId,
        'Rapid',
        pagoId ? `pago_${pagoId}` : null,
        'rapid_ordenes'
      );
    }
    res.sendStatus(200);
  } catch (e) {
    console.error('[RAPID] Error webhook:', e.message);
    res.sendStatus(500);
  }
});

console.log(
  `[RAPID] Módulo cargado. Config dinámica en Firestore: config_pagos/rapid ` +
    `(respaldo: modo=${RAPID_MODE}, webhook=${RAPID_WEBHOOK_URL})`
);
// Lee la config real (y crea el documento si todavía no existe).
refrescarConfigRapid({ forzar: true })
  .then((c) =>
    console.log(
      `[RAPID] Config → produccion=${c.produccion} (crudo=${c.produccionCrudo}, tipo=${c.produccionTipo}) ` +
        `modo=${c.modo} host=${c.host} accessKey=${maskClave(c.accessKey)}`
    )
  )
  .catch((e) => console.error('[RAPID] Config:', e.message));

console.log(
  `[EPAYCO] Módulo cargado. Config dinámica en Firestore: config_pagos/epayco ` +
    `(respaldo: modo=${EPAYCO_MODE}, checkout=${EPAYCO_CHECKOUT_URL})`
);
// Lee la config real (y crea el documento EN PRUEBAS si todavía no existe,
// así el botón queda oculto hasta que cargues las llaves y lo pongas en true).
refrescarConfigEpayco({ forzar: true })
  .then((c) =>
    console.log(
      `[EPAYCO] Config → produccion=${c.produccion} (crudo=${c.produccionCrudo}) ` +
        `modo=${c.modo} custIdCliente=${c.custIdCliente || '(falta)'} ` +
        `pKey=${c.pKey ? maskClave(c.pKey) : '(falta)'}`
    )
  )
  .catch((e) => console.error('[EPAYCO] Config:', e.message));

// ════════════════════════════════════════════════════════════════
//  PAYPAL - Renovar Membresía
//
//  ⚠️  CONFIGURA TUS CREDENCIALES AQUÍ (o con variables de entorno).
//      PAYPAL_MODE = 'live' (cobros reales) | 'sandbox' (pruebas)
//
//  Flujo (igual que Mercado Pago):
//    1. La app llama POST /paypal/crear-orden  → devuelve { initPoint }
//    2. La app abre el WebView con esa URL (paypal.com)
//    3. PayPal redirige a GET /paypal/retorno  → captura la orden,
//       activa la membresía y vuelve a la app con starkgo://pago/...
//    4. PayPal además notifica POST /paypal/webhook (respaldo).
// ════════════════════════════════════════════════════════════════
const PAYPAL_CLIENT_ID = credencial('PAYPAL_CLIENT_ID');
const PAYPAL_CLIENT_SECRET = credencial('PAYPAL_CLIENT_SECRET');
if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
  console.warn(
    '[PAYPAL] ⚠️ Faltan PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET. ' +
      'Ponelas en variables de entorno del VPS o en functions/credenciales.local.json.'
  );
}
const PAYPAL_MODE = (process.env.PAYPAL_MODE || 'live').toLowerCase(); // 'live' | 'sandbox'
const PAYPAL_API = PAYPAL_MODE === 'sandbox'
  ? 'https://api-m.sandbox.paypal.com'
  : 'https://api-m.paypal.com';
// URL pública del VPS: PayPal redirige aquí después del pago.
const PAYPAL_VPS = process.env.PAYPAL_VPS_URL || 'http://5.161.88.42:3000';

// ── Token OAuth2 de PayPal (se cachea ~1 hora) ────────────────────
let paypalTokenCache = { valor: null, expira: 0 };
async function paypalAccessToken() {
  if (paypalTokenCache.valor && Date.now() < paypalTokenCache.expira) {
    return paypalTokenCache.valor;
  }
  const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64');
  const resp = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!resp.ok) {
    throw new Error(`PayPal OAuth ${resp.status}: ${await resp.text()}`);
  }
  const data = await resp.json();
  paypalTokenCache = {
    valor: data.access_token,
    expira: Date.now() + (data.expires_in - 600) * 1000, // renueva 10 min antes
  };
  return paypalTokenCache.valor;
}

// ── Lee una captura directo de la API de PayPal ───────────────────
// Devuelve el objeto de la captura, o `null` si PayPal contesta 404 (esa
// captura no existe o no es de esta cuenta). Si la API no responde (red o
// credenciales) lanza excepción: eso lo decide quien llama — quien no puede
// verificar tiene que elegir entre confiar en el dato que le mandaron o
// rechazarlo (ver `/paypal/webhook`).
async function paypalLeerCaptura(idCaptura) {
  if (!idCaptura) return null;
  const token = await paypalAccessToken();
  const r = await fetch(
    `${PAYPAL_API}/v2/payments/captures/${encodeURIComponent(idCaptura)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (r.status === 404) return null;
  if (!r.ok) {
    throw new Error(`PayPal capture ${idCaptura} ${r.status}: ${await r.text()}`);
  }
  return r.json();
}

// ── Activa/renueva la membresía del usuario (misma lógica que MP) ──
// `ordenId` (opcional) evita activar dos veces la misma compra: PayPal/Rapid
// pueden llamar tanto al retorno como al webhook de la misma orden.
// `opciones.forzar` (opcional): sólo para reparaciones MANUALES de soporte
// (p. ej. `/epayco/reparar`, que va con la apikey admin): vuelve a activar
// aunque ese cobro ya figure aplicado.
async function activarMembresia(uid, planId, fuente, ordenId, coleccionOrdenes, opciones) {
  const plan = PLANES_MP[planId];
  if (!uid || !plan) return null;
  const forzar = !!(opciones && opciones.forzar);

  const userRef = db.collection('user').doc(uid);
  let refOrden = null;
  let yaMarcada = false;

  if (ordenId) {
    refOrden = db.collection(coleccionOrdenes || 'paypal_ordenes').doc(ordenId);
    const ya = await refOrden.get();
    yaMarcada = !!(ya.exists && ya.data().activado);

    // ⚠️ ANTES acá había un `return null` apenas la orden figuraba activada.
    //    Si la escritura del usuario había fallado (o el documento del
    //    usuario no existía todavía, típico en cuentas creadas con Google),
    //    la orden quedaba marcada como activada y la membresía NUNCA se
    //    activaba: el cliente pagaba y no obtenía acceso.
    //    Ahora, si la orden ya estaba marcada, se VERIFICA de verdad al
    //    usuario y, si no tiene membresía vigente Y ese cobro no dejó rastro
    //    de haberse aplicado antes, se activa igual (auto-reparación del pago
    //    perdido). El rastro se mira con `activacionYaAplicada`: sin eso, un
    //    webhook/confirmación repetido (o un usuario suspendido) activaría
    //    gratis la misma compra.
    if (yaMarcada) {
      const snap = await userRef.get();
      const d = snap.data() || {};
      const vence = d.fechaVencimiento && d.fechaVencimiento.toDate
        ? d.fechaVencimiento.toDate()
        : null;
      if (d.activo === true && vence && vence > new Date()) {
        console.log(`[${fuente}] Orden ${ordenId} ya activada y la membresía de ${uid} sigue vigente, se omite`);
        return null;
      }
      // ⚠️ "No tiene membresía vigente" NO alcanza para reparar: si ese cobro
      //    YA se aplicó en su momento (la membresía venció después, o el
      //    usuario quedó suspendido con `activo:false`), reprocesar la misma
      //    marca le regalaría meses. Los webhooks/confirmaciones de los
      //    pasarelas son POST que cualquiera puede repetir.
      const refMarca = fechaAMs((ya.data() || {}).fecha) || fechaAMs((ya.data() || {}).creadoEn);
      if (!forzar && activacionYaAplicada(d, refMarca)) {
        console.log(
          `[${fuente}] Orden ${ordenId}: ese cobro YA se aplicó a ${uid} (membresía vencida o suspendida) → no se repara`
        );
        return null;
      }
      console.log(`[${fuente}] ⚠️ Orden ${ordenId} figuraba activada pero uid=${uid} NO tiene membresía vigente → se repara`);
    }

    // La marca se escribe ANTES de activar para que dos llamadas
    // simultáneas (retorno + webhook) no dupliquen los meses. Si la
    // activación falla, el reintento entra por la rama de auto-reparación.
    const marca = {
      uid,
      planId,
      fuente,
      activado: true,
      fecha: admin.firestore.Timestamp.now(),
    };
    // `creadoEn` se escribe SÓLO la primera vez: en las órdenes de compra ya
    // viene con la fecha de creación y `paypalVerificarPagos` la usa para
    // ordenar los documentos y como referencia del momento del cobro. Sin este
    // campo, esos documentos quedaban fuera de cualquier consulta ordenada por
    // `creadoEn` (Firestore descarta los documentos que no tienen el campo).
    if (!ya.exists || !(ya.data() || {}).creadoEn) marca.creadoEn = marca.fecha;
    await refOrden.set(marca, { merge: true });
  }

  const userDoc = await userRef.get();
  const tsActual = userDoc.data()?.fechaVencimiento?.toDate();
  const base = (tsActual && tsActual > new Date()) ? tsActual : new Date();
  const nuevaFecha = new Date(base);
  nuevaFecha.setMonth(nuevaFecha.getMonth() + plan.meses);

  // `set(..., {merge:true})` en vez de `update(...)`: si el documento del
  // usuario todavía no existe (cuenta nueva creada con Google, donde el
  // registro con correo nunca pasó por la pantalla de Registro), `update()`
  // lanzaba "No document to update" y la activación se perdía.
  // Sólo se escriben campos de PAGO: nunca se pisa nombre/rol/admin/email.
  await userRef.set({
    uid,
    fechaVencimiento: admin.firestore.Timestamp.fromDate(nuevaFecha),
    planMembresia: planId,
    mesesMembresia: plan.meses,
    activo: true,
    ultimaRenovacion: admin.firestore.Timestamp.now(),
    plan: {
      tipo: plan.tipo,
      nombre: plan.titulo,
      meses: plan.meses,
      precio: plan.precio,
      actualizado: admin.firestore.Timestamp.now(),
    },
  }, { merge: true });
  console.log(`[${fuente}] ✅ uid=${uid} renovado hasta ${nuevaFecha.toISOString()} plan=${planId} tipo=${plan.tipo}`);
  return nuevaFecha;
}

// ── Sesión firmada (HMAC) para el checkout hospedado ──
// Así la página de checkout puede crear/capturar órdenes sin exponer el
// token de Firebase: la firma incluye uid + planId + expiración.
const crypto = require('crypto');
const PAYPAL_SESSION_SECRET = process.env.PAYPAL_SESSION_SECRET || PAYPAL_CLIENT_SECRET;

function firmarSesion(uid, planId, ttlMs) {
  const exp = Date.now() + (ttlMs || 30 * 60 * 1000); // 30 min
  const payload = Buffer.from(JSON.stringify({ uid, planId, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', PAYPAL_SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verificarSesion(token) {
  if (!token || String(token).indexOf('.') === -1) return null;
  const partes = String(token).split('.');
  if (partes.length !== 2) return null;
  const esperado = crypto.createHmac('sha256', PAYPAL_SESSION_SECRET).update(partes[0]).digest('base64url');
  if (partes[1] !== esperado) return null;
  try {
    const data = JSON.parse(Buffer.from(partes[0], 'base64url').toString('utf8'));
    if (!data.exp || Date.now() > data.exp) return null;
    return data;
  } catch (e) {
    return null;
  }
}

// ── POST /paypal/crear-orden — devuelve la URL del checkout hospedado ──
// Mismo contrato que /mp/crear-preferencia: responde { initPoint, ... }.
// La URL apunta a NUESTRA página /paypal/checkout (Smart Buttons con tarjeta).
app.post('/paypal/crear-orden', verificarTokenUsuario, async (req, res) => {
  const { planId } = req.body;
  const { uid } = req.user;
  const plan = PLANES_MP[planId];
  if (!plan) return res.status(400).json({ error: 'Plan inválido' });
  const s = firmarSesion(uid, planId);
  const url = `${PAYPAL_VPS}/paypal/checkout?s=${encodeURIComponent(s)}`;
  console.log(`[PP] Sesión de checkout uid=${uid} plan=${planId} modo=${PAYPAL_MODE}`);
  res.json({ initPoint: url, checkoutUrl: url, orderId: null });
});

// ── GET /paypal/retorno — PayPal redirige aquí tras aprobar el pago ──
// Captura la orden, activa la membresía y vuelve a la app (deep link).
app.get('/paypal/retorno', async (req, res) => {
  const orderId = req.query.token; // PayPal envía ?token=<orderId>&PayerID=...
  try {
    if (!orderId) return res.redirect('starkgo://pago/fallido');
    const token = await paypalAccessToken();
    const resp = await fetch(`${PAYPAL_API}/v2/checkout/orders/${orderId}/capture`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    let resultado = await resp.json();
    let status = resultado.status;
    // Si la captura falló (p. ej. la orden ya se capturó en un retorno previo),
    // consultamos la orden para conocer su estado real.
    if (!resp.ok) {
      const det = await fetch(`${PAYPAL_API}/v2/checkout/orders/${orderId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      resultado = await det.json();
      status = resultado.status || status;
    }
    console.log(`[PP] Retorno orden=${orderId} status=${status}`);
    if (status === 'COMPLETED') {
      const pu = (resultado.purchase_units || [])[0] || {};
      const cap = (pu.payments?.captures || [])[0] || {};
      const custom = String(cap.custom_id || pu.custom_id || '');
      const [uid, planId] = custom.split('|');
      const capId = cap.id || orderId; // mismo id que usará el webhook (idempotencia)
      await activarMembresia(uid, planId, 'PP', capId);
      return res.redirect('starkgo://pago/exitoso');
    }
    if (status === 'PENDING') return res.redirect('starkgo://pago/pendiente');
    return res.redirect('starkgo://pago/fallido');
  } catch (e) {
    console.error('[PP] Error retorno:', e.message);
    res.redirect('starkgo://pago/fallido');
  }
});

// ── GET /paypal/cancelado — el usuario canceló el pago en PayPal ──
app.get('/paypal/cancelado', (req, res) => res.redirect('starkgo://pago/fallido'));

// ── POST /paypal/diag — diagnóstico del checkout (para depurar tarjeta) ──
app.post('/paypal/diag', (req, res) => {
  const ses = verificarSesion(req.query.s);
  if (!ses) return res.sendStatus(401);
  console.log('[PP][DIAG]', JSON.stringify(req.body || {}));
  res.sendStatus(200);
});

// ── POST /paypal/webhook — confirmación asíncrona de PayPal (respaldo) ──
//
//  ⚠️ Este endpoint NO trae firma verificada: cualquiera que conozca la URL
//  puede mandar un POST con `resource.custom_id` inventado (y ese campo es el
//  que decide A QUIÉN se le activa). Por eso antes de activar se le pregunta A
//  PAYPAL por esa captura y se usa el `custom_id` que responde la API, no el
//  del body:
//    · sin `resource.id`            → se ignora;
//    · PayPal dice 404 (no existe)  → se ignora;
//    · estado distinto de COMPLETED → se ignora;
//    · la API no respondió (red/credenciales) → se sigue con el body y se
//      avisa en el log: es un webhook de RESPALDO y no vale la pena perder una
//      activación legítima; el cobro real igual lo recupera
//      `paypalVerificarPagos` ("Verificar estado").
app.post('/paypal/webhook', async (req, res) => {
  try {
    const evento = req.body || {};
    if (evento.event_type !== 'PAYMENT.CAPTURE.COMPLETED') {
      return res.sendStatus(200);
    }

    const recurso = evento.resource || {};
    const idCaptura = String(recurso.id || '').trim();

    let cap = null;
    let verificada = true;
    try {
      cap = await paypalLeerCaptura(idCaptura);
    } catch (e) {
      verificada = false;
      console.warn(`[PP] Webhook: no pude verificar la captura ${idCaptura}: ${e.message}`);
    }

    const d = decidirWebhookCaptura(recurso, cap, verificada);
    if (d.accion === 'ignorar') {
      console.warn(`[PP] Webhook captura=${idCaptura || '(sin id)'} → se ignora (${d.motivo})`);
      return res.sendStatus(200);
    }

    console.log(
      `[PP] Webhook captura=${d.idCaptura} estado=${(cap && cap.status) || 'sin-verificar'} ` +
        `custom=${d.custom} → activando ${d.uid}`
    );
    await activarMembresia(d.uid, d.planId, 'PP-webhook', d.idCaptura);
    res.sendStatus(200);
  } catch (e) {
    console.error('[PP] Error webhook:', e.message);
    res.sendStatus(500);
  }
});

console.log(`[PP] PayPal cargado (modo=${PAYPAL_MODE})`);

// ── Página de checkout hospedada (PayPal Smart Buttons + opción tarjeta) ──
// Se sirve al WebView de la app. Muestra los botones de PayPal y, si la cuenta
// tiene habilitado "Advanced Credit and Debit Card Payments" (ACDC), también el
// botón "Tarjeta de débito o crédito" que permite pagar SIN iniciar sesión.
// No contiene plantillas literales `${}` para evitar conflictos con el backend.
const PAYPAL_CHECKOUT_HTML = [
  '<!DOCTYPE html>',
  '<html lang="es">',
  '<head>',
  '<meta charset="utf-8" />',
  '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />',
  '<title>Pago seguro - StarkGo</title>',
  '<style>',
  '  * { box-sizing: border-box; }',
  '  html { color-scheme: only light; }',
  '  html, body { margin: 0; padding: 0; background: #0F172A; color: #ffffff;',
  '    font-family: -apple-system, Segoe UI, Roboto, Helvetica, sans-serif; }',
  '  .wrap { max-width: 460px; margin: 0 auto; padding: 22px 18px 40px; }',
  '  .info { background: #1E293B; border: 1px solid rgba(255,255,255,0.12);',
  '    border-radius: 16px; padding: 16px 18px; margin-bottom: 14px; }',
  '  .titulo { font-size: 17px; font-weight: 800; margin: 0 0 4px; color: #ffffff; }',
  '  .precio { color: #22E0C6; font-size: 15px; font-weight: 800; margin: 0 0 4px; }',
  '  .sub { color: rgba(255,255,255,0.78); font-size: 12.5px; margin: 0; }',
  '  .panel { background: #ffffff; border-radius: 16px; padding: 16px; }',
  '  .lbl { display: block; color: #334155; font-size: 12.5px; font-weight: 700; margin: 0 0 6px; }',
  '  .field { height: 46px; border: 1px solid #CBD5E1; border-radius: 10px;',
  '    background: #FFFFFF; padding: 10px; margin-bottom: 12px; overflow: hidden; }',
  '  .row { display: flex; gap: 10px; }',
  '  .row > div { flex: 1; }',
  '  .btn-pay { width: 100%; height: 50px; border: 0; border-radius: 12px;',
  '    background: linear-gradient(135deg, #0070BA, #003087); color: #FFFFFF;',
  '    font-size: 15px; font-weight: 800; cursor: pointer; margin-top: 4px; }',
  '  .btn-pay:disabled { opacity: 0.6; }',
  '  .sep { display: flex; align-items: center; gap: 10px; color: #94A3B8;',
  '    font-size: 12px; margin: 16px 0 12px; }',
  '  .sep::before, .sep::after { content: ""; flex: 1; height: 1px; background: #E2E8F0; }',
  '  #paypal-buttons { min-height: 80px; background: #ffffff; }',
  '  #msg { display: none; margin-top: 14px; color: #FCA5A5; font-size: 12.5px; }',
  '  .nota { color: rgba(255,255,255,0.62); font-size: 11.5px; margin: 16px 0 0; line-height: 1.5; }',
  '</style>',
  '</head>',
  '<body>',
  '<div class="wrap">',
  '  <div class="info">',
  '    <p class="titulo">__TITULO__</p>',
  '    <p class="precio">__PRECIO__</p>',
  '    <p class="sub">Paga con tarjeta o con tu cuenta PayPal.</p>',
  '  </div>',
  '  <div class="panel">',
  '    <div id="card-form" style="display:none">',
  '      <label class="lbl">Numero de tarjeta</label>',
  '      <div id="cf-number" class="field"></div>',
  '      <div class="row">',
  '        <div>',
  '          <label class="lbl">Vencimiento</label>',
  '          <div id="cf-expiry" class="field"></div>',
  '        </div>',
  '        <div>',
  '          <label class="lbl">CVC</label>',
  '          <div id="cf-cvv" class="field"></div>',
  '        </div>',
  '      </div>',
  '      <button id="cf-pay" class="btn-pay">Pagar ahora</button>',
  '      <div class="sep">o paga con PayPal</div>',
  '    </div>',
  '    <div id="paypal-buttons"></div>',
  '  </div>',
  '  <div id="msg">No se pudo cargar el pago. Revisa tu conexion e intentalo de nuevo.</div>',
  '  <p class="nota">Pago procesado por PayPal. Con tarjeta no necesitas iniciar sesion.</p>',
  '</div>',
  '<script src="https://www.paypal.com/sdk/js?client-id=__CLIENT_ID__&components=buttons,card-fields&enable-funding=card&disable-funding=credit&currency=USD&intent=capture"></script>',
  '<script>',
  '  var S = "__TOKEN__";',
  '  function mostrarError(detalle) {',
  '    var m = document.getElementById("msg");',
  '    m.style.display = "block";',
  '    m.textContent = "No se pudo completar el pago." + (detalle ? " (" + detalle + ")" : " Intenta de nuevo.");',
  '    try { fetch("/paypal/diag?s=" + encodeURIComponent(S), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ evento: "error", detalle: String(detalle || "") }) }); } catch (e) {}',
  '  }',
  '  function pedirOrden(ruta) {',
  '    return fetch(ruta + "?s=" + encodeURIComponent(S), { method: "POST" })',
  '      .then(function (r) { return r.json(); })',
  '      .then(function (d) { if (!d.id) throw new Error(d.error || "sin orden"); return d.id; });',
  '  }',
  '  function crearOrden() { return pedirOrden("/paypal/orden-js"); }',
  '  function crearOrdenCard() { return pedirOrden("/paypal/orden-card-js"); }',
  '  function capturar(orderID) {',
  '    return fetch("/paypal/capturar?s=" + encodeURIComponent(S), {',
  '      method: "POST",',
  '      headers: { "Content-Type": "application/json" },',
  '      body: JSON.stringify({ orderID: orderID })',
  '    }).then(function (r) { return r.json(); });',
  '  }',
  '  function ir(destino) { window.location.href = "starkgo://pago/" + destino; }',
  '  function aprobar(orderID) {',
  '    return capturar(orderID).then(function (res) {',
  '      if (res && res.status === "COMPLETED") ir("exitoso");',
  '      else if (res && res.status === "PENDING") ir("pendiente");',
  '      else ir("fallido");',
  '    }).catch(function () { ir("fallido"); });',
  '  }',
  '  var estiloCampos = {',
  '    input: { color: "#0F172A", "font-size": "16px", "font-family": "Arial, sans-serif" },',
  '    ":focus": { color: "#0F172A" },',
  '    ".invalid": { color: "#B91C1C" }',
  '  };',
  '  var cardFields = null;',
  '  var camposListos = false;',
  '  if (window.paypal && paypal.CardFields) {',
  '    try {',
  '      cardFields = paypal.CardFields({',
  '        createOrder: crearOrdenCard,',
  '        onApprove: function (data) { return aprobar(data.orderID); },',
  '        onError: function (err) { mostrarError(err && err.message ? err.message : ""); },',
  '        style: estiloCampos',
  '      });',
  '    } catch (e) { cardFields = null; }',
  '  }',
  '  if (cardFields && cardFields.isEligible && cardFields.isEligible()) {',
  '    try {',
  '      cardFields.NumberField().render("#cf-number");',
  '      cardFields.ExpiryField().render("#cf-expiry");',
  '      cardFields.CVVField().render("#cf-cvv");',
  '      document.getElementById("card-form").style.display = "block";',
  '      document.getElementById("cf-pay").addEventListener("click", function () {',
  '        var b = this; b.disabled = true; b.textContent = "Procesando...";',
  '        cardFields.submit().catch(function (err) { b.disabled = false; b.textContent = "Pagar ahora"; mostrarError(err && err.message ? err.message : ""); });',
  '      });',
  '      camposListos = true;',
  '    } catch (e) { camposListos = false; }',
  '  }',
  '  try {',
  '    fetch("/paypal/diag?s=" + encodeURIComponent(S), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ evento: "init", paypal: !!window.paypal, cardFields: !!(window.paypal && paypal.CardFields), cardEligible: (cardFields && cardFields.isEligible) ? cardFields.isEligible() : null, buttons: !!(window.paypal && paypal.Buttons), camposListos: camposListos }) });',
  '  } catch (e) {}',
  '  if (window.paypal && paypal.Buttons) {',
  '    paypal.Buttons({',
  '      style: { layout: "vertical", shape: "pill", label: "paypal", height: 46 },',
  '      createOrder: crearOrden,',
  '      onApprove: function (data) { return aprobar(data.orderID); },',
  '      onCancel: function () { ir("fallido"); },',
  '      onError: function (err) { mostrarError(err && err.message ? err.message : ""); }',
  '    }).render("#paypal-buttons");',
  '  } else if (!camposListos) {',
  '    mostrarError();',
  '  }',
  '</script>',
  '</body>',
  '</html>'
].join('\n');

// ── GET /paypal/checkout — sirve la página con los botones de PayPal ──
app.get('/paypal/checkout', (req, res) => {
  const ses = verificarSesion(req.query.s);
  if (!ses) return res.status(401).send('Sesión de pago inválida o expirada.');
  const plan = PLANES_MP[ses.planId];
  if (!plan) return res.status(400).send('Plan inválido.');
  const html = PAYPAL_CHECKOUT_HTML
    .replace('__CLIENT_ID__', () => PAYPAL_CLIENT_ID)
    .replace('__TITULO__', () => plan.titulo)
    .replace('__PRECIO__', () => '$' + plan.precio + ' USD')
    .replace('__TOKEN__', () => String(req.query.s));
  res.set('Content-Type', 'text/html; charset=utf-8').send(html);
});

// ── Helper: crea una orden de PayPal para la sesión ──
// `conCard=true` añade payment_source.card con experience_context, que PayPal
// EXIGE para Card Fields (tarjeta sin login) y para el reto 3D Secure.
async function crearOrdenPaypal(ses, conCard) {
  const plan = PLANES_MP[ses.planId];
  if (!plan) throw new Error('Plan inválido');
  const token = await paypalAccessToken();
  const body = {
    intent: 'CAPTURE',
    purchase_units: [
      {
        amount: { currency_code: 'USD', value: plan.precio.toFixed(2) },
        description: plan.titulo,
        custom_id: `${ses.uid}|${ses.planId}`,
        invoice_id: `${ses.uid}-${ses.planId}-${Date.now()}`,
      },
    ],
  };
  if (conCard) {
    body.payment_source = {
      card: {
        experience_context: {
          brand_name: 'StarkGo',
          locale: 'es-ES',
          shipping_preference: 'NO_SHIPPING',
          user_action: 'PAY_NOW',
          return_url: `${PAYPAL_VPS}/paypal/retorno-card`,
          cancel_url: `${PAYPAL_VPS}/paypal/cancelado`,
        },
      },
    };
  }
  const resp = await fetch(`${PAYPAL_API}/v2/checkout/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const orden = await resp.json();
  if (!resp.ok) {
    console.error(`[PP] Error crear orden (card=${!!conCard}):`, JSON.stringify(orden));
    throw new Error('Error al crear orden');
  }
  console.log(`[PP] Orden creada ${orden.id} (card=${!!conCard}) uid=${ses.uid} plan=${ses.planId}`);
  // La orden queda guardada en Firestore: así `POST /paypal/verificar`
  // puede preguntarle a PayPal por su estado cuando el cliente se queda en
  // "pendiente/fallido" (3DS, cerró la ventana, sin red…), sin depender de
  // que llegue el webhook.
  try {
    await db.collection('paypal_ordenes').doc(orden.id).set({
      uid: ses.uid,
      planId: ses.planId,
      fuente: 'PP-js',
      tipo: conCard ? 'card' : 'botones',
      estado: 'CREADA',
      creadoEn: admin.firestore.Timestamp.now(),
    }, { merge: true });
  } catch (e) {
    console.warn('[PP] No pude guardar la orden en Firestore:', e.message);
  }
  return orden.id;
}

// ── POST /paypal/orden-js — orden para los botones de PayPal ──
app.post('/paypal/orden-js', async (req, res) => {
  const ses = verificarSesion(req.query.s);
  if (!ses) return res.status(401).json({ error: 'sesión inválida' });
  try {
    const id = await crearOrdenPaypal(ses, false);
    res.json({ id });
  } catch (e) {
    console.error('[PP] Error orden-js:', e.message);
    res.status(500).json({ error: 'Error al crear orden' });
  }
});

// ── POST /paypal/orden-card-js — orden para Card Fields (tarjeta) ──
app.post('/paypal/orden-card-js', async (req, res) => {
  const ses = verificarSesion(req.query.s);
  if (!ses) return res.status(401).json({ error: 'sesión inválida' });
  try {
    const id = await crearOrdenPaypal(ses, true);
    res.json({ id });
  } catch (e) {
    console.error('[PP] Error orden-card-js:', e.message);
    res.status(500).json({ error: 'Error al crear orden' });
  }
});

// ── Helper: captura una orden y activa la membresía. Devuelve el status ──
async function capturarOrdenPaypal(orderID, uidFallback, planIdFallback) {
  const token = await paypalAccessToken();
  const resp = await fetch(`${PAYPAL_API}/v2/checkout/orders/${orderID}/capture`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  let resultado = await resp.json();
  let status = resultado.status;
  if (!resp.ok) {
    const det = await fetch(`${PAYPAL_API}/v2/checkout/orders/${orderID}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    resultado = await det.json();
    status = resultado.status || status;
    console.error(`[PP] Captura con error orden=${orderID}:`, JSON.stringify(resultado).slice(0, 400));
  }
  console.log(`[PP] Captura orden=${orderID} status=${status}`);
  if (status === 'COMPLETED') {
    const pu = (resultado.purchase_units || [])[0] || {};
    const cap = (pu.payments?.captures || [])[0] || {};
    const custom = String(cap.custom_id || pu.custom_id || `${uidFallback}|${planIdFallback}`);
    const [uid, planId] = custom.split('|');
    await activarMembresia(uid, planId, 'PP-js', cap.id || orderID);
  }
  return status;
}

// ════════════════════════════════════════════════════════════════
//  VERIFICAR PAGOS DE PAYPAL (auto-reparación)
//
//  Recorre los documentos de `paypal_ordenes` asociados a ese uid y le
//  pregunta a PayPal el estado REAL de cada cobro:
//
//   · Orden de compra (la crea `crearOrdenPaypal`):
//       APPROVED  → se captura (aquí sí se cobra) y se activa la membresía.
//       COMPLETED → ya se cobró: sólo se activa si la membresía NO la refleja.
//       otro      → nada que hacer todavía.
//
//   · Marca de una activación anterior (`paypal_ordenes/<idCaptura>`, con
//       `activado:true`, la escribe `activarMembresia`): si la membresía del
//       usuario no se extendió (el documento `user/{uid}` no existía y
//       `update()` fallaba con "No document to update" — el caso típico de las
//       cuentas creadas con Google), se reintenta LA MISMA activación, que
//       reutiliza su propia marca y por eso no suma meses dos veces.
//
//  Esto es lo que permite que un usuario que pagó obtenga su membresía sin
//  tocar Firebase a mano.
//
//  IDEMPOTENCIA / ANTI-ABUSO: la referencia para saber si un cobro ya se
//  aplicó son los rastros que deja `activarMembresia` en `user/{uid}`
//  (`ultimaRenovacion` y `plan.actualizado`), comparados con el momento del
//  cobro en PayPal (`captures[].create_time`) o con la fecha de la marca. Si la
//  membresía se renovó alrededor de ese momento, no se vuelve a activar; sólo se
//  repara cuando ese cobro NO dejó ningún rastro de renovación. Así un usuario
//  con la membresía vencida no puede regalarse meses reusando una orden vieja, y
//  el pago que quedó trabado sí se repara. La comparación lleva 5 min de holgura
//  para no confundir "aplicada" con "perdida" por desfase de relojes.
//
//  Los documentos se leen por `uid` SIN `orderBy` y se ordenan en memoria
//  (ver el comentario del query): con `orderBy('creadoEn')` Firestore descarta
//  los documentos que no tienen ese campo, y las marcas de activación no lo
//  tienen.
// ════════════════════════════════════════════════════════════════

/// `Timestamp | Date | number | string` → milisegundos (0 si no se puede).
function fechaAMs(valor) {
  if (!valor) return 0;
  if (typeof valor.toMillis === 'function') return valor.toMillis();
  if (typeof valor.toDate === 'function') return valor.toDate().getTime();
  if (valor instanceof Date) return valor.getTime();
  const n = Number(valor);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  const t = Date.parse(String(valor));
  return Number.isNaN(t) ? 0 : t;
}

/// Fecha de un documento de `paypal_ordenes`: las órdenes de compra traen
/// `creadoEn` y las marcas de activación, `fecha` (0 si no tienen ninguna).
function fechaOrden(o) {
  return fechaAMs(o.creadoEn) || fechaAMs(o.fecha);
}

// ── Idempotencia de activaciones (anti-abuso, multicanal) ──
// Los relojes de las pasarelas y de Firebase no son el mismo, y la activación
// ocurre unos segundos después del cobro: se compara con holgura para NO
// confundir "aplicada" con "perdida". El sesgo es a propósito: si hay duda se
// considera APLICADA (sólo se deja de reparar automáticamente; el cobro quedó
// registrado y soporte puede activarlo con `{ forzar: true }`), nunca al revés,
// porque equivocarse hacia "perdida" regala meses de membresía.
const HOLGURA_ACTIVACION_MS = 5 * 60 * 1000;

/// Rastro más reciente de una activación aplicada a `user/{uid}`:
///  · `ultimaRenovacion` → lo escribe la versión nueva de `activarMembresia`.
///  · `plan.actualizado` → lo escribía la versión vieja (y lo sigue
///    escribiendo). Sin mirarlo, las activaciones YA aplicadas por la versión
///    vieja parecerían "perdidas" (porque no tienen `ultimaRenovacion`) y se
///    volverían a activar: reusar un cobro viejo regalaría meses.
/// Cualquiera de los dos alcanza como prueba de "ya se aplicó" (0 = sin rastro).
function rastroActivacion(perfil) {
  const d = perfil || {};
  return Math.max(
    fechaAMs(d.ultimaRenovacion),
    fechaAMs(d.plan && d.plan.actualizado)
  );
}

/// ¿El cobro/activación de `fechaMs` ya se aplicó a este perfil?
/// Con `fechaMs` inválido devuelve `false` (sin referencia no se puede saber y
/// se prefiere intentar la reparación, que la orden ya está marcada como pagada).
function activacionYaAplicada(perfil, fechaMs, forzar) {
  if (forzar) return false;
  if (!fechaMs || fechaMs <= 0) return false;
  const rastro = rastroActivacion(perfil);
  return rastro > 0 && rastro >= fechaMs - HOLGURA_ACTIVACION_MS;
}

/// Decide qué hacer con un webhook `PAYMENT.CAPTURE.COMPLETED` de PayPal.
///
/// `cap` es la captura leída de la API (o `null` si PayPal contestó 404) y
/// `verificada` dice si se pudo consultar la API. El `custom_id` que manda el
/// body NO es de fiar (el endpoint no está firmado): si se pudo consultar la
/// API, manda el `custom_id` de la API.
///
/// Devuelve `{ accion: 'activar', uid, planId, idCaptura, custom }` o
/// `{ accion: 'ignorar', motivo }`.
function decidirWebhookCaptura(recurso, cap, verificada) {
  const r = recurso || {};
  const idCaptura = String(r.id || '').trim();
  if (!idCaptura) return { accion: 'ignorar', motivo: 'sin resource.id' };
  if (verificada && !cap) return { accion: 'ignorar', motivo: 'PayPal no reconoce esa captura' };
  if (cap && cap.status && cap.status !== 'COMPLETED') {
    return { accion: 'ignorar', motivo: `estado ${cap.status}` };
  }
  const custom = String((cap && cap.custom_id) || r.custom_id || '');
  const [uid, planId] = custom.split('|');
  if (!uid || !planId) {
    return { accion: 'ignorar', motivo: `custom_id inválido (${custom || 'vacío'})` };
  }
  return { accion: 'activar', uid, planId, idCaptura, custom };
}

async function paypalVerificarPagos(uidFiltro, planFiltro) {
  const activados = [];
  const yaActivos = [];
  if (!uidFiltro) return { activados, yaActivos };

  // Se filtra por `uid` SIN `orderBy` (igual que en `/epayco/ordenes`): así no
  // hace falta índice compuesto y, sobre todo, no se pierden documentos.
  // ⚠️ En Firestore un `orderBy` sobre un campo AUSENTE DESCARTA el documento
  // en silencio: las marcas que escribe `activarMembresia`
  // (`paypal_ordenes/<idCaptura>`) no tienen `creadoEn`, así que con
  // `orderBy('creadoEn')` eran invisibles y la reparación del pago trabado
  // nunca corría. Ahora se ordena en memoria (más nuevos primero).
  let snap;
  try {
    snap = await db.collection('paypal_ordenes')
      .where('uid', '==', uidFiltro)
      .limit(50)
      .get();
  } catch (e) {
    console.warn(`[PP] No pude leer paypal_ordenes de ${uidFiltro}:`, e.message);
    return { activados, yaActivos };
  }

  // Las órdenes de compra tienen `creadoEn`; las marcas de activación, `fecha`.
  const docs = snap.docs
    .slice()
    .sort((a, b) => fechaOrden(b.data() || {}) - fechaOrden(a.data() || {}));

  // Tope de consultas a la API de PayPal por verificación: la app corta a los
  // 25 s y cada orden pendiente cuesta una llamada.
  const MAX_REVISIONES_PAYPAL = 6;
  let revisiones = 0;

  // Perfil del usuario: se lee UNA sola vez y sirve para saber si la
  // membresía actual ya salió de una activación de este cobro.
  let perfil = null;
  async function leerPerfil() {
    if (perfil) return perfil;
    try {
      perfil = (await db.collection('user').doc(uidFiltro).get()).data() || {};
    } catch (e) {
      perfil = {};
    }
    return perfil;
  }

  /// ¿La membresía del usuario se extendió ALREDEDOR de `desdeMs`?
  /// Delega en `activacionYaAplicada` (definida arriba, junto a `fechaAMs`): ahí
  /// están los rastros que se miran (`ultimaRenovacion` + `plan.actualizado`) y
  /// la holgura entre relojes. El sesgo es a propósito: si hay duda se considera
  /// APLICADA (sólo se deja de reparar automáticamente), nunca al revés, porque
  /// equivocarse hacia "perdida" regala meses de membresía.
  async function yaAplicada(desdeMs) {
    if (!desdeMs || desdeMs <= 0) return false; // sin referencia no se sabe
    return activacionYaAplicada(await leerPerfil(), desdeMs);
  }

  /// Marca la orden como cobrada para que no se vuelva a revisar.
  async function marcarPagada(id, dato) {
    await db.collection('paypal_ordenes').doc(id).set(
      {
        estado: 'PAGADO',
        pagadoEn: admin.firestore.Timestamp.now(),
        ...(dato || {}),
      },
      { merge: true }
    );
  }

  for (const doc of docs) {
    const o = doc.data() || {};
    if (planFiltro && o.planId !== planFiltro) continue;

    // ── A) Marca de una activación ANTERIOR (`paypal_ordenes/<idCaptura>`) ──
    //    No es una orden de compra: es el registro que deja `activarMembresia`
    //    antes de extender la membresía (uid, planId, activado, fecha). Si la
    //    membresía NO quedó extendida (el documento `user/{uid}` no existía y
    //    `update()` fallaba con "No document to update" — el caso de las
    //    cuentas de Google), se reintenta LA MISMA activación: usa la misma
    //    marca, así que no suma meses dos veces.
    if (o.activado === true) {
      if (await yaAplicada(fechaAMs(o.fecha))) {
        yaActivos.push({ orden: doc.id, planId: o.planId });
        continue;
      }
      console.log(
        `[PP] ⚠️ Activación ${doc.id} (uid=${o.uid}) quedó sin aplicar → se repara`
      );
      const fecha = await activarMembresia(
        o.uid || uidFiltro,
        o.planId,
        'PP-reparacion',
        doc.id,
        'paypal_ordenes'
      );
      if (fecha) {
        activados.push({ orden: doc.id, planId: o.planId });
        await marcarPagada(doc.id, {
          reparadaEn: admin.firestore.Timestamp.now(),
        });
      } else {
        // `activarMembresia` devuelve null cuando el plan no es válido o la
        // membresía ya estaba vigente: el cobro igual figura pagado.
        yaActivos.push({ orden: doc.id, planId: o.planId });
      }
      continue;
    }

    if (o.estado === 'PAGADO' || o.estado === 'COMPLETED') {
      yaActivos.push({ orden: doc.id, planId: o.planId });
      continue;
    }

    // ── B) Orden de compra guardada (la crea `crearOrdenPaypal`) ──
    if (revisiones >= MAX_REVISIONES_PAYPAL) continue;
    revisiones++;
    try {
      const token = await paypalAccessToken();
      const r = await fetch(`${PAYPAL_API}/v2/checkout/orders/${doc.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const j = await r.json();
      const status = j.status;
      if (status !== 'COMPLETED' && status !== 'APPROVED') {
        console.log(`[PP] Verificar orden=${doc.id} uid=${o.uid} → ${status}`);
        continue;
      }

      const pu = (j.purchase_units || [])[0] || {};
      const cap = ((pu.payments && pu.payments.captures) || [])[0] || {};
      const idCaptura = cap.id || '';

      // COMPLETED = el cobro YA se hizo (volver a capturar daría error).
      // Antes de reintentar la activación se comprueba que la membresía no se
      // haya extendido ya por esta compra: la referencia es el momento REAL
      // del cobro en PayPal (`create_time`), no la fecha de creación.
      if (status === 'COMPLETED') {
        const cobrada = fechaAMs(cap.create_time) || fechaAMs(o.creadoEn);
        if (await yaAplicada(cobrada)) {
          console.log(
            `[PP] Orden ${doc.id} ya aplicada a la membresía de ${uidFiltro} → nada que reparar`
          );
          yaActivos.push({ orden: doc.id, planId: o.planId });
          await marcarPagada(doc.id, { idCaptura: idCaptura || null });
          continue;
        }
        console.log(
          `[PP] ⚠️ Orden ${doc.id} COBRADA pero la membresía de ${uidFiltro} ` +
            `no la refleja → se repara (fuente=${o.fuente || 'PP'})`
        );
      }

      // APPROVED se captura de verdad; COMPLETED ya se capturó (PayPal
      // responde con error y `capturarOrdenPaypal` lee el estado real y
      // activa igual, usando el id de captura como marca de idempotencia).
      const res = await capturarOrdenPaypal(doc.id, o.uid, o.planId);
      if (res === 'COMPLETED') {
        activados.push({ orden: doc.id, planId: o.planId });
        await marcarPagada(doc.id, { idCaptura: idCaptura || null });
      }
    } catch (e) {
      console.warn(`[PP] Verificar orden=${doc.id}:`, e.message);
    }
  }
  return { activados, yaActivos };
}

// ── POST /paypal/verificar — igual que /mp/verificar pero para PayPal ──
// La app la llama cuando el WebView vuelve a "pago fallido/pendiente" y
// desde el botón "Ya pagué".
app.post('/paypal/verificar', verificarTokenUsuario, async (req, res) => {
  const { uid } = req.user;
  const planId = (req.body && req.body.planId) || '';
  try {
    let r = await paypalVerificarPagos(uid, planId);
    // Si no había nada de ESE plan, buscamos cualquier pago del usuario.
    if (!r.activados.length && !r.yaActivos.length && planId) {
      r = await paypalVerificarPagos(uid, '');
    }
    const pagado = r.activados.length + r.yaActivos.length > 0;
    console.log(
      `[PP][VERIFICAR] uid=${uid} plan=${planId || 'cualquiera'} → ` +
        `activados=${r.activados.length} ya=${r.yaActivos.length} pagado=${pagado}`
    );
    res.json({
      ok: true,
      pagado,
      activados: r.activados.length,
      planes: [...r.activados, ...r.yaActivos].map((a) => a.planId).filter(Boolean),
      paypal: {
        activados: r.activados.length,
        yaActivos: r.yaActivos.length,
        ordenes: [...r.activados, ...r.yaActivos],
      },
    });
  } catch (e) {
    console.error('[PP] Error verificar:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── POST /paypal/capturar — captura la orden (Card Fields / botones) ──
app.post('/paypal/capturar', async (req, res) => {
  const ses = verificarSesion(req.query.s);
  if (!ses) return res.status(401).json({ error: 'sesión inválida' });
  const orderID = (req.body && req.body.orderID) || req.query.orderID;
  if (!orderID) return res.status(400).json({ error: 'Falta orderID' });
  try {
    const status = await capturarOrdenPaypal(orderID, ses.uid, ses.planId);
    res.json({ status });
  } catch (e) {
    console.error('[PP] Error capturar:', e.message);
    res.status(500).json({ error: 'Error al capturar' });
  }
});

// ── GET /paypal/retorno-card — retorno tras 3D Secure (Card Fields) ──
// PayPal redirige aquí con ?token=<orderId> cuando la tarjeta requiere 3DS.
app.get('/paypal/retorno-card', async (req, res) => {
  const orderID = req.query.token;
  try {
    if (!orderID) return res.redirect('starkgo://pago/fallido');
    const status = await capturarOrdenPaypal(orderID, '', '');
    if (status === 'COMPLETED') return res.redirect('starkgo://pago/exitoso');
    if (status === 'PENDING') return res.redirect('starkgo://pago/pendiente');
    return res.redirect('starkgo://pago/fallido');
  } catch (e) {
    console.error('[PP] Error retorno-card:', e.message);
    res.redirect('starkgo://pago/fallido');
  }
});

console.log('[PP] Checkout hospedado listo en /paypal/checkout');

// ════════════════════════════════════════════════════════════════
//  FACTURACION AUTOMATICA + COBROS STARLINKS
//  ⚠️  MOVIDO A mensajes.js (puerto 3001)
//  Este servidor (index.js) ya no maneja los mensajes automáticos.
//  Ver functions/mensajes.js para toda la lógica de:
//    - Recordatorios de pago (clientes generales)
//    - Pasar a mora
//    - Corte de servicio
//    - Cobros automáticos Starlinks
// ════════════════════════════════════════════════════════════════

const cron = require('node-cron');
const https = require('https');
const http  = require('http');



// ════════════════════════════════════════════════════════════════
//  CONSUMO — Tracking de megas cada 30 minutos
//
//  Colecciones Firestore que se crean automáticamente:
//    consumo_snapshots/{clienteId}_last    → último valor crudo de MikroTik
//    consumo_mensual/{clienteId}_YYYY-MM   → acumulado del CICLO de facturación
//    consumo_diario/{clienteId}_YYYY-MM-DD → acumulado del día (para gráficas)
//
//  Campos usados de config_mikrotik:
//    mikrotikIp   → IP del MikroTik (ej: "10.10.15.1")
//    mikrotikUser → usuario (ej: "admin")
//    mikrotikPass → clave
//    propietarioUid → uid del operador
// ════════════════════════════════════════════════════════════════

// ── Ciclo de facturación: inicia el día 25 ────────────────────────
// Un ciclo que arranca el 25 de un mes se etiqueta con ese mismo mes.
// Ej: 25 jun → 24 jul  = clave "2026-06"
//     25 jul → 24 ago  = clave "2026-07"
// Si el día 25 cambia en el futuro, ajusta el "25" de abajo.
// IMPORTANTE: esta clave debe coincidir EXACTAMENTE con la que usa
// InformesWidget en Flutter (_cicloDe / _mesKey) para consultar los datos.
const DIA_INICIO_CICLO = 25;

function obtenerMesKeyCiclo(fecha = new Date()) {
  let anio = fecha.getFullYear();
  let mes  = fecha.getMonth() + 1; // 1-12
  if (fecha.getDate() < DIA_INICIO_CICLO) {
    mes -= 1;
    if (mes === 0) { mes = 12; anio -= 1; }
  }
  return `${anio}-${String(mes).padStart(2, '0')}`;
}

// ── Leer todas las queues simples del MikroTik via REST API ──────
// MikroTik debe tener habilitado el servicio www-ssl (puerto 443)
// o www (puerto 80). RouterOS 6 y 7 soportan /rest
function obtenerQueuesMikroTik(host, usuario, clave) {
  return new Promise((resolve) => {
    const auth    = Buffer.from(`${usuario}:${clave}`).toString('base64');
    // Intentar primero HTTPS puerto 443, luego HTTP puerto 80.
    const options = {
      hostname:           host,
      port:               443,
      path:               '/rest/queue/simple',
      method:             'GET',
      headers:            { 'Authorization': `Basic ${auth}` },
      rejectUnauthorized: false, // MikroTik usa certificado autofirmado
    };
    const leer = (res, done) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try   { done(JSON.parse(data)); }
        catch { done([]); }
      });
    };
    let respondido = false;
    const responder = (valor) => {
      if (respondido) return;
      respondido = true;
      resolve(valor);
    };
    // 2º intento por HTTP plano (puerto 80) si HTTPS falla o se cuelga.
    let httpIntentado = false;
    const intentarHttp = () => {
      if (respondido || httpIntentado) return;
      httpIntentado = true;
      console.log(`[CONSUMO] HTTPS falló o no respondió en ${host}, intentando HTTP...`);
      const reqHttp = http.request({ ...options, port: 80 }, (res) => {
        leer(res, responder);
      });
      reqHttp.on('error', (e) => {
        console.error(`[CONSUMO] HTTP tampoco respondió en ${host}: ${e.message}`);
        responder([]); // sin respuesta: NO dejamos la promesa colgada
      });
      // Antes este timeout hacía req.destroy() sin resolver → la promesa
      // quedaba pendiente para siempre y el tracking de consumo se colgaba.
      reqHttp.setTimeout(8000, () => {
        console.error(`[CONSUMO] Timeout HTTP en ${host}`);
        reqHttp.destroy();
        responder([]);
      });
      reqHttp.end();
    };

    const req = https.request(options, (res) => {
      leer(res, responder);
    });
    req.on('error', intentarHttp);
    req.setTimeout(8000, () => {
      console.error(`[CONSUMO] Timeout HTTPS en ${host}`);
      req.destroy();
      intentarHttp();
    });
    req.end();
  });
}

// ── Parsear bytes desde MikroTik ────────────────────────────────
// MikroTik puede devolver bytes de varias formas según versión:
//   - campo "bytes": "123456/789012"  (subida/bajada juntos)
//   - campos separados: "bytes-in" y "bytes-out"
//   - o "packet-count-in" / "packet-count-out"
function parsearBytes(queue) {
  let up = 0, down = 0;
  if (queue.bytes && typeof queue.bytes === 'string' && queue.bytes.includes('/')) {
    const partes = queue.bytes.split('/');
    up   = parseInt(partes[0]) || 0;
    down = parseInt(partes[1]) || 0;
  } else {
    up   = parseInt(queue['bytes-in']  || 0);
    down = parseInt(queue['bytes-out'] || 0);
  }
  return { up, down };
}

// ── Función principal de tracking ───────────────────────────────
async function ejecutarTrackingConsumo() {
  console.log('\n[CONSUMO] ═══ INICIO TRACKING ═══');
  const ahora  = new Date();
  const mesKey = obtenerMesKeyCiclo(ahora); // ← FIX: ciclo 25→24 en vez de mes calendario
  const diaKey = ahora.toISOString().split('T')[0];

  let configsSnap;
  try {
    configsSnap = await db.collection('config_mikrotik').get();
  } catch (e) {
    console.error('[CONSUMO] Error leyendo config_mikrotik:', e.message);
    return;
  }

  for (const configDoc of configsSnap.docs) {
    const cfg  = configDoc.data();
    const uid  = configDoc.id;

    // Campos exactos que usa tu Firestore. OJO: el VPS habla con el router por
    // el TÚNEL (mikrotikTunelIp); la IP local no le sirve de nada.
    const host    = ipMikrotikParaVps(cfg);
    const usuario = (cfg.mikrotikUser || '').trim();
    const clave   = (cfg.mikrotikPass || '').trim();

    if (!host || !usuario || !clave) {
      console.log(`[CONSUMO] uid=${uid} sin config MikroTik completa, saltando`);
      continue;
    }

    // ── Obtener queues del MikroTik ─────────────────────────────
    let queues = [];
    try {
      queues = await obtenerQueuesMikroTik(host, usuario, clave);
      if (!Array.isArray(queues)) queues = [];
      console.log(`[CONSUMO] uid=${uid} host=${host} → ${queues.length} queues leídas`);
    } catch (e) {
      console.error(`[CONSUMO] uid=${uid} error conectando a MikroTik (${host}):`, e.message);
      continue;
    }

    if (queues.length === 0) {
      console.log(`[CONSUMO] uid=${uid} sin queues en MikroTik, saltando`);
      continue;
    }

    // ── Leer clientes del operador ───────────────────────────────
    let clientesSnap;
    try {
      clientesSnap = await db.collection('clientes')
        .where('propietarioUid', '==', uid)
        .get();
    } catch (e) {
      console.error(`[CONSUMO] Error leyendo clientes uid=${uid}:`, e.message);
      continue;
    }

    // Firestore permite máx 500 operaciones por batch
    // Dividimos en lotes de 400 para tener margen
    const MAX_BATCH = 400;
    let batch        = db.batch();
    let opsEnBatch   = 0;
    let procesados   = 0;

    const commitBatch = async () => {
      if (opsEnBatch > 0) {
        await batch.commit();
        batch      = db.batch();
        opsEnBatch = 0;
      }
    };

    for (const clienteDoc of clientesSnap.docs) {
      const cliente = clienteDoc.data();
      const ip      = (cliente.ipatn || '').trim();
      if (!ip) continue;

      // ── Buscar queue del cliente por IP o nombre ───────────────
      const queue = queues.find(q => {
        const target      = (q.target || q['target-addresses'] || '').replace('/32', '').trim();
        const qNombre     = (q.name || q.comment || '').toLowerCase();
        const cNombre     = `${cliente.nombre || ''} ${cliente.apellido || ''}`.toLowerCase().trim();
        return target === ip
          || qNombre.includes(ip)
          || (cNombre.length > 3 && qNombre.includes(cNombre));
      });

      if (!queue) continue; // sin queue para este cliente

      const { up: bytesUp, down: bytesDown } = parsearBytes(queue);

      // ── Leer último snapshot para calcular delta ───────────────
      const snapId  = `${clienteDoc.id}_last`;
      const snapRef = db.collection('consumo_snapshots').doc(snapId);
      let deltaUp   = 0;
      let deltaDown = 0;
      let esPrimerSnapshot = false;

      try {
        const lastSnap = await snapRef.get();
        if (lastSnap.exists) {
          const last = lastSnap.data();
          if (bytesUp >= (last.bytesUp || 0) && bytesDown >= (last.bytesDown || 0)) {
            // Normal: acumular diferencia
            deltaUp   = bytesUp   - (last.bytesUp   || 0);
            deltaDown = bytesDown - (last.bytesDown || 0);
          } else {
            // Reinicio detectado (contador cayó)
            console.log(`[CONSUMO] ⚠️  Reinicio MikroTik detectado — ${cliente.nombre} (${ip})`);
            deltaUp   = bytesUp;
            deltaDown = bytesDown;
          }
        } else {
          // Primera vez — solo guardar snapshot, no acumular
          esPrimerSnapshot = true;
          console.log(`[CONSUMO] 📸 Primer snapshot: ${cliente.nombre} (${ip})`);
        }
      } catch (e) {
        console.error(`[CONSUMO] Error leyendo snapshot ${snapId}:`, e.message);
        continue;
      }

      // ── Guardar snapshot actual (siempre) ─────────────────────
      batch.set(snapRef, {
        bytesUp,
        bytesDown,
        ts:             admin.firestore.Timestamp.now(),
        clienteId:      clienteDoc.id,
        propietarioUid: uid,
        ip,
      });
      opsEnBatch++;

      // ── Acumular solo si hay delta y no es primer snapshot ─────
      if (!esPrimerSnapshot && (deltaUp > 0 || deltaDown > 0)) {
        // Acumulado del ciclo de facturación (25 → 24)
        const mesRef = db.collection('consumo_mensual')
          .doc(`${clienteDoc.id}_${mesKey}`);

        batch.set(mesRef, {
          clienteId:           clienteDoc.id,
          propietarioUid:      uid,
          mes:                 mesKey,
          nombre:              `${cliente.nombre || ''} ${cliente.apellido || ''}`.trim(),
          ip,
          totalUpBytes:        admin.firestore.FieldValue.increment(deltaUp),
          totalDownBytes:      admin.firestore.FieldValue.increment(deltaDown),
          ultimaActualizacion: admin.firestore.Timestamp.now(),
        }, { merge: true });
        opsEnBatch++;

        // Acumulado diario (calendario real, para gráficas día a día)
        const diaRef = db.collection('consumo_diario')
          .doc(`${clienteDoc.id}_${diaKey}`);

        batch.set(diaRef, {
          clienteId:           clienteDoc.id,
          propietarioUid:      uid,
          fecha:               diaKey,
          mes:                 mesKey,
          nombre:              `${cliente.nombre || ''} ${cliente.apellido || ''}`.trim(),
          ip,
          totalUpBytes:        admin.firestore.FieldValue.increment(deltaUp),
          totalDownBytes:      admin.firestore.FieldValue.increment(deltaDown),
          ultimaActualizacion: admin.firestore.Timestamp.now(),
        }, { merge: true });
        opsEnBatch++;

        procesados++;
        const upMB   = (deltaUp   / 1e6).toFixed(2);
        const downMB = (deltaDown / 1e6).toFixed(2);
        console.log(`[CONSUMO] ✅ ${cliente.nombre} (${ip}) ↑${upMB}MB ↓${downMB}MB`);
      }

      // Commit si estamos cerca del límite del batch
      if (opsEnBatch >= MAX_BATCH) {
        try {
          await commitBatch();
          console.log(`[CONSUMO] Batch intermedio guardado`);
        } catch (e) {
          console.error(`[CONSUMO] Error en batch intermedio:`, e.message);
        }
      }
    } // fin loop clientes

    // Commit final
    try {
      await commitBatch();
      console.log(`[CONSUMO] uid=${uid} ✅ Tracking completo — ${procesados} clientes con consumo`);
    } catch (e) {
      console.error(`[CONSUMO] Error en batch final uid=${uid}:`, e.message);
    }
  } // fin loop operadores

  console.log('[CONSUMO] ═══ FIN TRACKING ═══\n');
}

// ── Cron: cada 30 minutos ────────────────────────────────────────
cron.schedule('*/30 * * * *', async () => {
  console.log('[CRON] Ejecutando tracking de consumo...');
  try   { await ejecutarTrackingConsumo(); }
  catch (e) { console.error('[CRON] Error en tracking consumo:', e.message); }
});

// ── Monitor MikroTik 24/7 (cada minuto) ─────────────────────────
// La app YA NO es la que vigila el router: el VPS es el hub WireGuard y llega
// al MikroTik por su IP de túnel (10.50.50.Y) aunque el teléfono esté apagado
// o el túnel desconectado. Cada minuto se corre un ciclo:
//     leer router → evaluar (./monitor_mikrotik.js) →
//     guardar `monitor_vps/{uid}` (lo lee el panel) → push FCM
// Las reglas son las mismas de la app: 2 lecturas para la WAN, 3 para
// clientes/antenas, un solo aviso por caída + aviso de recuperación, y
// "no pude leer" NUNCA se toma como "se cayó".
const monitor = require('./monitor_worker');
let monitorCorriendo = false;
let monitorInicio = 0;
// Un ciclo que se cuelgue (un `await` que nunca vuelve) dejaría el candado
// tomado PARA SIEMPRE y el monitoreo 24/7 no volvería a correr nunca más.
// Pasado este tope se libera el candado y el ciclo siguiente arranca normal.
const MONITOR_MAX_MS = Number(process.env.MONITOR_MAX_MS || 300000);

async function cicloMonitor(opciones) {
  // Sin este candado, un ciclo lento (router que no contesta) se solaparía con
  // el del minuto siguiente y multiplicaría las lecturas al router.
  if (monitorCorriendo) {
    const lleva = monitorInicio ? Date.now() - monitorInicio : 0;
    if (lleva > MONITOR_MAX_MS) {
      console.warn(
        `[MONITOR] el ciclo anterior lleva ${Math.round(lleva / 1000)} s colgado; ` +
          'libero el candado y arranco uno nuevo'
      );
    } else {
      console.log('[MONITOR] el ciclo anterior sigue en curso, se salta este minuto');
      return { saltado: true, enCursoMs: lleva };
    }
  }
  monitorCorriendo = true;
  monitorInicio = Date.now();
  const t0 = Date.now();
  try {
    let messaging = null;
    try { messaging = admin.messaging(); } catch (e) { messaging = null; }

    const r = await monitor.ejecutarMonitor(
      Object.assign(
        {
          db,
          messaging,
          rest: (host, usuario, clave, path, method, body, timeoutMs) =>
            mikrotikRest(host, usuario, clave, path, method || 'GET', body, timeoutMs),
        },
        opciones || {}
      )
    );

    const detalle = (r.resultados || [])
      .map((x) => {
        if (x.omitido) return `${x.uid}: omitido (${x.omitido})`;
        if (!x.alcanzable) return `${x.uid}: router no responde`;
        return `${x.uid}: ${x.salud} · ${x.resumen} · avisos=${x.avisos}`;
      })
      .join(' | ');
    console.log(
      `[MONITOR] ${r.operadores} operador(es) · alcanzables=${r.alcanzables} ` +
        `inalcanzables=${r.inalcanzables} · alertas=${r.alertas} avisos=${r.avisos} ` +
        `(${Date.now() - t0} ms)${detalle ? '\n          ' + detalle : ''}`
    );
    return r;
  } catch (e) {
    console.error('[MONITOR] error en el ciclo:', e.message);
    return { error: e.message };
  } finally {
    monitorCorriendo = false;
    monitorInicio = 0;
  }
}

cron.schedule('* * * * *', () => {
  cicloMonitor().catch(() => {});
});

// ── Endpoint manual del monitor (botón "Probar ahora" del panel) ─────────
// GET http://5.161.88.42:3000/monitor/mikrotik?apikey=starkgo_admin_2025
//     &uid=UID_DEL_OPERADOR   (opcional: solo ese operador)
//     &avisar=0               (opcional: refresca el panel sin mandar push)
// Sirve para comprobar el túnel en el momento, sin esperar al minuto.
app.get('/monitor/mikrotik', async (req, res) => {
  const { apikey, uid, avisar } = req.query;
  if (apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  const opciones = { forzar: true, avisar: avisar !== '0' && avisar !== 'false' };
  if (uid) opciones.soloUid = String(uid);
  const r = await cicloMonitor(opciones);
  res.json({ ok: !r.error, resultado: r });
});

// ── Endpoint manual para probar desde navegador/Postman ─────────
// GET http://5.161.88.42:3000/consumo/manual?apikey=starkgo_admin_2025
app.get('/consumo/manual', async (req, res) => {
  const { apikey } = req.query;
  if (apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  try {
    await ejecutarTrackingConsumo();
    res.json({ ok: true, ejecutado: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Endpoint para ver consumo de un cliente específico ───────────
// GET http://5.161.88.42:3000/consumo/cliente?clienteId=XXX&mes=2025-07&apikey=starkgo_admin_2025
app.get('/consumo/cliente', async (req, res) => {
  const { clienteId, mes, apikey } = req.query;
  if (apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  if (!clienteId) return res.status(400).json({ error: 'Falta clienteId' });
  try {
    const ahora  = new Date();
    const mesKey = mes || obtenerMesKeyCiclo(ahora); // ← FIX: usa ciclo, no mes calendario
    const snap   = await db.collection('consumo_mensual').doc(`${clienteId}_${mesKey}`).get();
    if (!snap.exists) return res.json({ clienteId, mes: mesKey, sin_datos: true });
    const data = snap.data();
    const upGB   = ((data.totalUpBytes   || 0) / 1e9).toFixed(3);
    const downGB = ((data.totalDownBytes || 0) / 1e9).toFixed(3);
    res.json({ ...data, totalUpGB: upGB, totalDownGB: downGB });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Endpoint para ver resumen de consumo de todos los clientes ───
// GET http://5.161.88.42:3000/consumo/resumen?uid=XXX&mes=2025-07&apikey=starkgo_admin_2025
app.get('/consumo/resumen', async (req, res) => {
  const { uid, mes, apikey } = req.query;
  if (apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  if (!uid) return res.status(400).json({ error: 'Falta uid' });
  try {
    const ahora  = new Date();
    const mesKey = mes || obtenerMesKeyCiclo(ahora); // ← FIX: usa ciclo, no mes calendario
    const snap   = await db.collection('consumo_mensual')
      .where('propietarioUid', '==', uid)
      .where('mes', '==', mesKey)
      .get();
    const clientes = snap.docs.map(d => {
      const data = d.data();
      return {
        clienteId:   data.clienteId,
        nombre:      data.nombre,
        ip:          data.ip,
        upGB:        ((data.totalUpBytes   || 0) / 1e9).toFixed(3),
        downGB:      ((data.totalDownBytes || 0) / 1e9).toFixed(3),
        totalGB:     (((data.totalUpBytes || 0) + (data.totalDownBytes || 0)) / 1e9).toFixed(3),
        actualizado: data.ultimaActualizacion?.toDate?.() || null,
      };
    });
    // Ordenar de mayor a menor consumo total
    clientes.sort((a, b) => parseFloat(b.totalGB) - parseFloat(a.totalGB));
    res.json({ uid, mes: mesKey, total_clientes: clientes.length, clientes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

console.log('[CONSUMO] Sistema de tracking de consumo cargado ✅');
console.log('[CONSUMO] Ciclo de facturación: día 25');
console.log('[CONSUMO] Cron: cada 30 minutos');
console.log('[CONSUMO] Test: GET /consumo/manual?apikey=starkgo_admin_2025');

// ════════════════════════════════════════════════════════════════
//  DIAGNÓSTICO CONSUMO — Solo lectura, no modifica nada
//
//  Compara, para cada cliente, el total guardado en consumo_mensual
//  del ciclo actual contra la suma real de consumo_diario desde el
//  día 25 hasta hoy. Si coinciden, el dato está bien. Si el de
//  consumo_mensual es mucho más grande, hay datos viejos mezclados.
//
//  USO:
//  GET http://5.161.88.42:3000/consumo/diagnostico?uid=TU_UID&apikey=starkgo_admin_2025
// ════════════════════════════════════════════════════════════════

app.get('/consumo/diagnostico', async (req, res) => {
  const { uid, apikey } = req.query;
  if (apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  if (!uid) return res.status(400).json({ error: 'Falta uid' });

  try {
    const ahora = new Date();
    const mesKey = obtenerMesKeyCiclo(ahora);

    // Determinar fecha de inicio del ciclo actual (el día 25)
    let [anioCiclo, mesCiclo] = mesKey.split('-').map(Number);
    const fechaInicioCiclo = new Date(anioCiclo, mesCiclo - 1, DIA_INICIO_CICLO);

    // Traer todos los docs de consumo_mensual del ciclo actual para este uid
    const mensualSnap = await db.collection('consumo_mensual')
      .where('propietarioUid', '==', uid)
      .where('mes', '==', mesKey)
      .get();

    const resultados = [];

    for (const doc of mensualSnap.docs) {
      const data = doc.data();
      const clienteId = data.clienteId;
      const guardadoUp = data.totalUpBytes || 0;
      const guardadoDown = data.totalDownBytes || 0;
      const guardadoTotalGB = (guardadoUp + guardadoDown) / 1e9;

      // Sumar consumo_diario para este cliente desde el día 25 hasta hoy
      const diariosSnap = await db.collection('consumo_diario')
        .where('clienteId', '==', clienteId)
        .where('propietarioUid', '==', uid)
        .get();

      let realUp = 0, realDown = 0;
      const diasIncluidos = [];
      for (const d of diariosSnap.docs) {
        const dd = d.data();
        const fechaDoc = new Date(dd.fecha + 'T00:00:00');
        if (fechaDoc >= fechaInicioCiclo && fechaDoc <= ahora) {
          realUp += dd.totalUpBytes || 0;
          realDown += dd.totalDownBytes || 0;
          diasIncluidos.push(dd.fecha);
        }
      }
      const realTotalGB = (realUp + realDown) / 1e9;

      const diferenciaGB = guardadoTotalGB - realTotalGB;
      const sospechoso = diferenciaGB > 5; // más de 5GB de diferencia = sospechoso

      resultados.push({
        cliente: data.nombre,
        clienteId,
        guardado_en_mensual_GB: guardadoTotalGB.toFixed(2),
        real_suma_diaria_GB: realTotalGB.toFixed(2),
        diferencia_GB: diferenciaGB.toFixed(2),
        dias_diarios_encontrados: diasIncluidos.length,
        sospechoso,
      });
    }

    resultados.sort((a, b) => parseFloat(b.diferencia_GB) - parseFloat(a.diferencia_GB));

    res.json({
      uid,
      cicloActual: mesKey,
      fechaInicioCiclo: fechaInicioCiclo.toISOString().split('T')[0],
      hoy: ahora.toISOString().split('T')[0],
      total_clientes_revisados: resultados.length,
      clientes_sospechosos: resultados.filter(r => r.sospechoso).length,
      clientes: resultados,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

console.log('[DIAGNOSTICO] Endpoint de diagnóstico cargado — GET /consumo/diagnostico?uid=XXX&apikey=starkgo_admin_2025');


// ════════════════════════════════════════════════════════════════
//  BUSCAR CLIENTE POR NOMBRE — Solo lectura
//  Para encontrar el propietarioUid de una cuenta cuando no
//  aparece en /facturacion/status (porque no tiene activo:true).
//
//  USO:
//  GET http://5.161.88.42:3000/consumo/buscar-cliente?nombre=wilfader&apikey=starkgo_admin_2025
// ════════════════════════════════════════════════════════════════

app.get('/consumo/buscar-cliente', async (req, res) => {
  const { nombre, apikey } = req.query;
  if (apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  if (!nombre) return res.status(400).json({ error: 'Falta nombre' });
  try {
    const busq = nombre.toLowerCase().trim();
    const snap = await db.collection('clientes').get();
    const encontrados = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(c => (c.nombre || '').toLowerCase().includes(busq))
      .map(c => ({
        clienteId: c.id,
        nombre: c.nombre,
        apellido: c.apellido || '',
        ip: c.ipatn || '',
        status: c.status,
        propietarioUid: c.propietarioUid,
      }));
    res.json({ busqueda: nombre, total_encontrados: encontrados.length, clientes: encontrados });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

console.log('[BUSCAR] Endpoint de búsqueda cargado — GET /consumo/buscar-cliente?nombre=XXX&apikey=starkgo_admin_2025');


// ════════════════════════════════════════════════════════════════
//  CORREGIR CICLO — Escribe datos (una sola vez)
//
//  Recalcula consumo_mensual del ciclo actual para un uid,
//  reemplazando (no sumando) el total por la suma real de
//  consumo_diario desde el día 25 hasta hoy. Corrige la mezcla
//  de datos viejos detectada por /consumo/diagnostico.
//
//  USO (requiere confirmar=si para evitar corridas accidentales):
//  GET http://5.161.88.42:3000/consumo/corregir-ciclo?uid=XXX&apikey=starkgo_admin_2025&confirmar=si
// ════════════════════════════════════════════════════════════════

app.get('/consumo/corregir-ciclo', async (req, res) => {
  const { uid, apikey, confirmar } = req.query;
  if (apikey !== 'starkgo_admin_2025') {
    return res.status(401).json({ error: 'No autorizado' });
  }
  if (!uid) return res.status(400).json({ error: 'Falta uid' });
  if (confirmar !== 'si') {
    return res.status(400).json({ error: 'Falta confirmar=si en la URL para ejecutar la corrección' });
  }

  try {
    const ahora = new Date();
    const mesKey = obtenerMesKeyCiclo(ahora);
    let [anioCiclo, mesCiclo] = mesKey.split('-').map(Number);
    const fechaInicioCiclo = new Date(anioCiclo, mesCiclo - 1, DIA_INICIO_CICLO);

    const mensualSnap = await db.collection('consumo_mensual')
      .where('propietarioUid', '==', uid)
      .where('mes', '==', mesKey)
      .get();

    const corregidos = [];
    let batch = db.batch();
    let opsEnBatch = 0;

    for (const doc of mensualSnap.docs) {
      const data = doc.data();
      const clienteId = data.clienteId;
      const guardadoTotalGB = ((data.totalUpBytes || 0) + (data.totalDownBytes || 0)) / 1e9;

      const diariosSnap = await db.collection('consumo_diario')
        .where('clienteId', '==', clienteId)
        .where('propietarioUid', '==', uid)
        .get();

      let realUp = 0, realDown = 0;
      for (const d of diariosSnap.docs) {
        const dd = d.data();
        const fechaDoc = new Date(dd.fecha + 'T00:00:00');
        if (fechaDoc >= fechaInicioCiclo && fechaDoc <= ahora) {
          realUp += dd.totalUpBytes || 0;
          realDown += dd.totalDownBytes || 0;
        }
      }
      const realTotalGB = (realUp + realDown) / 1e9;

      batch.set(doc.ref, {
        totalUpBytes: realUp,
        totalDownBytes: realDown,
        ultimaActualizacion: admin.firestore.Timestamp.now(),
        corregidoDesdeGB: guardadoTotalGB.toFixed(2),
      }, { merge: true });
      opsEnBatch++;

      corregidos.push({
        cliente: data.nombre,
        clienteId,
        antes_GB: guardadoTotalGB.toFixed(2),
        despues_GB: realTotalGB.toFixed(2),
      });

      if (opsEnBatch >= 400) {
        await batch.commit();
        batch = db.batch();
        opsEnBatch = 0;
      }
    }

    if (opsEnBatch > 0) await batch.commit();

    res.json({
      uid,
      cicloActual: mesKey,
      total_corregidos: corregidos.length,
      clientes: corregidos,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

console.log('[CORREGIR] Endpoint de corrección cargado — GET /consumo/corregir-ciclo?uid=XXX&apikey=starkgo_admin_2025&confirmar=si');

// ════════════════════════════════════════════════════════════════
//  ADMIN — Eliminar un operador por COMPLETO (cuenta + sus datos)
//
//  POST /admin/eliminar-operador
//    body: { uid: "<uid del operador>", confirmar: true }
//    header: Authorization: Bearer <idToken del DUEÑO de la app>
//
//  Sólo puede llamarlo el dueño (el documento `user/{su-uid}` con
//  `admin === true`) y nunca sobre su propia cuenta. Borra, en este
//  orden:
//    1. Todos los datos del operador en Firestore: por el campo
//       `propietarioUid`, por el campo `uid` y por id de documento
//       (config_mikrotik, vpn_config, velocidades, ... + subcolecciones).
//    2. El portal del VPS que subió con su apikey (`portal_vps/<apikey>`).
//    3. Su perfil `user/{uid}` (con subcolecciones, ej. `bienvenida`).
//    4. Su cuenta de Firebase Authentication (admin.auth().deleteUser).
//
//  Es IDEMPOTENTE: si algo falla se puede volver a llamar. Si la cuenta
//  de Authentication ya no existe, no es error. Cuando termina devuelve
//  un resumen de cuántos documentos borró de cada colección.
// ════════════════════════════════════════════════════════════════

// Colecciones cuyo ID DE DOCUMENTO es el uid del operador.
const COL_DOC_ID_ES_UID = [
  'config_mikrotik',
  'configuracion_local',
  'vpn_config',
  'config_empresa',
  'velocidades',
  'hotspot_design',
  'hotspot_snapshots',
  'usuarios',
  'dispositivos',
];

// Colecciones con el campo `propietarioUid` = uid del operador.
const COL_CON_PROPIETARIO = [
  'clientes',
  'planes',
  'equipos',
  'starlinks',
  'starlink_clientes_pago',
  'finanzas',
  'reportepago',
  'pppoe_clientes',
  'sectoriales',
  'fichas_vauches',
  'planes_precio',
  'consumo_mensual',
  'consumo_diario',
  'consumo_snapshots',
  'wg_peers',
];

// Colecciones con el campo `uid` = uid del operador (integraciones).
const COL_CON_UID = ['whatsapp_instances'];

// Borra TODOS los documentos que cumplen `campo == valor`, en lotes de
// 400 (límite de Firestore por batch). Devuelve cuántos borró.
async function borrarPorCampo(coleccion, campo, valor) {
  let total = 0;
  for (;;) {
    const snap = await db
      .collection(coleccion)
      .where(campo, '==', valor)
      .limit(400)
      .get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    total += snap.docs.length;
    if (snap.docs.length < 400) break;
  }
  return total;
}

app.post('/admin/eliminar-operador', verificarTokenUsuario, async (req, res) => {
  const body = req.body || {};
  const uid = String(body.uid || req.query.uid || '').trim();
  const solicitante = (req.user || {}).uid;

  if (!uid) return res.status(400).json({ error: 'Falta: uid' });
  // Guarda contra un dedazo en el uid: hay que confirmar explícitamente.
  if (body.confirmar !== true) {
    return res.status(400).json({ error: 'Falta confirmar: true' });
  }
  if (!solicitante) return res.status(401).json({ error: 'No autorizado' });
  if (solicitante === uid) {
    return res.status(400).json({ error: 'No podés eliminar tu propia cuenta' });
  }

  const resumen = {};
  const errores = [];

  try {
    // ── 1. Sólo el DUEÑO de la app puede eliminar operadores ──
    const yo = await db.collection('user').doc(solicitante).get();
    if (!yo.exists || (yo.data() || {}).admin !== true) {
      return res.status(403).json({ error: 'Sólo el administrador puede eliminar operadores' });
    }

    const opRef = db.collection('user').doc(uid);
    const opSnap = await opRef.get();
    if (!opSnap.exists) {
      // Sin perfil: puede ser un reintento. Igual se limpia lo que quede y
      // se borra la cuenta de Authentication si todavía existe.
      console.log(`[ADMIN-DEL] ${uid} sin perfil en user/ — se limpia igual`);
    }

    // La apikey del VPS se lee ANTES de borrar `config_mikrotik`, porque
    // el documento del portal se llama justamente así.
    let vpsApiKey = '';
    try {
      const cfg = await db.collection('config_mikrotik').doc(uid).get();
      if (cfg.exists) vpsApiKey = String((cfg.data() || {}).vpsApiKey || '').trim();
    } catch (e) {
      console.error(`[ADMIN-DEL] config_mikrotik/${uid}:`, e.message);
    }

    // ── 2. Datos del operador (Firestore) ──
    // Se borra TODO lo que se pueda: un error en una colección NO frena el
    // resto, se anota y se sigue (así un documento raro no deja al
    // operador vivo en la app).
    for (const col of COL_CON_PROPIETARIO) {
      try {
        const n = await borrarPorCampo(col, 'propietarioUid', uid);
        if (n > 0) resumen[col] = n;
      } catch (e) {
        errores.push(`${col}: ${e.message}`);
        console.error(`[ADMIN-DEL] ${col}:`, e.message);
      }
    }

    for (const col of COL_CON_UID) {
      try {
        const n = await borrarPorCampo(col, 'uid', uid);
        if (n > 0) resumen[col] = n;
      } catch (e) {
        errores.push(`${col}: ${e.message}`);
        console.error(`[ADMIN-DEL] ${col}:`, e.message);
      }
    }

    for (const col of COL_DOC_ID_ES_UID) {
      try {
        const ref = db.collection(col).doc(uid);
        const snap = await ref.get();
        if (!snap.exists) continue;
        // recursiveDelete también limpia subcolecciones (ej. dispositivos/equipos).
        await db.recursiveDelete(ref);
        resumen[col] = (resumen[col] || 0) + 1;
      } catch (e) {
        errores.push(`${col}: ${e.message}`);
        console.error(`[ADMIN-DEL] ${col}/${uid}:`, e.message);
      }
    }

    // Portal que el operador subió al VPS con su apikey.
    if (vpsApiKey) {
      try {
        await db.collection('portal_vps').doc(vpsApiKey).delete();
        resumen.portal_vps = 1;
      } catch (e) {
        errores.push(`portal_vps: ${e.message}`);
        console.error(`[ADMIN-DEL] portal_vps/${vpsApiKey}:`, e.message);
      }
    }

    // ── 3. Perfil `user/{uid}` (con subcolecciones, ej. `bienvenida`) ──
    // Este SÍ es obligatorio: sin borrar el perfil, el operador seguiría
    // apareciendo en la lista de operadores.
    if (opSnap.exists) {
      await db.recursiveDelete(opRef);
      resumen.user = 1;
    }

    // ── 4. Cuenta de Firebase Authentication ──
    let authBorrado = true;
    let authError = '';
    try {
      await admin.auth().deleteUser(uid);
    } catch (e) {
      if (e.code === 'auth/user-not-found') {
        // Ya no existía (reintento o borrada a mano): la cuenta está fuera.
        console.log(`[ADMIN-DEL] ${uid} ya no existía en Authentication`);
      } else {
        authBorrado = false;
        authError = e.message;
        console.error(`[ADMIN-DEL] Authentication ${uid}:`, e.message);
      }
    }

    if (!authBorrado) {
      return res.status(500).json({
        error: `Se borraron los datos, pero la cuenta de Authentication no se pudo eliminar (${authError}). Volvé a intentar.`,
        uid,
        resumen,
        errores,
      });
    }

    console.log(`[ADMIN-DEL] ✅ ${solicitante} eliminó a ${uid} → ${JSON.stringify(resumen)}`);
    res.json({ ok: true, uid, auth: true, resumen, errores });
  } catch (e) {
    console.error('[ADMIN-DEL] Error:', e);
    return res.status(500).json({ error: e.message, uid, resumen, errores });
  }
});

// ── Conciliación automática de ePayco (segundo plano) ──
// ePayco NO siempre avisa: si el cliente cierra el WebView, si el webhook se
// pierde o si en el panel de ePayco se "actualiza" / "remueve" una transacción,
// la app se quedaría con el estado viejo. Esta pasada revisa las órdenes
// RECIENTES que tengan `refPayco` y:
//   · pendientes / creadas → las ACTIVA si ePayco ya las acreditó
//     (`activarMembresia` es idempotente: el mismo cobro no extiende dos veces);
//   · PAGADAS → las marca REVERSADO si ePayco las reversó / anuló.
// Acotada a propósito: pocas órdenes por vuelta, sólo de los últimos días y con
// un candado para que no se pisen dos pasadas.
let conciliandoEpayco = false;
async function conciliarEpayco({ limite = 20, dias = 10 } = {}) {
  const resumen = { revisadas: 0, activados: 0, reversados: 0, sinRef: 0 };
  if (conciliandoEpayco) return resumen;
  conciliandoEpayco = true;
  try {
    const cfg = await refrescarConfigEpayco();
    const desde = Date.now() - dias * 24 * 3600 * 1000;
    const snap = await db.collection('epayco_ordenes').limit(300).get();
    const ordenes = snap.docs
      .filter((d) => {
        if (d.id.startsWith('pago_')) return false; // espejo de idempotencia
        const o = d.data() || {};
        // Sólo órdenes reales (con dueño y plan): hay documentos sueltos que se
        // escriben como auditoría cuando ePayco no manda la factura.
        if (!o.uid || !o.planId) return false;
        if (String(o.estado || '').toUpperCase() === 'REVERSADO') return false;
        const t = fechaAMs(o.creadoEn) || fechaAMs(o.actualizadoEn);
        return t === 0 || t >= desde;
      })
      .sort(
        (a, b) =>
          (fechaAMs(b.data().actualizadoEn) || fechaAMs(b.data().creadoEn)) -
          (fechaAMs(a.data().actualizadoEn) || fechaAMs(a.data().creadoEn))
      )
      .slice(0, limite);

    for (const d of ordenes) {
      const o = d.data() || {};
      const factura = d.id;
      const refPayco = String(o.refPayco || '').trim();
      if (!refPayco) {
        resumen.sinRef++;
        continue;
      }
      resumen.revisadas++;
      let det = null;
      try {
        det = await epaycoConsultarEstado(refPayco);
      } catch (e) {
        continue; // sin respuesta: se reintenta en la próxima vuelta
      }
      if (!det) continue;
      const estadoAntes = String(o.estado || '').toUpperCase();

      if (det.ok && estadoAntes !== 'PAGADO') {
        const fecha = await epaycoActivarTransaccion(
          {
            x_id_invoice: factura,
            x_extra3: factura,
            x_ref_payco: refPayco,
            x_cod_response: det.codigo || '1',
            x_transaction_id: det.transaccionId || '',
            x_amount: det.monto || '',
            x_currency_code: det.moneda || '',
          },
          cfg,
          'conciliacion-auto'
        );
        if (fecha || o.activado === true) {
          await db
            .collection('epayco_ordenes')
            .doc(factura)
            .set(
              {
                activado: true,
                activadoEn: admin.firestore.Timestamp.now(),
                activadoPor: 'conciliacion-auto',
              },
              { merge: true }
            );
        }
        if (fecha) resumen.activados++;
        continue;
      }

      if (!det.ok && estadoAntes === 'PAGADO') {
        const vig = await epaycoRevisarVigencia(factura, o, cfg, 0);
        if (vig === 'reversado') resumen.reversados++;
      }
    }

    if (resumen.activados || resumen.reversados || resumen.sinRef) {
      console.log(
        `[EPAYCO] Conciliación automática → revisadas=${resumen.revisadas} ` +
          `activados=${resumen.activados} reversados=${resumen.reversados} ` +
          `sinRefPayco=${resumen.sinRef}`
      );
    }
  } finally {
    conciliandoEpayco = false;
  }
  return resumen;
}

console.log('[ADMIN] Endpoint cargado — POST /admin/eliminar-operador (borra cuenta + todos sus datos)');

// ⏱️ Conciliación periódica de ePayco (cada 15 min por defecto).
//   · Se puede cambiar con `EPAYCO_CONCILIA_MIN` (mínimo 5).
//   · Se puede apagar desde `config_pagos/epayco.conciliarAuto = false`.
{
  const cada = Math.max(5, Number(process.env.EPAYCO_CONCILIA_MIN || 15)) * 60 * 1000;
  const activo = process.env.EPAYCO_CONCILIAR_AUTO === undefined
    ? true
    : aBool(process.env.EPAYCO_CONCILIAR_AUTO);
  if (activo) {
    // Se espera 90 s para no competir con el arranque del servidor.
    setTimeout(() => {
      const pasada = () =>
        refrescarConfigEpayco()
          .then((cfg) => (cfg && cfg.conciliarAuto === false ? null : conciliarEpayco()))
          .catch((e) => console.warn('[EPAYCO] Conciliación:', e.message));
      pasada();
      const t = setInterval(pasada, cada);
      if (t.unref) t.unref();
      console.log(`[EPAYCO] Conciliación automática activa cada ${cada / 60000} min`);
    }, 90 * 1000).unref?.();
  }
}

app.listen(3000, () => console.log('StarkGo API puerto 3000 v2.8 - lista'));

// ════════════════════════════════════════════════════════════════
//  MIKROFICHAS — Perfiles (Planes), Fichas y Dashboard
// ════════════════════════════════════════════════════════════════

// ── Llamada REST al router (RouterOS /rest) ─────────────────────────────
// Intenta HTTPS 443 y, si no hay respuesta, HTTP 80: el router puede tener
// habilitado `www-ssl` (443, necesita certificado), `www` (80) o los dos. La
// guía de la app habilita `www` (80), así que sin este fallback el VPS tiraba
// error aunque el túnel estuviera perfecto.
// Si tampoco responde por 80, **rechaza** (igual que antes), así los endpoints
// que la usan conservan su manejo de error.
function mikrotikRest(host, usuario, clave, path, method, body, timeoutMs) {
  const auth = Buffer.from(`${usuario}:${clave}`).toString('base64');
  const payload = body ? JSON.stringify(body) : null;
  // El monitor 24/7 le pasa un timeout corto al "¿está vivo?" para que los
  // operadores con el túnel caído no frenen el ciclo; el resto usa 10 s.
  const espera = Number(timeoutMs) > 0 ? Number(timeoutMs) : 10000;

  const intento = (puerto) => new Promise((resolve, reject) => {
    const transporte = puerto === 443 ? https : http;
    const req = transporte.request({
      hostname: host, port: puerto, path, method,
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      rejectUnauthorized: false, // certificado autofirmado del MikroTik
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    // Sin timeout, un puerto que no contesta dejaba la promesa colgada.
    req.setTimeout(espera, () => req.destroy(new Error(`timeout en ${host}:${puerto}`)));
    if (payload) req.write(payload);
    req.end();
  });

  return intento(443).catch((e443) => {
    console.log(`[MIKROTIK] ${host}:443 no respondió (${e443.message}) → probando :80`);
    return intento(80);
  });
}

// ── IP con la que el VPS habla con el MikroTik (REST /api) ──────────────
// IMPORTANTE: el VPS NO está en la red del usuario. Al router SOLO llega por el
// túnel WireGuard, en la IP que la app registró como
// `config_mikrotik.mikrotikTunelIp` (10.50.50.Y). Si se usa la IP local
// (10.10.15.1, 192.168.1.1…) el REST nunca responde y la app muestra
// "No pude leer los equipos del MikroTik" (y fallan el tracking de consumo,
// los perfiles, las fichas y el dashboard).
// Si la empresa todavía no tiene túnel, se usa la IP local (modo viejo).
function ipMikrotikParaVps(cfg) {
  const tunel = String((cfg && cfg.mikrotikTunelIp) || '').trim();
  if (tunel) return tunel;
  return String((cfg && cfg.mikrotikIp) || '').trim();
}

async function obtenerConfigDesdeApikey(apikey) {
  const snap = await db.collection('config_mikrotik').where('vpsApiKey', '==', apikey).limit(1).get();
  if (snap.empty) return null;
  const cfg = { id: snap.docs[0].id, ...snap.docs[0].data() };
  // Se normaliza ACÁ, en un solo lugar: así TODOS los endpoints que llaman al
  // router con `cfg.mikrotikIp` (leases, perfiles, fichas, dashboard…) lo hacen
  // por la IP del túnel. La IP local queda guardada en `mikrotikIpLocal` por si
  // algún día hace falta mostrarla.
  cfg.mikrotikIpLocal = String(cfg.mikrotikIp || '').trim();
  const hostVps = ipMikrotikParaVps(cfg);
  if (hostVps) cfg.mikrotikIp = hostVps;
  return cfg;
}

function segundosDesdeDuracion(dias, horas, minutos, segundos) {
  return (Number(dias)||0)*86400 + (Number(horas)||0)*3600 + (Number(minutos)||0)*60 + (Number(segundos)||0);
}

// Convierte segundos a formato de tiempo de RouterOS ("1h", "1d2h3m4s").
function segundosATimeRos(totalSegundos) {
  const t = Math.max(0, Math.floor(Number(totalSegundos) || 0));
  const d = Math.floor(t / 86400);
  const h = Math.floor((t % 86400) / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const partes = [];
  if (d) partes.push(`${d}d`);
  if (h) partes.push(`${h}h`);
  if (m) partes.push(`${m}m`);
  if (s) partes.push(`${s}s`);
  return partes.length ? partes.join('') : '0s';
}

// Normaliza cualquier duración ("3600", "1h", "01:00:00") a formato RouterOS.
function normalizarTiempoRos(valor) {
  if (valor === null || valor === undefined) return null;
  const v = String(valor).trim();
  if (v === '') return null;
  if (/^\d+$/.test(v)) return segundosATimeRos(parseInt(v, 10));
  return v;
}

function generarCodigoFicha(longitud = 6) {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sin 0/O/1/I
  let code = '';
  for (let i = 0; i < longitud; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

// Igual que generarCodigoFicha() pero **sin repetir**: `existentes` trae los
// códigos que ya están en uso (los usuarios del router + las fichas guardadas)
// y se le van sumando los que se generan en este lote.
// RouterOS NO rechaza dos usuarios con el mismo nombre, así que la única forma
// de no dejar pines duplicados es chequear acá antes de crear.
function generarCodigoFichaUnico(existentes, longitud = 6) {
  for (let intento = 0; intento < 60; intento++) {
    const codigo = generarCodigoFicha(longitud);
    if (!existentes.has(codigo.toLowerCase())) {
      existentes.add(codigo.toLowerCase());
      return codigo;
    }
  }
  // Último recurso (60 choques seguidos): código con marca de tiempo.
  const codigo = `SG${Date.now().toString(36).slice(-5)}`;
  existentes.add(codigo.toLowerCase());
  return codigo;
}

function crearHotspotUserMikroTik(host, usuario, clave, login, pass, perfil, limitUptime) {
  const body = { name: login, password: pass, profile: perfil };
  // 'limit-uptime' es el TIEMPO TOTAL acumulado permitido para la ficha.
  // Sin esto, la ficha nunca "se acaba" (el session-timeout del perfil solo
  // limita cada sesión y se reinicia al volver a entrar).
  if (limitUptime && limitUptime !== '0s') body['limit-uptime'] = limitUptime;
  return mikrotikRest(host, usuario, clave, '/rest/ip/hotspot/user', 'PUT', body);
}

// ════════════════════════════════════════════════════════════════
//  DHCP LEASES — ver y marcar las IPs que el MikroTik le da a las antenas
//
//  Flujo real del operador: conecta la antena → el MikroTik le asigna una IP →
//  necesita ESA IP para registrar el cliente (campo `ipatn`). Antes había que
//  entrar a WinBox a verla.
//
//  "Marcar" deja el lease:
//    · ESTÁTICO (la antena conserva la IP, el DHCP no se la cambia),
//    · con comentario `StarkGo <cliente>`,
//    · y la IP en la address-list `starkgo` (para reglas propias).
//  Se intenta por REST (instantáneo); si el REST no está disponible, el VPS
//  encola la acción `marcarLease` y el router lo aplica en el próximo ciclo.
// ════════════════════════════════════════════════════════════════

// GET /mikrotik/leases?apikey=… → leases del DHCP del router
app.get('/mikrotik/leases', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
    // El VPS llega al router por el TÚNEL (10.50.50.Y): `cfg.mikrotikIp` ya
    // viene normalizado por obtenerConfigDesdeApikey.
    const host = cfg.mikrotikIp;
    const r = await mikrotikRest(
      host, cfg.mikrotikUser, cfg.mikrotikPass,
      '/rest/ip/dhcp-server/lease', 'GET'
    );
    if (r.status >= 400) {
      return res.status(502).json({
        error: `El MikroTik (${host}) respondió ${r.status}`,
        detalle: typeof r.body === 'string' ? r.body.slice(0, 200) : r.body,
        pista:
          `El VPS habla con el router por el túnel: ${host}. Revisá: ` +
          '(1) que el túnel esté arriba (en el VPS: wg show wg0 con handshake), ' +
          '(2) que el servicio www (80) o www-ssl (443) esté habilitado en el ' +
          'router y permita 10.50.50.0/24, y (3) la regla de firewall del ' +
          'MikroTik que acepta in-interface=wg1.',
      });
    }
    const leases = (Array.isArray(r.body) ? r.body : []).map((l) => ({
      id: l['.id'] || null,
      ip: l.address || '',
      mac: l['mac-address'] || '',
      nombre: l['host-name'] || '',
      comentario: l.comment || '',
      dinamica: l.dynamic === true || l.dynamic === 'true',
      estado: l.status || '',
      servidor: l.server || '',
      caduca: l['expires-after'] || '',
      visto: l['last-seen'] || '',
    }));
    res.json({ ok: true, fuente: 'vps (rest)', total: leases.length, leases });
  } catch (e) {
    console.error('[LEASES] Error leyendo leases:', e.message);
    res.status(502).json({ error: `No pude leer los leases: ${e.message}` });
  }
});

// POST /mikrotik/lease/marcar  { apikey, ip, nombre }
// Deja el lease ESTÁTICO + comentado + en la address-list `starkgo`.
// (Lo llama el botón "Marcar StarkGo" y también el alta de cliente, solo.)
app.post('/mikrotik/lease/marcar', async (req, res) => {
  const { apikey, ip, nombre } = req.body || {};
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  const ipOk = _rosIp(ip);
  if (!ipOk) return res.status(400).json({ error: 'Falta la IP (o no es válida)' });
  const quien = _ros(nombre, 40) || 'cliente';

  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });

    // (1) ¿Existe un lease (DHCP) para esa IP?
    const busca = await mikrotikRest(
      cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass,
      `/rest/ip/dhcp-server/lease?address=${encodeURIComponent(ipOk)}`, 'GET'
    );
    const lease = Array.isArray(busca.body) && busca.body[0] ? busca.body[0] : null;
    if (!lease) {
      // IP fija (fuera del DHCP): igual queda marcada en la address-list.
      encolar(apikey, { accion: 'marcarLease', ip: ipOk, nombre: quien });
      return res.json({
        ok: true,
        via: 'cola',
        ip: ipOk,
        motivo: 'Esa IP no está en los leases del DHCP: la marqué en la lista `starkgo`.',
      });
    }

    const id = String(lease['.id'] || '');
    const eraDinamica = lease.dynamic === true || lease.dynamic === 'true';

    // (2) Si es dinámica → ESTÁTICA (así la antena conserva esa IP).
    let estaticaOk = !eraDinamica;
    if (eraDinamica && id) {
      const mk = await mikrotikRest(
        cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass,
        '/rest/ip/dhcp-server/lease/make-static', 'POST', { '.id': id }
      );
      estaticaOk = mk.status < 400;
      if (!estaticaOk) {
        console.warn('[LEASES] make-static:', mk.status, JSON.stringify(mk.body).slice(0, 150));
      }
    }

    // (3) Comentario identificable (sólo editable si ya quedó estática).
    const comentario = `StarkGo ${quien}`;
    let comentarioOk = false;
    if (estaticaOk && id) {
      const patch = await mikrotikRest(
        cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass,
        `/rest/ip/dhcp-server/lease/${id}`, 'PATCH', { comment: comentario }
      );
      comentarioOk = patch.status < 400;
    }

    // (4) Address-list `starkgo` (para las reglas propias del operador).
    let listaOk = false;
    try {
      const ya = await mikrotikRest(
        cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass,
        `/rest/ip/firewall/address-list?list=starkgo&address=${encodeURIComponent(ipOk)}`, 'GET'
      );
      if (Array.isArray(ya.body) && ya.body.length > 0) {
        listaOk = true;
      } else {
        const add = await mikrotikRest(
          cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass,
          '/rest/ip/firewall/address-list', 'PUT',
          { list: 'starkgo', address: ipOk, comment: comentario }
        );
        listaOk = add.status < 400;
      }
    } catch (e) {
      console.warn('[LEASES] address-list:', e.message);
    }

    // Si el REST no pudo dejarlo estático/comentado, encolamos el script.
    const encolado = !estaticaOk || !comentarioOk;
    if (encolado) encolar(apikey, { accion: 'marcarLease', ip: ipOk, nombre: quien });

    console.log(
      `[LEASES] Marcar ${ipOk} (${quien}) → estatica=${estaticaOk} ` +
        `comentario=${comentarioOk} lista=${listaOk} encolado=${encolado}`
    );
    res.json({
      ok: estaticaOk || comentarioOk || listaOk,
      via: 'rest',
      ip: ipOk,
      eraDinamica,
      estatica: estaticaOk,
      comentario: comentarioOk ? comentario : null,
      addressList: listaOk,
      encolado,
    });
  } catch (e) {
    console.error('[LEASES] marcar:', e.message);
    // Último recurso: la cola (el router lo aplica en el próximo ciclo).
    encolar(apikey, { accion: 'marcarLease', ip: ipOk, nombre: quien });
    res.json({ ok: true, via: 'cola', error: e.message });
  }
});

// ── PERFILES (Planes) ──────────────────────────────────────────

app.get('/hotspot/perfiles', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
    const r = await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, '/rest/ip/hotspot/user/profile', 'GET');
    const perfiles = Array.isArray(r.body) ? r.body : [];

    const preciosSnap = await db.collection('planes_precio').where('propietarioUid', '==', cfg.propietarioUid).get();
    const mapaPrecios = {};
    preciosSnap.docs.forEach(d => { mapaPrecios[d.data().nombrePerfil] = d.data().precio; });

    res.json({
      perfiles: perfiles
        .filter(p => p.name !== 'default')
        .map(p => ({
          id: p['.id'],
          nombre: p.name,
          rateLimit: p['rate-limit'] || '',
          sessionTimeout: p['session-timeout'] || '0s',
          sharedUsers: p['shared-users'] || '1',
          precio: mapaPrecios[p.name] || 0,
        })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/hotspot/perfiles', async (req, res) => {
  const { apikey, nombre, precio, usuariosCompartidos, velUpl, velDow, dias, horas, minutos, segundos } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  if (!nombre || /\s/.test(nombre)) return res.status(400).json({ error: 'Nombre sin espacios requerido' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
    const sessionTimeout = segundosDesdeDuracion(dias, horas, minutos, segundos);
    const body = {
      name: nombre,
      'rate-limit': `${velUpl}/${velDow}`,
      'shared-users': String(usuariosCompartidos || 1),
      'session-timeout': normalizarTiempoRos(sessionTimeout) || '0s',
    };
    const existente = await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, `/rest/ip/hotspot/user/profile?name=${nombre}`, 'GET');
    if (Array.isArray(existente.body) && existente.body.length > 0) {
      await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, `/rest/ip/hotspot/user/profile/${existente.body[0]['.id']}`, 'PATCH', body);
    } else {
      await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, `/rest/ip/hotspot/user/profile`, 'PUT', body);
    }
    await db.collection('planes_precio').doc(`${cfg.propietarioUid}_${nombre}`).set({
      nombrePerfil: nombre, precio: precio || 0, propietarioUid: cfg.propietarioUid,
      actualizado: admin.firestore.Timestamp.now(),
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/hotspot/perfiles/:nombre', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
    const nombre = req.params.nombre;
    const existente = await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, `/rest/ip/hotspot/user/profile?name=${nombre}`, 'GET');
    if (Array.isArray(existente.body) && existente.body.length > 0) {
      await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, `/rest/ip/hotspot/user/profile/${existente.body[0]['.id']}`, 'DELETE');
    }
    await db.collection('planes_precio').doc(`${cfg.propietarioUid}_${nombre}`).delete();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── FICHAS_VAUCHES ────────────────────────────────────────────

app.post('/hotspot/generar-fichas', async (req, res) => {
  const { apikey, perfil, cantidad, precio } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  if (!perfil || !cantidad) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });

    // ── Copiar la duración del perfil como 'limit-uptime' de cada ficha ──
    // Esto es lo que hace que la ficha se ACABE (tiempo total acumulado).
    let limitUptime = null;
    try {
      const pr = await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass,
        `/rest/ip/hotspot/user/profile?name=${encodeURIComponent(perfil)}`, 'GET');
      const prof = Array.isArray(pr.body) && pr.body[0] ? pr.body[0] : null;
      if (prof) limitUptime = normalizarTiempoRos(prof['session-timeout']);
      console.log(`[FICHAS] perfil=${perfil} session-timeout=${prof ? prof['session-timeout'] : 'NO ENCONTRADO'} -> limit-uptime=${limitUptime}`);
    } catch (e) {
      console.error('[FICHAS] No se pudo leer el perfil:', e.message);
    }

    // ── Códigos que NO existan ya ────────────────────────────────────────
    // RouterOS permite crear dos usuarios con el MISMO nombre (no da error), así
    // que si el código se repite quedan pines duplicados. Acá se leen los
    // usuarios que ya tiene el router + las fichas guardadas de esta empresa y
    // se generan códigos nuevos contra ese set.
    const existentes = new Set();
    try {
      const us = await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass,
        '/rest/ip/hotspot/user', 'GET');
      if (Array.isArray(us.body)) {
        us.body.forEach((u) => {
          const n = String(u.name || '').trim().toLowerCase();
          if (n) existentes.add(n);
        });
      }
    } catch (e) {
      console.error('[FICHAS] No pude leer los usuarios del router:', e.message);
    }
    try {
      const previas = await db.collection('fichas_vauches')
        .where('propietarioUid', '==', cfg.propietarioUid).get();
      previas.docs.forEach((d) => {
        const n = String((d.data() || {}).codigo || '').trim().toLowerCase();
        if (n) existentes.add(n);
      });
    } catch (e) {
      console.error('[FICHAS] No pude leer las fichas guardadas:', e.message);
    }
    console.log(`[FICHAS] ${existentes.size} códigos ya usados (router + Firestore)`);

    const fichas = [];
    const batch = db.batch();
    for (let i = 0; i < cantidad; i++) {
      const codigo = generarCodigoFichaUnico(existentes);
      await crearHotspotUserMikroTik(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, codigo, codigo, perfil, limitUptime);
      const ref = db.collection('fichas_vauches').doc();
      batch.set(ref, {
        codigo, perfil, precio: precio || 0,
        propietarioUid: cfg.propietarioUid,
        estado: 'sin_usar',
        generadaPdf: false,
        fechaCreacion: admin.firestore.Timestamp.now(),
      });
      fichas.push({ codigo, perfil });
    }
    await batch.commit();
    res.json({ ok: true, fichas });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/fichas/marcar-pdf', async (req, res) => {
  const { apikey, codigos } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
    const batch = db.batch();
    for (const codigo of (codigos || [])) {
      const snap = await db.collection('fichas_vauches')
        .where('codigo', '==', codigo).where('propietarioUid', '==', cfg.propietarioUid).limit(1).get();
      if (!snap.empty) batch.update(snap.docs[0].ref, { generadaPdf: true });
    }
    await batch.commit();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/fichas/listar', async (req, res) => {
  const { apikey, perfil, estado } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  const cfg = await obtenerConfigDesdeApikey(apikey);
  if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
  let q = db.collection('fichas_vauches').where('propietarioUid', '==', cfg.propietarioUid);
  if (perfil) q = q.where('perfil', '==', perfil);
  if (estado) q = q.where('estado', '==', estado);
  const snap = await q.get();
  res.json({ fichas: snap.docs.map(d => ({ id: d.id, ...d.data() })) });
});

app.delete('/fichas/:codigo', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
    const codigo = req.params.codigo;
    const buscar = await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, `/rest/ip/hotspot/user?name=${codigo}`, 'GET');
    if (Array.isArray(buscar.body) && buscar.body.length > 0) {
      await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, `/rest/ip/hotspot/user/${buscar.body[0]['.id']}`, 'DELETE');
    }
    const fichaSnap = await db.collection('fichas_vauches').where('codigo', '==', codigo).limit(1).get();
    if (!fichaSnap.empty) await fichaSnap.docs[0].ref.delete();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/fichas/sincronizar-estado', async (req, res) => {
  const { apikey } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
    const usuarios = await mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, '/rest/ip/hotspot/user', 'GET');
    const mapaUso = {};
    for (const u of (usuarios.body || [])) {
      mapaUso[u.name] = (u.uptime && u.uptime !== '0s');
    }
    const fichasSnap = await db.collection('fichas_vauches')
      .where('propietarioUid', '==', cfg.propietarioUid).where('estado', '==', 'sin_usar').get();
    const batch = db.batch();
    let actualizadas = 0;
    fichasSnap.docs.forEach(d => {
      if (mapaUso[d.data().codigo]) {
        batch.update(d.ref, { estado: 'usada', fechaUso: admin.firestore.Timestamp.now() });
        actualizadas++;
      }
    });
    await batch.commit();
    res.json({ ok: true, actualizadas });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DASHBOARD ───────────────────────────────────────────────

// POST /dashboard/reportar → lo llama el script "starkgo-dashboard-report"
// que la app genera para el MikroTik (cada 10 min). Guarda el snapshot del
// hotspot en Firestore para que el dashboard funcione incluso si el VPS no
// puede entrar al router por REST. (Antes este endpoint NO existía → el
// script del router hacía POST a un 404 y el reporte se perdía.)
app.post('/dashboard/reportar', async (req, res) => {
  const body = req.body || {};
  const valida = await validarApikey(body.apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const cfg = await obtenerConfigDesdeApikey(body.apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    await db.collection('hotspot_snapshots').doc(cfg.propietarioUid).set(
      {
        propietarioUid: cfg.propietarioUid,
        reportadoEn: admin.firestore.Timestamp.now(),
        perfiles: Array.isArray(body.perfiles) ? body.perfiles.slice(0, 200) : [],
        usuarios: Array.isArray(body.usuarios) ? body.usuarios.slice(0, 500) : [],
        activos: num(body.activos),
        ipBindings: num(body.ipBindings),
        servers: num(body.servers),
      },
      { merge: true }
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/dashboard/resumen', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });

    const fichasSnap = await db.collection('fichas_vauches').where('propietarioUid', '==', cfg.propietarioUid).get();
    const fichas = fichasSnap.docs.map(d => d.data());
    const fichasPdf = fichas.filter(f => f.generadaPdf === true);

    // 1) Datos en vivo por REST (requiere www/www-ssl habilitado en el router).
    try {
      const [servers, perfiles, usuarios, activos, ipBindings] = await Promise.all([
        mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, '/rest/ip/hotspot', 'GET'),
        mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, '/rest/ip/hotspot/user/profile', 'GET'),
        mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, '/rest/ip/hotspot/user', 'GET'),
        mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, '/rest/ip/hotspot/active', 'GET'),
        mikrotikRest(cfg.mikrotikIp, cfg.mikrotikUser, cfg.mikrotikPass, '/rest/ip/hotspot/ip-binding', 'GET'),
      ]);
      return res.json({
        fuente: 'router',
        servidoresHotspot: Array.isArray(servers.body) ? servers.body.length : 0,
        planes:            Array.isArray(perfiles.body) ? perfiles.body.filter(p => p.name !== 'default').length : 0,
        usuarios:          Array.isArray(usuarios.body) ? usuarios.body.length : 0,
        activos:           Array.isArray(activos.body) ? activos.body.length : 0,
        ipBindings:        Array.isArray(ipBindings.body) ? ipBindings.body.length : 0,
        fichas:            fichas.length,
        fichasPdf:         fichasPdf.length,
      });
    } catch (eRest) {
      console.warn(`[DASHBOARD] REST al router falló (${eRest.message}); uso el snapshot del script.`);
    }

    // 2) Fallback: último reporte que subió el propio MikroTik.
    const snap = await db.collection('hotspot_snapshots').doc(cfg.propietarioUid).get();
    if (snap.exists) {
      const d = snap.data() || {};
      const reportadoEn = d.reportadoEn && d.reportadoEn.toDate ? d.reportadoEn.toDate().toISOString() : null;
      return res.json({
        fuente: 'snapshot',
        reportadoEn,
        servidoresHotspot: Number(d.servers || 0),
        planes:            Array.isArray(d.perfiles) ? d.perfiles.filter(p => p && p.name !== 'default').length : 0,
        usuarios:          Array.isArray(d.usuarios) ? d.usuarios.length : 0,
        activos:           Number(d.activos || 0),
        ipBindings:        Number(d.ipBindings || 0),
        fichas:            fichas.length,
        fichasPdf:         fichasPdf.length,
      });
    }

    return res.status(502).json({
      error:
        'No pude leer el hotspot del MikroTik (habilitá www/www-ssl y revisá IP/usuario/clave) ' +
        'y todavía no hay ningún reporte del script del router.',
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

console.log('[MIKROFICHAS] Endpoints de perfiles, fichas y dashboard cargados ✅');

// ════════════════════════════════════════════════════════════════
//  WIREGUARD DINÁMICO — peers del VPS (hub WireGuard)
//
//  · Estado: colección Firestore `wg_peers` (doc id = PublicKey pasado a
//    base64url: '+'→'-' y '/'→'_', porque Firestore NO admite '/' en el id).
//    La clave original queda en el campo `publicKey` del documento.
//  · IPs: pool 10.50.50.2..250 asignadas automáticamente por usuario.
//  · Config local en el VPS:
//      /etc/wireguard/wg0.interface.conf  → bloque [Interface]
//      /etc/wireguard/wg0.static.conf     → peers fijos (MikroTik, PC)
//      /etc/wireguard/wg0.conf            → regenerado = interface + estáticos + dinámicos
//  · Aplicación en vivo (sin caer la interfaz): `wg syncconf`.
//
//  Setup único (una vez en el VPS):
//    POST /wg/init con un apikey válido → separa wg0.conf en interface + estáticos
//
//  NO se usan subcarpetas por cliente: cada usuario/empresa es un peer
//  con su propia IP del pool, gestionado desde Firestore.
// ════════════════════════════════════════════════════════════════

const WG_IFACE = process.env.WG_IFACE || 'wg0';
const WG_DIR = '/etc/wireguard';
const WG_INTERFACE_FILE = `${WG_DIR}/${WG_IFACE}.interface.conf`;
const WG_STATIC_FILE = `${WG_DIR}/${WG_IFACE}.static.conf`;
const WG_CONF = `${WG_DIR}/${WG_IFACE}.conf`;
const WG_POOL = process.env.WG_POOL || '10.50.50';
const WG_POOL_INICIO = 2;
const WG_POOL_FIN = 250;

function wgSh(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf8', timeout: 15000 }).trim();
  } catch (e) {
    console.error('[WG] Comando falló:', cmd, '→', e.message);
    return '';
  }
}

function wgLeer(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; }
}

function wgEscribir(p, contenido) {
  fs.writeFileSync(p, contenido);
}

function wgClaveValida(pk) {
  return /^[A-Za-z0-9+/]{43}=$/.test(pk);
}

// ══════════════════════════════════════════════════════════════════════════
//  ID SEGURO DE LOS PEERS EN FIRESTORE  (fix del HTTP 500 al registrar)
//
//  Una PublicKey de WireGuard es base64: puede contener '+' y '/'. Firestore
//  NO admite '/' en el id de un documento y tira:
//    "Value for argument "documentPath" must point to a document, but was
//     ".../...". Your path does not contain an even number of components."
//  → el alta del peer fallaba con HTTP 500.
//
//  Solución: el doc se guarda con un id "seguro" (base64url: '+' → '-',
//  '/' → '_') y la PublicKey original queda en el campo `publicKey`, que es
//  la que se usa para `wg set` y para reconstruir wg0.conf.
// ══════════════════════════════════════════════════════════════════════════
function wgDocId(publicKey) {
  return String(publicKey || '').replace(/\+/g, '-').replace(/\//g, '_');
}

// Vuelve del id seguro a la PublicKey original. Los docs viejos (claves sin
// '+' ni '/') no se ven afectados porque su id ya era la clave cruda.
function wgDocIdAPublicKey(id) {
  return String(id || '').replace(/-/g, '+').replace(/_/g, '/');
}

// PublicKey real del peer: el campo `publicKey` o, si el doc es viejo,
// reconstruida desde su id.
function wgPublicKeyDeDoc(d) {
  const p = d.data() || {};
  return String(p.publicKey || wgDocIdAPublicKey(d.id));
}

// Busca en `wg_peers` por PublicKey aceptando el id seguro (nuevo) y el id
// crudo (docs viejos). Devuelve { ref, snap } o null.
async function wgPeerPorPublicKey(publicKey) {
  const pk = String(publicKey || '');
  const ref = db.collection('wg_peers').doc(wgDocId(pk));
  const snap = await ref.get();
  if (snap.exists) return { ref, snap };
  // Doc viejo (id = PublicKey cruda, sin '/' porque Firestore no lo permite).
  if (wgDocId(pk) !== pk && !pk.includes('/')) {
    try {
      const refViejo = db.collection('wg_peers').doc(pk);
      const snapViejo = await refViejo.get();
      if (snapViejo.exists) return { ref: refViejo, snap: snapViejo };
    } catch (e) {
      console.error('[WG] Error buscando peer viejo:', e.message);
    }
  }
  return null;
}

// Busca la próxima IP libre del pool considerando Firestore + wg0.conf actual.
async function wgIpSiguienteLibre() {
  const usadas = new Set();
  const snap = await db.collection('wg_peers').get();
  snap.docs.forEach(d => {
    const ip = String(d.data().ip || '').trim();
    if (ip.startsWith(`${WG_POOL}.`)) usadas.add(ip);
  });
  // IPs de túnel reservadas para MikroTik (generadas desde la app en
  // config_mikrotik.mikrotikTunelIp / mikrotikTunelIpAsignada). Se excluyen
  // para nunca chocar.
  try {
    const cfg = await db.collection('config_mikrotik').get();
    cfg.docs.forEach(d => {
      const ip = String(
        d.data().mikrotikTunelIpAsignada || d.data().mikrotikTunelIp || ''
      ).trim();
      if (ip.startsWith(`${WG_POOL}.`)) usadas.add(ip);
    });
  } catch (e) {
    console.error('[WG] Error leyendo config_mikrotik para IPs del túnel:', e.message);
  }
  const conf = wgLeer(WG_CONF);
  for (const m of conf.matchAll(/AllowedIPs\s*=\s*([^\s,]+)/g)) {
    const ip = m[1].split('/')[0].trim();
    if (ip.startsWith(`${WG_POOL}.`)) usadas.add(ip);
  }
  for (let i = WG_POOL_INICIO; i <= WG_POOL_FIN; i++) {
    const ip = `${WG_POOL}.${i}`;
    if (!usadas.has(ip)) return ip;
  }
  return null;
}

// ¿La IP del túnel `ip` ya está tomada por OTRO peer u Otra empresa?
// Mira las 3 fuentes de verdad: peers dinámicos (wg_peers), las IPs reservadas
// por los MikroTik (config_mikrotik.mikrotikTunelIp) y el wg0.conf real.
// Excluye la propia PublicKey y el propio uid (para poder re-registrar).
async function wgIpTunelEnUso(ip, uid, publicKey) {
  try {
    const peers = await db.collection('wg_peers').get();
    for (const d of peers.docs) {
      if (wgPublicKeyDeDoc(d) === publicKey) continue;
      if (String(d.data().ip || '').trim() === ip) return true;
    }
    const cfg = await db.collection('config_mikrotik').get();
    for (const d of cfg.docs) {
      if (d.id === uid) continue;
      const ipd = String(
        d.data().mikrotikTunelIpAsignada || d.data().mikrotikTunelIp || ''
      ).trim();
      if (ipd === ip) return true;
    }
    const conf = wgLeer(WG_CONF);
    // Cada bloque [Peer] tiene su PublicKey y su AllowedIPs.
    const bloques = conf.split('[Peer]');
    for (let i = 1; i < bloques.length; i++) {
      const b = bloques[i];
      const pk = (b.match(/PublicKey\s*=\s*(\S+)/) || [])[1] || '';
      if (pk === publicKey) continue;
      const aips = (b.match(/AllowedIPs\s*=\s*(.+)/) || [])[1] || '';
      const ocupada = aips
        .split(/[,\s]+/)
        .some((a) => a.trim() === `${ip}/32`);
      if (ocupada) return true;
    }
  } catch (e) {
    console.error('[WG] Error verificando si la IP del túnel está en uso:', e.message);
  }
  return false;
}
// Sin esto, regenerar wg0.conf pisaría los peers manuales (MikroTik, PC, etc).
function wgGarantizarInit() {
  if (fs.existsSync(WG_INTERFACE_FILE) && fs.existsSync(WG_STATIC_FILE)) return;
  // Si solo existe uno (init manual a medias) NO pisar: avisá y dejá que el
  // usuario corra POST /wg/init para hacer el split completo.
  if (fs.existsSync(WG_INTERFACE_FILE) || fs.existsSync(WG_STATIC_FILE)) {
    console.warn('[WG] Init incompleto en /etc/wireguard: ejecutá POST /wg/init para separar wg0.conf.');
    return;
  }
  const conf = wgLeer(WG_CONF);
  if (!conf.includes('[Interface]')) return;
  const idx = conf.indexOf('[Peer]');
  let interfaz = (idx < 0 ? conf : conf.slice(0, idx)).trimEnd();
  const estaticos = (idx < 0 ? '' : conf.slice(idx)).trim();
  // Quita comentarios finales del bloque de interfaz (p. ej. "# PEER 1: ...").
  const lineas = interfaz.split('\n');
  while (lineas.length && lineas[lineas.length - 1].trim().startsWith('#')) {
    lineas.pop();
  }
  interfaz = lineas.join('\n').trim();
  wgEscribir(WG_INTERFACE_FILE, interfaz + '\n');
  wgEscribir(WG_STATIC_FILE, estaticos + '\n');
  console.log('[WG] wg0.conf separado en interface + estáticos (auto-init)');
}

// Aplica un peer en vivo (sin reiniciar la interfaz). Si wg0 está caída,
// se ignora: al levantarse con wg-quick lee wg0.conf (ya regenerado).
function wgAplicarPeer(pub, ip) {
  wgSh(`wg set ${WG_IFACE} peer ${pub} allowed-ips ${ip}/32`);
}

// ── Helpers para peers ESTÁTICOS (MikroTik) en wg0.static.conf ──────────────
// Quita el bloque [Peer] cuya PublicKey coincide (idempotente).
function wgEliminarEstatico(pub) {
  const contenido = wgLeer(WG_STATIC_FILE);
  if (!contenido || !contenido.includes(`PublicKey = ${pub}`)) return contenido;
  const bloques = contenido.split(/(?=\[Peer\])/);
  const restantes = bloques.filter((b) => !b.includes(`PublicKey = ${pub}`));
  return restantes.join('').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// Agrega o actualiza el bloque [Peer] del MikroTik en el archivo estático.
function wgUpsertEstatico(pub, ip, subred, nombre) {
  wgGarantizarInit();
  const base = wgEliminarEstatico(pub).replace(/\s+$/, '');
  const bloque =
    `# ${nombre || 'MikroTik'}\n` +
    `[Peer]\n` +
    `PublicKey = ${pub}\n` +
    `AllowedIPs = ${ip}/32, ${subred}\n` +
    `PersistentKeepalive = 25`;
  const finalContenido = (base ? base + '\n\n' : '') + bloque + '\n';
  wgEscribir(WG_STATIC_FILE, finalContenido);
}


// Regenera wg0.conf = interface + estáticos + peers de Firestore (persistencia).
async function wgRegenerarConf() {
  wgGarantizarInit(); // seguridad: nunca perder los peers manuales
  const interfaz = wgLeer(WG_INTERFACE_FILE).trim();
  const estaticos = wgLeer(WG_STATIC_FILE).trim();
  const dinSnap = await db.collection('wg_peers').get();
  const partes = [interfaz];
  if (estaticos) partes.push(estaticos);
  for (const d of dinSnap.docs) {
    const p = d.data();
    partes.push('');
    partes.push(`# ${p.nombre} (${p.propietarioUid})`);
    partes.push('[Peer]');
    partes.push(`PublicKey = ${wgPublicKeyDeDoc(d)}`);
    partes.push(`AllowedIPs = ${p.ip}/32`);
  }
  wgEscribir(WG_CONF, partes.join('\n').trimEnd() + '\n');
}

// ── FORWARD + NAT (lo que hacía que "el túnel esté arriba pero no cargue") ───
// ufw viene con `DEFAULT_FORWARD_POLICY="DROP"`: la interfaz puede estar arriba
// y el VPS hacer `ping` al peer (eso usa OUTPUT), pero un paquete que va de un
// peer a otro —o del túnel a internet— se descarta en FORWARD. Estas reglas son
// las que hacen que el celular llegue al MikroTik y que las subredes de antenas
// salgan a internet. Siempre con `-C` antes de `-I`/`-A`: 100 % idempotente.
function wgShOk(cmd) {
  try {
    execSync(cmd, { stdio: 'ignore', timeout: 15000 });
    return true;
  } catch (_) {
    return false;
  }
}

// Interfaz de salida (WAN): "default via 1.2.3.4 dev eth0 proto dhcp ..." → eth0
function wgWan() {
  const linea = wgSh('ip route show default');
  const m = /\bdev\s+(\S+)/.exec(linea);
  return m ? m[1] : '';
}

function wgAsegurarRegla(cadena, args) {
  if (wgShOk(`iptables -C ${cadena} ${args}`)) return false; // ya estaba
  return wgShOk(`iptables -I ${cadena} 1 ${args}`);
}

// El MASQUERADE lleva `-o <WAN>` a propósito: sin eso también NATearía el
// tráfico del propio túnel (10.50.50.0/24 → wg0) y rompería el peer→peer.
function wgAsegurarNat(red, wan) {
  if (!red || !wan) return false;
  if (wgShOk(`iptables -t nat -C POSTROUTING -s ${red} -o ${wan} -j MASQUERADE`)) return false;
  return wgShOk(`iptables -t nat -A POSTROUTING -s ${red} -o ${wan} -j MASQUERADE`);
}

// Deja reenvío + NAT listos para la red del túnel y las subredes de antenas.
// Devuelve { wan, cambios } para poder mostrarlo en el log / diag.
function wgGarantizarReenvio(subredes) {
  const wan = wgWan();
  const cambios = [];
  if (wgAsegurarRegla('FORWARD', `-i ${WG_IFACE} -j ACCEPT`)) cambios.push(`FORWARD -i ${WG_IFACE}`);
  if (wgAsegurarRegla('FORWARD', `-o ${WG_IFACE} -j ACCEPT`)) cambios.push(`FORWARD -o ${WG_IFACE}`);
  const redes = [`${WG_POOL}.0/24`, ...(subredes || [])]
    .map((r) => (r ? wgSubredValida(r) : null))
    .filter(Boolean);
  for (const red of new Set(redes)) {
    if (wgAsegurarNat(red, wan)) cambios.push(`NAT ${red} → ${wan}`);
  }
  if (cambios.length) console.log('[WG] Reenvío asegurado:', cambios.join(' · '));
  return { wan, cambios };
}


// Garantiza que el VPS pueda enrutar hacia la subred de antenas de la empresa:
//  · ip_forward = 1 (reenvío de paquetes del túnel)
//  · ruta 10.10.x.0/24 → dev wg0 (con Table=off wg-quick NO agrega rutas solas)
function wgGarantizarRutas(subred) {
  wgSh('sysctl -w net.ipv4.ip_forward=1');
  if (subred) wgSh(`ip route replace ${subred} dev ${WG_IFACE}`);
  wgGarantizarReenvio([subred]);
}

// Normaliza y valida una subred declarada por el usuario ("192.168.10.0/24").
// Devuelve la dirección de red normalizada o null si es inválida.
function wgSubredValida(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(
    String(s || '').trim()
  );
  if (!m) return null;
  const oct = [m[1], m[2], m[3], m[4]].map(Number);
  if (oct.some((o) => o > 255)) return null;
  const pref = Number(m[5]);
  if (pref < 16 || pref > 30) return null; // /24 típico; se acepta 16..30
  const mask = pref === 0 ? 0 : (0xffffffff << (32 - pref)) >>> 0;
  const ip = (((oct[0] << 24) >>> 0) + (oct[1] << 16) + (oct[2] << 8) + oct[3]) >>> 0;
  const net = (ip & mask) >>> 0;
  return (
    `${(net >>> 24) & 255}.${(net >>> 16) & 255}.${(net >>> 8) & 255}.${net & 255}` +
    `/${pref}`
  );
}

// Asigna (o devuelve) la subred de gestión/antenas del usuario.
//
//  · Si el usuario DECLARÓ su red local (config_mikrotik.subredLocal, ej.
//    "192.168.10.0/24") esa se usa como subred de antenas — así las antenas,
//    la puerta de enlace y el MikroTik coinciden con su red real. Se valida
//    que NINGUNA otra empresa la esté usando (si está tomada → error claro).
//  · Si no declaró nada, el VPS asigna una 10.10.X.0/24 libre (15..254).
//
// Devuelve { red } o { error } (nunca null a secas, para poder explicar).
async function wgAsignarSubred(uid, subredPedida) {
  const ref = db.collection('vpn_config').doc(uid);
  const existente = await ref.get();
  const actual = existente.exists ? existente.data().redAntenas || null : null;
  const deseada = wgSubredValida(subredPedida);

  // ── 1) Subred declarada por el usuario (su red local) ──
  if (deseada) {
    if (actual === deseada) {
      wgGarantizarRutas(deseada);
      return { red: deseada, declarada: true };
    }
    const snap = await db.collection('vpn_config').get();
    const ocupadaPorOtro = snap.docs.some(
      (d) => d.id !== uid && d.data().redAntenas === deseada
    );
    if (ocupadaPorOtro) {
      return {
        error:
          `La subred ${deseada} ya está en uso por otra empresa. ` +
          'Elegí otra (por ej. 192.168.20.0/24) o dejá el campo vacío para ' +
          'que el VPS te asigne una 10.10.X.0/24 libre.',
      };
    }
    // Si cambió de subred, liberamos la ruta anterior (si nadie más la usa).
    if (actual && actual !== deseada) {
      const enUso = snap.docs.some(
        (d) => d.id !== uid && d.data().redAntenas === actual
      );
      if (!enUso) wgSh(`ip route del ${actual} dev ${WG_IFACE}`);
    }
    await ref.set({ redAntenas: deseada }, { merge: true });
    wgGarantizarRutas(deseada);
    console.log(`[WG] Subred declarada por el usuario uid=${uid} → ${deseada}`);
    return { red: deseada, declarada: true };
  }

  // ── 2) Ya tenía una asignada (no declaró cambio) ──
  if (actual) {
    wgGarantizarRutas(actual);
    return { red: actual };
  }

  // ── 3) Auto: primera 10.10.X.0/24 libre ──
  const snap = await db.collection('vpn_config').get();
  const usadas = new Set();
  snap.docs.forEach((d) => {
    const s = d.data().redAntenas;
    if (s) usadas.add(s);
  });
  for (let n = 15; n <= 254; n++) {
    const subred = `10.10.${n}.0/24`;
    if (!usadas.has(subred)) {
      await ref.set({ redAntenas: subred }, { merge: true });
      wgGarantizarRutas(subred);
      console.log(`[WG] Subred asignada uid=${uid} → ${subred}`);
      return { red: subred };
    }
  }
  return { error: 'No quedan subredes de antenas disponibles.' };
}

// ── GET /wg/info — datos del servidor para autocompletar la app ──
app.get('/wg/info', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const serverPub = wgSh(`wg show ${WG_IFACE} public-key`);
    const conf = wgLeer(WG_CONF);
    const port = (conf.match(/ListenPort\s*=\s*(\d+)/) || [])[1] || '1234';
    const host = (req.headers.host || '').split(':')[0] || '5.161.88.42';
    // ── Estado del peer de ESTA cuenta (v3.0) ──────────────────────────────
    // La app compara esto con su configuración guardada: si `miIp` no es la IP
    // que tiene en `vpn_config.address`, o si `miPeerEnWg0` es false (el VPS
    // perdió el peer: wg0 se reinició sin wg-quick, se borró a mano, etc.),
    // vuelve a llamar a /wg/register antes de guardar. Sin esto el teléfono
    // quedaba con una IP vieja y el VPS descartaba su tráfico para siempre.
    let miIp = null;
    let miPublicKey = null;
    let miPeerEnWg0 = null;
    let miPeerRegistrado = null;
    let miRedAntenas = null;
    try {
      const cfg = await obtenerConfigDesdeApikey(apikey);
      if (cfg) {
        const uid = cfg.propietarioUid;
        const mios = await db
          .collection('wg_peers')
          .where('propietarioUid', '==', uid)
          .get();
        miPeerRegistrado = !mios.empty;
        if (!mios.empty) {
          miIp = String(mios.docs[0].data().ip || '').trim() || null;
          miPublicKey = wgPublicKeyDeDoc(mios.docs[0]) || null;
          const vivos = wgSh(`wg show ${WG_IFACE} peers`)
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
          miPeerEnWg0 = !!miPublicKey && vivos.includes(miPublicKey);
        }
        const cfgDoc = await db.collection('vpn_config').doc(uid).get();
        miRedAntenas = cfgDoc.exists ? cfgDoc.data().redAntenas || null : null;
      }
    } catch (e) {
      console.error('[WG] /wg/info estado del peer:', e.message);
    }
    res.json({
      ok: true,
      serverPublicKey: serverPub,
      listenPort: Number(port),
      endpoint: `${host}:${port}`,
      pool: WG_POOL,
      miIp, // IP del túnel que el VPS tiene registrada para esta cuenta
      miPublicKey, // PublicKey del peer registrado (null = sin peer)
      miPeerEnWg0, // ¿está aplicado en la interfaz viva? (null = sin peer)
      miPeerRegistrado, // ¿la cuenta tiene peer en wg_peers? (null = desconocido)
      redAntenas: miRedAntenas,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /wg/diag — diagnóstico del túnel para UNA API Key ───────────────
// Responde "¿mi API Key y mi MikroTik están bien en el VPS?" sin entrar por
// SSH (también sirve cuando "registré y guardó, pero el túnel no anda"):
//
//   curl "http://5.161.88.42:3000/wg/diag?apikey=sg_XXXX"
//
// Devuelve SOLO la información del dueño de esa API Key (nunca la de otra
// empresa): si la clave es válida (y si ya estaba en el cache), lo guardado en
// Firestore, si el peer del MikroTik está en `wg0.static.conf` y aplicado en la
// interfaz, el handshake real, la ruta de la subred de antenas y el
// ip_forward. Al final, `revisar`, con las causas ya interpretadas.
app.get('/wg/diag', async (req, res) => {
  const { apikey } = req.query;
  const enCache = !!apikey && apikeysValidas.has(apikey);
  const valida = await validarApikey(apikey);
  if (!valida) {
    return res.status(401).json({
      ok: false,
      apikeyValida: false,
      apikeyEnCache: enCache,
      error:
        'No autorizado: esa API Key no está en `config_mikrotik.vpsApiKey` de ninguna empresa.',
      pista:
        'Abrí Config. MikroTik, revisá "Tu clave de acceso" y tocá Guardar; reintentá. ' +
        'Desde la v2.6 el VPS refresca su cache de claves al instante.',
    });
  }
  try {
    const cfg = await obtenerConfigDesdeApikey(apikey);
    if (!cfg) {
      return res.status(404).json({
        ok: false,
        apikeyValida: true,
        error: 'La API Key existe en el cache pero no encontré su `config_mikrotik` en Firestore.',
      });
    }
    const uid = cfg.propietarioUid;
    const pub = String(cfg.mikrotikPublicKey || '').trim();
    const tunelIp = String(cfg.mikrotikTunelIp || '').trim();
    const subredLocal = String(cfg.subredLocal || '').trim();
    const ipLocal = String(cfg.ipLocal || '').trim();
    const staticConf = wgLeer(WG_STATIC_FILE);
    const wg0Conf = wgLeer(WG_CONF);
    const peerEnStatic = !!pub && staticConf.includes(`PublicKey = ${pub}`);
    const peerEnWg0 = !!pub && wg0Conf.includes(`PublicKey = ${pub}`);
    // Subred de antenas REAL del túnel: la que guardó el VPS en vpn_config.
    let redAntenas = null;
    try {
      const vpn = await db.collection('vpn_config').doc(uid).get();
      redAntenas = vpn.exists ? vpn.data().redAntenas || null : null;
    } catch (e) {
      console.error('[WG] diag: error leyendo vpn_config:', e.message);
    }
    // Estado real de la interfaz: `wg show <iface> dump`
    // (1ª línea = interfaz; después una línea por peer, separada por TAB).
    const dump = wgSh(`wg show ${WG_IFACE} dump`);
    let peerAplicado = false;
    let endpoint = null;
    let handshakeSegundos = null;
    let transferenciaRx = null;
    let transferenciaTx = null;
    if (dump) {
      for (const linea of dump.split('\n').slice(1)) {
        const c = linea.split('\t');
        if (c[0] !== pub) continue;
        peerAplicado = true;
        endpoint = c[2] || null;
        const hs = Number(c[4] || 0);
        handshakeSegundos = hs > 0 ? Math.max(0, Math.round(Date.now() / 1000) - hs) : null;
        transferenciaRx = Number(c[5] || 0);
        transferenciaTx = Number(c[6] || 0);
      }
    }
    const rutas = redAntenas ? wgSh('ip route show') : '';
    const rutaSubred = redAntenas
      ? rutas.split('\n').find((l) => l.trim().startsWith(`${redAntenas.split('/')[0]}/`)) || null
      : null;
    const ipForward = wgSh('sysctl -n net.ipv4.ip_forward');
    // ¿Está el VPS realmente reenviando entre peers? (lo que rompe ufw)
    const wan = wgWan();
    const forwardEntrada = wgShOk(`iptables -C FORWARD -i ${WG_IFACE} -j ACCEPT`);
    const forwardSalida = wgShOk(`iptables -C FORWARD -o ${WG_IFACE} -j ACCEPT`);
    const natSubred =
      redAntenas && wan
        ? wgShOk(`iptables -t nat -C POSTROUTING -s ${redAntenas} -o ${wan} -j MASQUERADE`)
        : null;
    // Lo que uno miraría a mano por SSH, ya interpretado.
    const revisar = [];
    if (!pub) {
      revisar.push(
        'El MikroTik todavía NO está registrado: no hay `mikrotikPublicKey` ' +
          '(Configurar VPN → "Registrar el MikroTik en el VPS").'
      );
    }
    if (!tunelIp) {
      revisar.push(
        'Falta la IP del túnel del MikroTik: en la app tocá "Generar IP del túnel" y volvé a registrar.'
      );
    }
    if (pub && !peerEnStatic) {
      revisar.push(`El peer del MikroTik no está en ${WG_STATIC_FILE}: volvé a registrarlo desde la app.`);
    }
    if (pub && !peerEnWg0) {
      revisar.push(
        `El peer no quedó en ${WG_CONF}: subí el index.js actualizado al VPS y reiniciá el servicio ` +
          '(pm2 restart starkgo-api).'
      );
    }
    if (!dump) {
      revisar.push(
        `No pude leer "wg show ${WG_IFACE}": el servicio quizá no corre como root o la interfaz está abajo. ` +
          `Revisá: wg show · systemctl status wg-quick@${WG_IFACE}`
      );
    }
    if (pub && dump && !peerAplicado) {
      revisar.push(
        `El peer está en el archivo pero NO aplicado en vivo: ` +
          `wg syncconf ${WG_IFACE} <(wg-quick strip ${WG_IFACE}) (o wg-quick down/up ${WG_IFACE}).`
      );
    }
    if (peerAplicado && handshakeSegundos === null) {
      revisar.push(
        'El MikroTik nunca hizo handshake: revisá en el router `wg1` (Endpoint del VPS, Public Key del ' +
          'servidor, Allowed Addresses `10.50.50.0/24` y Keepalive) y que tenga internet.'
      );
    }
    if (handshakeSegundos !== null && handshakeSegundos > 180) {
      revisar.push(
        `El último handshake fue hace ${handshakeSegundos}s: el router está apagado/sin internet o el ` +
          'Keepalive no llega.'
      );
    }
    if (redAntenas && !rutaSubred) {
      revisar.push(
        `Falta la ruta ${redAntenas} por ${WG_IFACE} en el VPS (la agrega el VPS al registrar: ` +
          'revisá el log del servicio).'
      );
    }
    if (subredLocal && redAntenas && subredLocal !== redAntenas) {
      revisar.push(
        `Ojo: \`subredLocal\` guardada (${subredLocal}) no es igual a la subred de antenas del túnel ` +
          `(${redAntenas}). Para WireGuard y las rutas manda la del túnel, que es la dirección de red ` +
          '(ej. 10.10.15.0/24).'
      );
    }
    if (!forwardEntrada || !forwardSalida) {
      revisar.push(
        `Falta el reenvío entre peers en el VPS (FORWARD ${WG_IFACE}): ufw lo deja en ` +
          '`deny (routed)`, así que el celular no llega al MikroTik aunque el túnel esté arriba. ' +
          `Se arregla en el VPS con: /usr/local/bin/wg-rutas.sh ${WG_IFACE}`
      );
    }
    if (natSubred === false) {
      revisar.push(
        `Falta el NAT (MASQUERADE) de ${redAntenas} hacia ${wan}: las subredes de antenas no ` +
          'salen a internet aunque el túnel funcione.'
      );
    }
    if (revisar.length === 0) {
      revisar.push('✅ Todo en orden: la API Key es válida y el peer del MikroTik está aplicado en el VPS.');
    }
    res.json({
      ok: true,
      apiVersion: 'v3.0',
      apikeyValida: true,
      apikeyEnCache: enCache,
      uid,
      mikrotik: {
        tunelIp: tunelIp || null,
        publicKey: pub ? `${pub.slice(0, 10)}…${pub.slice(-4)}` : null,
        publicKeyValida: pub ? wgClaveValida(pub) : false,
        registradoEn:
          cfg.mikrotikRegistradoEn && cfg.mikrotikRegistradoEn.toDate
            ? cfg.mikrotikRegistradoEn.toDate().toISOString()
            : null,
        subredLocal: subredLocal || null,
        ipLocal: ipLocal || null,
        peerEnWg0StaticConf: peerEnStatic,
        peerEnWg0Conf: peerEnWg0,
      },
      redAntenas, // subred de antenas del túnel (vpn_config.redAntenas)
      wg: {
        interfaz: WG_IFACE,
        corriendo: !!dump,
        peerAplicado,
        endpoint, // IP:puerto del MikroTik (null = todavía no se conectó)
        handshakeSegundos,
        transferenciaRx,
        transferenciaTx,
        rutaSubred,
        ipForward,
        reenvio: {
          wan: wan || null,
          forwardEntrada, // -i wg0 -j ACCEPT  (peer → otro peer / internet)
          forwardSalida, // -o wg0 -j ACCEPT  (vuelta hacia el peer)
          natSubred, // MASQUERADE de la subred de antenas hacia la WAN
        },
      },
      peersDinamicos: (await db.collection('wg_peers').get()).size,
      revisar,
    });
  } catch (e) {
    console.error('[WG] diag error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /wg/register — da de alta el peer del usuario (IP fija por cuenta) ──
// 🔒 Una sola IP por usuario autenticado:
//   · Si la cuenta ya tiene un peer con IP, se REUTILIZA esa IP aunque la
//     PublicKey sea nueva (app reinstalada / claves regeneradas).
//   · Solo se toma la próxima libre del pool cuando la cuenta no tiene IP.
app.post('/wg/register', async (req, res) => {
  const { apikey, publicKey, nombre } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  const cfg = await obtenerConfigDesdeApikey(apikey);
  if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
  const uid = cfg.propietarioUid;
  if (!wgClaveValida(publicKey)) return res.status(400).json({ error: 'publicKey inválida' });
  try {
    // El id del doc va "seguro" (sin '/' ni '+'); la PublicKey cruda queda en
    // el campo `publicKey` (ver helpers wgDocId / wgPeerPorPublicKey).
    const peerRef = db.collection('wg_peers').doc(wgDocId(publicKey));
    const existente = await wgPeerPorPublicKey(publicKey);
    if (existente) {
      const ip = existente.snap.data().ip;
      const cfgDoc = await db.collection('vpn_config').doc(uid).get();
      const red = cfgDoc.exists ? cfgDoc.data().redAntenas || null : null;
      // ⚠️ FIX v3.0 — El doc puede existir en Firestore y el peer NO estar en la
      // interfaz viva (wg0 se reinició / se levantó sin wg-quick, alguien borró
      // el peer con `wg set … remove`, o quedó fuera tras un redeploy). Antes se
      // respondía `ok` sin tocar wg0: el teléfono mostraba
      // "✅ Peer registrado en el VPS" pero el VPS descartaba su handshake en
      // silencio para siempre (síntoma: "Handshake did not complete after 5
      // seconds" + "El MikroTik no contestó en 12 s"). Re-aplicar es idempotente
      // y garantiza que el peer quede vivo cada vez que la app se registra.
      try {
        const pubReal = wgPublicKeyDeDoc(existente.snap);
        await wgRegenerarConf();
        wgAplicarPeer(pubReal, ip);
        console.log(
          `[WG] Peer existente RE-APLICADO en ${WG_IFACE}: uid=${uid} ip=${ip}`
        );
      } catch (e) {
        console.error('[WG] No se pudo re-aplicar el peer existente:', e.message);
      }
      return res.json({ ok: true, ip, address: `${ip}/32`, redAntenas: red, yaExistia: true });
    }
    // ── La IP es de la CUENTA, no del aparato ──────────────────────────
    let ip = '';
    let peerPrevio = null;
    const propios = await db
      .collection('wg_peers')
      .where('propietarioUid', '==', uid)
      .get();
    for (const d of propios.docs) {
      const ipd = String(d.data().ip || '').trim();
      if (!ipd.startsWith(`${WG_POOL}.`)) continue;
      ip = ipd;
      peerPrevio = d;
      break;
    }
    if (!ip) {
      ip = await wgIpSiguienteLibre();
      if (!ip) return res.status(500).json({ error: 'Pool de IPs completo' });
    }
    // Subred de gestión/antenas del usuario (declarada por él o auto-asignada).
    const asignada = await wgAsignarSubred(uid);
    if (asignada.error) return res.status(409).json({ error: asignada.error });
    const redAntenas = asignada.red;
    // Si la cuenta ya tenía un peer con OTRA clave, se da de baja: queda un
    // solo peer por cuenta (la misma IP, con la clave nueva).
    if (peerPrevio) {
      const pubVieja = wgPublicKeyDeDoc(peerPrevio);
      if (pubVieja && pubVieja !== publicKey) {
        await peerPrevio.ref.delete();
        wgSh(`wg set ${WG_IFACE} peer ${pubVieja} remove`);
        console.log(
          `[WG] Peer anterior del uid=${uid} reemplazado por clave nueva (misma IP ${ip})`
        );
      }
    }
    await peerRef.set({
      publicKey,
      propietarioUid: uid,
      ip,
      nombre: String(nombre || 'Técnico').slice(0, 60),
      creadoEn: peerPrevio
        ? peerPrevio.data().creadoEn || admin.firestore.Timestamp.now()
        : admin.firestore.Timestamp.now(),
      // La IP no se renueva: se deja registrado cuándo se fijó a la cuenta.
      ipFijadaEn: admin.firestore.Timestamp.now(),
    });
    await wgRegenerarConf();
    wgAplicarPeer(publicKey, ip);
    console.log(
      `[WG] Peer registrado uid=${uid} ip=${ip} red=${redAntenas}` +
        (peerPrevio ? ' (IP fija de la cuenta)' : '')
    );
    res.json({
      ok: true,
      ip,
      address: `${ip}/32`,
      redAntenas,
      ipFijaDeLaCuenta: !!peerPrevio,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /wg/register-mikrotik — da de alta el MikroTik como peer estático ──
// Body: { apikey, publicKey, subred?, ipLocal? }
//   · subred  → red local declarada por el usuario (ej. "192.168.10.0/24").
//               Si viene, se usa como subred de antenas validando que sea única.
//   · ipLocal → IP/puerta de enlace del MikroTik en su red local (se guarda).
app.post('/wg/register-mikrotik', async (req, res) => {
  const { apikey, publicKey, subred, ipLocal } = req.body || {};
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  const cfg = await obtenerConfigDesdeApikey(apikey);
  if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
  const uid = cfg.propietarioUid;
  if (!wgClaveValida(String(publicKey || ''))) {
    return res.status(400).json({ error: 'PublicKey inválida' });
  }
  try {
    // 🔒 La IP del túnel es de la CUENTA: `mikrotikTunelIpAsignada` la fija la
    // primera vez y este endpoint NO la cambia nunca (se reutiliza en cada
    // re-registro). Solo se mueve si otro equipo ya la tenía (colisión).
    let ip = String(
      cfg.mikrotikTunelIpAsignada || cfg.mikrotikTunelIp || ''
    ).trim();
    if (!ip || !ip.startsWith(`${WG_POOL}.`)) {
      return res.status(400).json({
        error: 'Primero generá la IP del túnel del MikroTik (Config. MikroTik).',
      });
    }
    // Re-verificación EN EL SERVIDOR: si esa IP del túnel ya la tiene otro
    // equipo (p. ej. dos técnicos la generaron al mismo tiempo), se le asigna
    // la próxima IP libre del pool. La app NO es la única fuente de verdad.
    let ipReasignada = false;
    if (await wgIpTunelEnUso(ip, uid, publicKey)) {
      const libre = await wgIpSiguienteLibre();
      if (!libre) {
        return res.status(500).json({
          error:
            `La IP del túnel ${ip} ya está en uso y no quedan IPs libres ` +
            `en el pool (${WG_POOL}.2-250).`,
        });
      }
      console.log(
        `[WG] IP del túnel ${ip} ya estaba en uso → reasignada a ${libre} (uid=${uid})`
      );
      ip = libre;
      ipReasignada = true;
    }
    const dinamico = await wgPeerPorPublicKey(publicKey);
    if (dinamico) {
      return res
        .status(409)
        .json({ error: 'Esa PublicKey ya está registrada como peer dinámico.' });
    }
    // Subred de gestión/antenas: la declarada por el usuario o la auto-asignada.
    const asignada = await wgAsignarSubred(uid, subred);
    if (asignada.error) {
      return res.status(409).json({ error: asignada.error });
    }
    const red = asignada.red;

    // Si había otro MikroTik registrado con otra clave, lo damos de baja para
    // que no queden dos peers peleando la misma subred.
    const pubAnterior = String(cfg.mikrotikPublicKey || '').trim();
    if (pubAnterior && pubAnterior !== publicKey) {
      wgEscribir(WG_STATIC_FILE, wgEliminarEstatico(pubAnterior));
      wgSh(`wg set ${WG_IFACE} peer ${pubAnterior} remove`);
      console.log(`[WG] Peer anterior del MikroTik eliminado uid=${uid}`);
    }

    wgUpsertEstatico(publicKey, ip, red, 'MikroTik');
    await wgRegenerarConf();
    wgSh(`wg set ${WG_IFACE} peer ${publicKey} allowed-ips ${ip}/32,${red}`);
    wgGarantizarRutas(red);
    await db
      .collection('config_mikrotik')
      .doc(uid)
      .set(
        {
          mikrotikPublicKey: publicKey,
          mikrotikRegistradoEn: admin.firestore.Timestamp.now(),
          mikrotikTunelIp: ip,
          // Campo que amarra la IP a la cuenta: una vez escrito no se
          // regenera (solo cambia si hubo colisión y el VPS la reasignó).
          mikrotikTunelIpAsignada: ip,
          ...(cfg.mikrotikTunelIpAsignada
            ? {}
            : { mikrotikTunelIpAsignadaEn: admin.firestore.Timestamp.now() }),
          subredLocal: red,
          ...(ipLocal ? { ipLocal: String(ipLocal).trim().slice(0, 40) } : {}),
        },
        { merge: true }
      );
    console.log(`[WG] MikroTik registrado uid=${uid} ip=${ip} red=${red}`);
    res.json({
      ok: true,
      ip,
      ipReasignada,
      redAntenas: red,
      declarada: !!asignada.declarada,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /wg/peers/:publicKey — da de baja el peer (solo el dueño) ──
app.delete('/wg/peers/:publicKey', async (req, res) => {
  const { apikey } = req.query;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  const cfg = await obtenerConfigDesdeApikey(apikey);
  if (!cfg) return res.status(404).json({ error: 'Sin config MikroTik' });
  const uid = cfg.propietarioUid;
  const pub = req.params.publicKey;
  try {
    // Acepta el id seguro (nuevo) y el id crudo (docs viejos).
    const encontrado = await wgPeerPorPublicKey(pub);
    if (!encontrado || encontrado.snap.data().propietarioUid !== uid) {
      return res.status(404).json({ error: 'Peer no encontrado' });
    }
    const pubReal = wgPublicKeyDeDoc(encontrado.snap);
    await encontrado.ref.delete();
    wgSh(`wg set ${WG_IFACE} peer ${pubReal} remove`);
    await wgRegenerarConf();
    console.log(`[WG] Peer eliminado uid=${uid}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /wg/init — setup único: separa wg0.conf en interface + estáticos ──
app.post('/wg/init', async (req, res) => {
  const { apikey } = req.body;
  const valida = await validarApikey(apikey);
  if (!valida) return res.status(401).json({ error: 'No autorizado' });
  try {
    const conf = wgLeer(WG_CONF);
    if (!conf.includes('[Interface]')) return res.status(400).json({ error: 'wg0.conf inválido' });
    // Split forzado desde wg0.conf (sobrescribe interface y estáticos).
    const idx = conf.indexOf('[Peer]');
    let interfaz = (idx < 0 ? conf : conf.slice(0, idx)).trimEnd();
    const estaticos = (idx < 0 ? '' : conf.slice(idx)).trim();
    const lineas = interfaz.split('\n');
    while (lineas.length && lineas[lineas.length - 1].trim().startsWith('#')) {
      lineas.pop();
    }
    interfaz = lineas.join('\n').trim();
    wgEscribir(WG_INTERFACE_FILE, interfaz + '\n');
    wgEscribir(WG_STATIC_FILE, estaticos + '\n');
    // Regenera wg0.conf (interface + estáticos + dinámicos de Firestore).
    await wgRegenerarConf();
    res.json({ ok: true, mensaje: 'wg0.conf separado: interface + estáticos' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

console.log('[WG] Endpoints dinámicos de WireGuard cargados ✅');

// ════════════════════════════════════════════════════════════════
//  MENSAJES AUTOMÁTICOS — Se inicia en puerto 3001
//  (facturación general + cobros Starlinks)
// ════════════════════════════════════════════════════════════════
require('./mensajes');

// ══════════════════════════════════════════════════════════════════════
//  MANEJADOR DE ERRORES (último middleware, DESPUÉS de todas las rutas)
//
//  Sin esto, un error de Express devuelve HTML y la app sólo puede mostrar
//  "No se pudo obtener respuesta (HTTP 500)". Así siempre responde JSON con
//  el motivo, que es lo que la app sabe mostrar.
// ══════════════════════════════════════════════════════════════════════
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const esJson =
    err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large');
  const codigo = esJson ? 400 : err && err.statusCode ? err.statusCode : 500;
  console.error(
    `[API] ${req.method} ${req.originalUrl} → ${codigo}: ${err && err.message}`
  );
  if (res.headersSent) return res.end();
  res.status(codigo).json({
    error: esJson
      ? 'La petición no se pudo leer (JSON inválido o demasiado grande).'
      : 'Error interno del servidor. Probá de nuevo en un minuto.',
  });
});




