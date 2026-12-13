'use strict';

// ════════════════════════════════════════════════════════════════════
//  MONITOR MIKROTIK 24/7 — REGLAS (sin red, sin Firestore: testeable)
//
//  Es el MISMO cerebro que `stark_go/lib/services/mikrotik_panel_service.dart`
//  (EvaluadorEnlaces / EvaluadorClientes / EvaluadorAntenas), pero en JS para
//  poder correr en el VPS con la app CERRADA y el túnel del teléfono APAGADO.
//
//  ¿Por qué puede el VPS solo? Porque el VPS es el HUB del túnel
//  WireGuard (10.50.50.1) y el MikroTik es un peer fijo
//  (`config_mikrotik.mikrotikTunelIp` = 10.50.50.15). El teléfono es un
//  peer más: para hablar con el router NO se necesita.
//
//  REGLAS (idénticas a la app — si cambia una, cambiar la otra):
//    · Enlace / internet: 2 lecturas + 15 s de gracia, 5 min de enfriamiento.
//      Un enlace caído deja a TODOS sin servicio → es el aviso más rápido.
//    · Cliente: 3 lecturas + 90 s, 20 min de enfriamiento (un CPE que
//      reinicia tarda en reconectar).
//    · Antena: 3 lecturas + 30 s, 10 min de enfriamiento (aviso y reinicio).
//    · NADA que nunca se vio funcionando desde que arrancó el monitor avisa:
//      queda en SIN DATOS. Así un router apagado, una IP de relleno o un
//      cliente con datos incompletos NO generan falsos positivos.
//    · Si la WAN está caída NO se avisa cliente por cliente: es
//      consecuencia, no causa (evita la tormenta de notificaciones).
//    · Un solo aviso por caída (`avisado`) + recuperación cuando vuelve.
//
//  Los tiempos se guardan como epoch ms (números): se serializan tal cual
//  en Firestore y sobreviven a reinicios del VPS (pm2 restart).
//
//      cd functions && npm test        → monitor_mikrotik.test.js
// ════════════════════════════════════════════════════════════════════

const MINUTO = 60 * 1000;

/** Enlace/internet: rápido porque una WAN caída afecta a todos. */
const OPCIONES_ENLACE = Object.freeze({
  confirmaciones: 2,
  graciaMs: 15 * 1000,
  enfriamientoMs: 5 * MINUTO,
});

/** Clientes: tolerante (un CPE que reinicia tarda ~1 min en volver). */
const OPCIONES_CLIENTE = Object.freeze({
  confirmaciones: 3,
  graciaMs: 90 * 1000,
  enfriamientoMs: 20 * MINUTO,
});

/** Antenas: intermedio. */
const OPCIONES_ANTENA = Object.freeze({
  confirmaciones: 3,
  graciaMs: 30 * 1000,
  enfriamientoMs: 10 * MINUTO,
  enfriamientoReinicioMs: 10 * MINUTO,
});

/** Estado inicial (lo que se guarda en `monitor_vps/{uid}.vps`). */
function estadoVacio() {
  return { enlaces: {}, clientes: {}, antenas: {}, rotacionPing: 0 };
}

/** Texto humano de una duración en ms: "35s", "4m", "2h 10m", "3d 4h". */
function textoDeDuracion(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 60) return `${total}s`;
  const min = Math.floor(total / 60);
  if (min < 60) return `${min}m`;
  const horas = Math.floor(min / 60);
  const restoMin = min % 60;
  if (horas < 24) return restoMin ? `${horas}h ${restoMin}m` : `${horas}h`;
  const dias = Math.floor(horas / 24);
  const restoHoras = horas % 24;
  return restoHoras ? `${dias}d ${restoHoras}h` : `${dias}d`;
}

/** Completa un previo con los valores por defecto (tolerante a datos viejos). */
function normalizarPrevio(previo, ahora) {
  const p = previo && typeof previo === 'object' ? previo : {};
  return {
    tipo: typeof p.tipo === 'string' ? p.tipo : 'sinDatos',
    desde: Number.isFinite(p.desde) ? p.desde : ahora,
    fallos: Number.isFinite(p.fallos) ? p.fallos : 0,
    primerFallo: Number.isFinite(p.primerFallo) ? p.primerFallo : null,
    avisado: p.avisado === true,
    ultimoAviso: Number.isFinite(p.ultimoAviso) ? p.ultimoAviso : null,
    visto: p.visto === true,
    uptime: Number.isFinite(p.uptime) ? p.uptime : null,
  };
}

function alerta(tipo, nombre, ip, texto, ahora) {
  return { tipo, nombre: nombre || '', ip: ip || '', texto: texto || '', cuando: ahora };
}


// ─────────────────────────────────────────────────────────────
//  ENLACE / INTERNET
// ─────────────────────────────────────────────────────────────

/**
 * Evalúa el enlace WAN de un ciclo.
 *
 * @param {object} previoIn  estado anterior (o null la primera vez)
 * @param {object} lectura   { nombre, activa:boolean|null, hayInternet:boolean|null, detalle }
 * @param {number} ahora     epoch ms
 * @param {object} opciones  override de los tiempos (tests)
 * @returns {{previo:object, estado:object, alertas:object[]}}
 */
function evaluarEnlace(previoIn, lectura, ahora, opciones) {
  const o = Object.assign({}, OPCIONES_ENLACE, opciones || {});
  const p = normalizarPrevio(previoIn, ahora);
  const l = lectura || {};
  const nombre = String(l.nombre || '').trim() || 'WAN';
  const activa = l.activa === true || l.activa === false ? l.activa : null;
  const internet = l.hayInternet === true || l.hayInternet === false ? l.hayInternet : null;
  const detalle = String(l.detalle || '');
  const confiable = activa !== null || internet !== null;

  // Sin ningún dato real: se mantiene lo último sabido y NO se avisa.
  if (!confiable) {
    return {
      previo: p,
      estado: { nombre, tipo: p.tipo, desde: p.desde, internet: null, detalle },
      alertas: [],
    };
  }

  // Misma regla que la app: si un dato no se pudo leer, no se inventa la caída.
  const presente = activa !== false && internet !== false;
  const cual = nombre === 'WAN' ? 'la WAN' : `la WAN ${nombre}`;
  const alertas = [];

  if (presente) {
    p.fallos = 0;
    p.primerFallo = null;
    p.visto = true;
    if (p.avisado) {
      alertas.push(
        alerta(
          'wan_recuperada',
          nombre,
          '',
          `El internet volvió: ${cual} está en línea otra vez.`,
          ahora
        )
      );
    }
    p.avisado = false;
    const tipo = 'enLinea';
    p.desde = p.tipo === tipo ? p.desde : ahora;
    p.tipo = tipo;
  } else if (!p.visto) {
    // Nunca se vio arriba desde que arrancó el monitor: SIN DATOS (no se avisa).
    p.fallos = 0;
    p.primerFallo = null;
    p.tipo = 'sinDatos';
  } else {
    p.fallos += 1;
    if (p.primerFallo === null) p.primerFallo = ahora;
    const transcurrido = ahora - p.primerFallo;
    const confirmada = p.fallos >= o.confirmaciones && transcurrido >= o.graciaMs;

    if (!confirmada) {
      if (p.tipo !== 'caida') p.desde = p.desde || ahora;
    } else {
      p.tipo = 'caida';
      p.desde = p.primerFallo;
      if (!p.avisado) {
        const enfriado = p.ultimoAviso === null || ahora - p.ultimoAviso >= o.enfriamientoMs;
        if (enfriado) {
          alertas.push(
            alerta(
              'wan_caida',
              nombre,
              '',
              `Sin internet: ${cual} no responde. Todos los clientes pueden quedar sin servicio.`,
              ahora
            )
          );
          p.avisado = true;
          p.ultimoAviso = ahora;
        }
      }
    }
  }

  return {
    previo: p,
    estado: { nombre, tipo: p.tipo, desde: p.desde, internet, detalle },
    alertas,
  };
}

// ─────────────────────────────────────────────────────────────
//  CLIENTES
// ─────────────────────────────────────────────────────────────

/**
 * Evalúa la presencia de cada cliente vigilado.
 *
 * @param {object} previosIn  mapa id → previo
 * @param {object[]} lecturas [{ id, nombre, ip, presente, origen, detalle }]
 * @param {number} ahora
 * @param {object} opciones
 * @param {boolean} permitirAvisos  false = se actualiza el estado pero NO se notifica
 */
function evaluarClientes(previosIn, lecturas, ahora, opciones, permitirAvisos) {
  const o = Object.assign({}, OPCIONES_CLIENTE, opciones || {});
  const permitir = permitirAvisos !== false;
  const previos = {};
  const estados = [];
  const alertas = [];

  for (const l of lecturas || []) {
    const id = String((l && l.id) || '');
    if (!id) continue;
    const nombre = String(l.nombre || id);
    const ip = String(l.ip || '');
    const p = normalizarPrevio((previosIn || {})[id], ahora);
    const confiable = String(l.origen || 'ninguno') !== 'ninguno';
    const detalle = String(l.detalle || '');

    // Lectura sin confirmar: estado anterior intacto, sin avisos.
    if (!confiable) {
      previos[id] = p;
      estados.push({ id, nombre, ip, tipo: p.tipo, desde: p.desde, detalle });
      continue;
    }

    const quien = ip ? `${nombre} (${ip})` : nombre;

    if (l.presente) {
      p.fallos = 0;
      p.primerFallo = null;
      p.visto = true;
      if (p.avisado) {
        alertas.push(
          alerta('cliente_restablecido', nombre, ip, `${quien} volvió a conectarse.`, ahora)
        );
      }
      p.avisado = false;
      const tipo = 'conectado';
      p.desde = p.tipo === tipo ? p.desde : ahora;
      p.tipo = tipo;
    } else if (!p.visto) {
      // Nunca se lo vio conectado: SIN DATOS (datos incompletos, IP de relleno…).
      p.fallos = 0;
      p.primerFallo = null;
      p.tipo = 'sinDatos';
    } else {
      p.fallos += 1;
      if (p.primerFallo === null) p.primerFallo = ahora;
      const transcurrido = ahora - p.primerFallo;
      const confirmada = p.fallos >= o.confirmaciones && transcurrido >= o.graciaMs;

      if (!confirmada) {
        if (p.tipo !== 'desconectado') p.desde = p.desde || ahora;
      } else {
        p.tipo = 'desconectado';
        p.desde = p.primerFallo;
        if (!p.avisado) {
          const enfriado = p.ultimoAviso === null || ahora - p.ultimoAviso >= o.enfriamientoMs;
          if (enfriado && permitir) {
            alertas.push(
              alerta(
                'cliente_caido',
                nombre,
                ip,
                `${quien} se desconectó: el MikroTik no lo ve hace ${textoDeDuracion(
                  transcurrido
                )}.`,
                ahora
              )
            );
            p.avisado = true;
            p.ultimoAviso = ahora;
          }
        }
      }
    }

    previos[id] = p;
    estados.push({ id, nombre, ip, tipo: p.tipo, desde: p.desde, detalle });
  }

  return { previos, estados, alertas };
}

// ─────────────────────────────────────────────────────────────
//  ANTENAS (CPE de los clientes + sectoriales)
// ─────────────────────────────────────────────────────────────

/**
 * Evalúa las antenas del operador.
 *
 * @param {object} previosIn mapa clave → previo
 * @param {object[]} lecturas [{ id, nombre, ip, presente, confiable, uptime, detalle }]
 */
function evaluarAntenas(previosIn, lecturas, ahora, opciones, permitirAvisos) {
  const o = Object.assign({}, OPCIONES_ANTENA, opciones || {});
  const permitir = permitirAvisos !== false;
  const previos = {};
  const estados = [];
  const alertas = [];

  for (const l of lecturas || []) {
    const id = String((l && l.id) || '');
    const ip = String((l && l.ip) || '');
    const clave = id || ip;
    if (!clave) continue;
    const nombre = String(l.nombre || ip || id);
    const p = normalizarPrevio((previosIn || {})[clave], ahora);
    const confiable = l.confiable !== false;
    const detalle = String(l.detalle || '');
    const up = Number.isFinite(l.uptime) ? l.uptime : null;

    if (!confiable) {
      previos[clave] = p;
      estados.push({
        id,
        nombre,
        ip,
        tipo: p.tipo,
        desde: p.desde,
        detalle: detalle || 'sin datos del MikroTik',
      });
      continue;
    }

    // ¿Reinició? El uptime del equipo bajó respecto del ciclo anterior.
    let reinicio = false;
    if (
      l.presente &&
      p.tipo === 'enLinea' &&
      up !== null &&
      p.uptime !== null &&
      up + 10 < p.uptime
    ) {
      reinicio = true;
    }

    const quien = ip ? `${nombre} (${ip})` : nombre;

    if (l.presente) {
      p.fallos = 0;
      p.primerFallo = null;
      p.visto = true;
      if (p.avisado) {
        alertas.push(alerta('encendida', nombre, ip, `${quien} volvió a estar en línea.`, ahora));
      }
      p.avisado = false;
      const tipo = reinicio ? 'reiniciada' : 'enLinea';
      p.desde = p.tipo === tipo ? p.desde : ahora;
      p.tipo = tipo;
      p.uptime = up;

      if (reinicio) {
        const enfriado =
          p.ultimoAviso === null || ahora - p.ultimoAviso >= o.enfriamientoReinicioMs;
        if (enfriado && permitir) {
          alertas.push(
            alerta(
              'reiniciada',
              nombre,
              ip,
              `${quien} se reinició: el uptime del equipo volvió a empezar.`,
              ahora
            )
          );
          p.ultimoAviso = ahora;
        }
      }
    } else if (!p.visto) {
      p.fallos = 0;
      p.primerFallo = null;
      p.tipo = 'sinDatos';
    } else {
      p.fallos += 1;
      if (p.primerFallo === null) p.primerFallo = ahora;
      const transcurrido = ahora - p.primerFallo;
      const confirmada = p.fallos >= o.confirmaciones && transcurrido >= o.graciaMs;

      if (!confirmada) {
        if (p.tipo !== 'apagada') p.desde = p.desde || ahora;
      } else {
        p.tipo = 'apagada';
        p.desde = p.primerFallo;
        if (!p.avisado) {
          const enfriado = p.ultimoAviso === null || ahora - p.ultimoAviso >= o.enfriamientoMs;
          if (enfriado && permitir) {
            alertas.push(
              alerta(
                'apagada',
                nombre,
                ip,
                `${quien} dejó de responder en el MikroTik hace ${textoDeDuracion(
                  transcurrido
                )}. Se apagó o se desconectó de la red.`,
                ahora
              )
            );
            p.avisado = true;
            p.ultimoAviso = ahora;
          }
        }
      }
    }

    previos[clave] = p;
    estados.push({ id, nombre, ip, tipo: p.tipo, desde: p.desde, detalle });
  }

  return { previos, estados, alertas };
}

// ─────────────────────────────────────────────────────────────
//  CICLO COMPLETO
// ─────────────────────────────────────────────────────────────

/**
 * Corre los tres evaluadores en el orden correcto:
 * enlace primero (es la causa raíz) y clientes después, con los avisos de
 * clientes SUPRIMIDOS si el enlace está caído.
 *
 * @param {object} params { estado, lecturas:{enlace,clientes,antenas}, ahora,
 *                          opciones:{enlace,cliente,antena}, permitirAvisos }
 * @returns {{estado:object, alertas:object[], enlace:object|null,
 *            clientes:object[], antenas:object[]}}
 */
function evaluarTodo(params) {
  const p = params || {};
  const ahora = Number.isFinite(p.ahora) ? p.ahora : Date.now();
  const anterior = p.estado && typeof p.estado === 'object' ? p.estado : estadoVacio();
  const lecturas = p.lecturas || {};
  const opciones = p.opciones || {};
  const permitirAvisos = p.permitirAvisos !== false;

  const estado = {
    enlaces: {},
    clientes: {},
    antenas: {},
    rotacionPing: Number.isFinite(anterior.rotacionPing) ? anterior.rotacionPing : 0,
  };
  const alertas = [];

  // 1) Enlace / internet
  let enlaceEstado = null;
  const previoEnlace =
    anterior.enlaces && anterior.enlaces.WAN ? anterior.enlaces.WAN : null;
  if (lecturas.enlace) {
    const r = evaluarEnlace(previoEnlace, lecturas.enlace, ahora, opciones.enlace);
    estado.enlaces.WAN = r.previo;
    enlaceEstado = r.estado;
    alertas.push(...r.alertas);
  } else if (previoEnlace) {
    estado.enlaces.WAN = previoEnlace;
  }

  const enlaceCaido =
    (enlaceEstado && enlaceEstado.tipo === 'caida') ||
    (lecturas.enlace &&
      (lecturas.enlace.activa === false || lecturas.enlace.hayInternet === false));

  // 2) Clientes — sin tormenta de avisos cuando la causa es la WAN
  const rc = evaluarClientes(
    anterior.clientes,
    lecturas.clientes || [],
    ahora,
    opciones.cliente,
    permitirAvisos && !enlaceCaido
  );
  estado.clientes = rc.previos;
  alertas.push(...rc.alertas);

  // 3) Antenas
  const ra = evaluarAntenas(
    anterior.antenas,
    lecturas.antenas || [],
    ahora,
    opciones.antena,
    permitirAvisos
  );
  estado.antenas = ra.previos;
  alertas.push(...ra.alertas);

  return { estado, alertas, enlace: enlaceEstado, clientes: rc.estados, antenas: ra.estados };
}

// ─────────────────────────────────────────────────────────────
//  SEMÁFORO Y TEXTOS
// ─────────────────────────────────────────────────────────────

/** 'ok' · 'degradado' · 'critico' */
function saludDe(res) {
  const r = res || {};
  const enlace = r.enlace;
  const antenas = r.antenas || [];
  const clientes = r.clientes || [];
  const apagadas = antenas.filter((a) => a.tipo === 'apagada').length;
  const caidos = clientes.filter((c) => c.tipo === 'desconectado').length;

  if ((enlace && enlace.tipo === 'caida') || apagadas > 0) return 'critico';
  if (caidos > 0 || antenas.some((a) => a.tipo === 'reiniciada')) return 'degradado';
  return 'ok';
}

/** Frase corta para la tarjeta "Estado del servicio". */
function resumenServicio(res) {
  const r = res || {};
  const partes = [];
  const enlace = r.enlace;
  const antenas = r.antenas || [];
  const clientes = r.clientes || [];
  const apagadas = antenas.filter((a) => a.tipo === 'apagada').length;
  const caidos = clientes.filter((c) => c.tipo === 'desconectado').length;

  if (enlace && enlace.tipo === 'caida') partes.push('SIN INTERNET');
  else if (enlace && enlace.tipo === 'sinDatos') partes.push('internet sin datos');
  if (apagadas) partes.push(apagadas === 1 ? '1 antena caída' : `${apagadas} antenas caídas`);
  if (caidos) {
    partes.push(caidos === 1 ? '1 cliente sin conexión' : `${caidos} clientes sin conexión`);
  }

  if (!partes.length) {
    const conectados = clientes.filter((c) => c.tipo === 'conectado').length;
    if (!conectados) return 'Sin datos de clientes todavía';
    return `Todo en orden · ${conectados} cliente${conectados === 1 ? '' : 's'} conectado${
      conectados === 1 ? '' : 's'
    }`;
  }
  return partes.join(' · ');
}

/** Título corto y legible de la notificación (barra del teléfono). */
function tituloNotificacion(a) {
  const nombre = (a && a.nombre) || '';
  switch (a && a.tipo) {
    case 'wan_caida':
      return '🌐 SIN INTERNET';
    case 'wan_recuperada':
      return '✅ Internet restablecido';
    case 'cliente_caido':
      return `📴 ${nombre} sin conexión`;
    case 'cliente_restablecido':
      return `📶 ${nombre} reconectado`;
    case 'apagada':
      return `🔌 ${nombre} apagada`;
    case 'encendida':
      return `✅ ${nombre} en línea`;
    case 'reiniciada':
      return `🔄 ${nombre} reiniciada`;
    default:
      return `⚠️ ${nombre || 'Aviso del MikroTik'}`;
  }
}

module.exports = {
  OPCIONES_ENLACE,
  OPCIONES_CLIENTE,
  OPCIONES_ANTENA,
  estadoVacio,
  textoDeDuracion,
  evaluarEnlace,
  evaluarClientes,
  evaluarAntenas,
  evaluarTodo,
  saludDe,
  resumenServicio,
  tituloNotificacion,
};

