import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:routeros_api/routeros_api.dart';

import 'antenas_service.dart';
import 'notificaciones_service.dart';
import 'vpn_controller.dart';
import 'vps_service.dart';

// ════════════════════════════════════════════════════════════════
//  MIKROTIK PANEL SERVICE — panel en vivo + monitoreo del servicio
//
//  Toma las credenciales que YA están guardadas en
//  `config_mikrotik/{uid}` y, si el túnel WireGuard está arriba, se
//  conecta al router por su IP de túnel (`mikrotikTunelIp`, 10.50.50.Y)
//  con la API 8728 —el mismo camino que usa "Conexión Local" cuando
//  tocás «Usar IP del túnel»—. Con esa conexión:
//
//    · Panel (Fase 1): RAM, CPU, uptime, versión y Mbps reales de la
//      WAN (se calculan con el delta de los contadores `rx-byte` /
//      `tx-byte` entre dos lecturas, igual que hace Winbox).
//    · Antenas (Fase 2): estado de cada antena (lease DHCP + tabla de
//      registros inalámbricos + ping de respaldo). Detecta **apagada**,
//      **encendida** y **reiniciada** (si el `uptime` del equipo baja, se
//      reinició aunque esté online).
//    · Internet / WAN (Fase 3): estado del enlace por dos señales —
//      `running` de la interfaz WAN **y** ping del propio router a
//      8.8.8.8 / 1.1.1.1—. Avisa **wan_caida** cuando se cae el internet
//      del MikroTik y **wan_recuperada** cuando vuelve.
//    · Clientes (Fase 3): vigilancia de cada cliente `activo` (sesión
//      PPPoE → lease DHCP → tabla inalámbrica → ping rotativo). Avisa
//      **cliente_caido** / **cliente_restablecido**. Los clientes en
//      `mora` o `inactivo` NO se vigilan: pueden estar cortados a
//      propósito y avisar por ellos sería un falso positivo.
//    · Semáforo (Fase 3): `PanelSnapshot.salud` resume todo en
//      ok / degradado / critico y `resumenServicio` arma la frase que se
//      ve en la tarjeta "Estado del servicio". Si la WAN está caída los
//      clientes NO se avisan uno por uno: es consecuencia, no causa.
//
//  ⚠️ NOTIFICACIONES SOLO CON DATOS REALES: una antena (o un cliente, o la
//  WAN) se declara caída únicamente cuando el MikroTik dejó de verla de
//  verdad durante varios ciclos seguidos. Si el túnel se cae, si el socket
//  muere o si la API no contesta, la lectura queda "sin confirmar" y **no
//  se avisa nada**: se mantiene el último estado conocido. Antes cualquier
//  error de red se tomaba como "no responde" y saltaba la notificación de
//  antena desconectada cada 5-10 s.
//
//  ⚠️ Nada que nunca se vio funcionando avisa: si el panel se abre con el
//  router apagado (o con una IP de relleno), el estado queda en SIN DATOS
//  hasta verlo arriba al menos una vez.
//
//  ⚠️ Requiere en el router: `/ip service api` habilitado (8728) y
//  permitido desde `10.50.50.0/24`. Sin eso, el panel no conecta.
// ════════════════════════════════════════════════════════════════

/// Error de negocio del panel (mensaje listo para mostrar al usuario).
class PanelException implements Exception {
  PanelException(this.mensaje, {this.pista});
  final String mensaje;
  final String? pista;
  @override
  String toString() => mensaje;
}

// ─────────────────────────────────────────────────────────────
//  Parsers y cálculos PUROS (sin red: testeables)
// ─────────────────────────────────────────────────────────────

/// Convierte un uptime de RouterOS (`"1w2d3h4m5s"`) a [Duration].
///
/// RouterOS usa `w`=semanas, `d`=días, `h`=horas, `m`=minutos, `s`=segundos
/// y omite las partes en cero (`"3h20m"`, `"45s"`, `"2d"`).
Duration durationDesdeUptime(String texto) {
  final re = RegExp(r'(\d+)([wdhms])');
  var total = Duration.zero;
  for (final m in re.allMatches(texto.toLowerCase())) {
    final n = int.tryParse(m.group(1) ?? '') ?? 0;
    switch (m.group(2)) {
      case 'w':
        total += Duration(days: 7 * n);
        break;
      case 'd':
        total += Duration(days: n);
        break;
      case 'h':
        total += Duration(hours: n);
        break;
      case 'm':
        total += Duration(minutes: n);
        break;
      case 's':
        total += Duration(seconds: n);
        break;
    }
  }
  return total;
}

/// Uptime en formato corto: `"3d 4h 12m"`, `"12m 5s"`, `"8s"`.
String textoDeDuracion(Duration d) {
  if (d.inSeconds <= 0) return '0s';
  final dias = d.inDays;
  final horas = d.inHours % 24;
  final minutos = d.inMinutes % 60;
  final segundos = d.inSeconds % 60;
  final partes = <String>[];
  if (dias > 0) partes.add('${dias}d');
  if (horas > 0 && dias < 7) partes.add('${horas}h');
  if (minutos > 0 && dias == 0) partes.add('${minutos}m');
  if (segundos > 0 && dias == 0 && horas == 0) partes.add('${segundos}s');
  return partes.isEmpty ? '${d.inSeconds}s' : partes.join(' ');
}

/// Bytes de un contador de RouterOS (llega como texto, a veces con `.0`).
int bytesDesdeTexto(String texto) {
  final n = num.tryParse(texto.trim());
  if (n == null || n.isNaN || n.isInfinite) return 0;
  return n.round();
}

/// Mbps entre dos lecturas de contador.
///
/// Si el contador **bajó** (el router se reinició o el contador dio la
/// vuelta) devuelve 0 en vez de un número absurdo.
double mbpsDesdeDelta(int anterior, int actual, Duration delta) {
  if (delta.inMilliseconds <= 0) return 0;
  if (anterior < 0 || actual < 0) return 0;
  final bytes = actual >= anterior ? actual - anterior : 0;
  final segundos = delta.inMilliseconds / 1000.0;
  if (segundos <= 0) return 0;
  return (bytes * 8) / segundos / 1000000.0;
}

/// Bytes → texto legible (`"1.4 GB"`, `"820 MB"`, `"12 KB"`).
String textoDeBytes(num bytes) {
  if (bytes < 1024) return '${bytes.round()} B';
  const unidades = ['KB', 'MB', 'GB', 'TB'];
  var valor = bytes / 1024;
  var i = 0;
  while (valor >= 1024 && i < unidades.length - 1) {
    valor /= 1024;
    i++;
  }
  final decimales = valor >= 100 ? 0 : (valor >= 10 ? 1 : 2);
  return '${valor.toStringAsFixed(decimales)} ${unidades[i]}';
}

/// Mbps → texto (`"87.4"`, `"1.2k"`).
String textoDeMbps(double mbps) {
  if (mbps >= 1000) return '${(mbps / 1000).toStringAsFixed(1)}k';
  if (mbps >= 100) return mbps.toStringAsFixed(0);
  return mbps.toStringAsFixed(1);
}

// ─────────────────────────────────────────────────────────────
//  Modelos de datos
// ─────────────────────────────────────────────────────────────

/// `/system/resource/print` del router.
class MikrotikRecursos {
  const MikrotikRecursos({
    this.cpuLoad = 0,
    this.ramLibre = 0,
    this.ramTotal = 0,
    this.hddLibre = 0,
    this.hddTotal = 0,
    this.uptime = Duration.zero,
    this.version = '',
    this.board = '',
    this.arquitectura = '',
    this.cpuCuenta = 0,
    this.cpuFrecuencia = 0,
  });

  final int cpuLoad;
  final int ramLibre;
  final int ramTotal;
  final int hddLibre;
  final int hddTotal;
  final Duration uptime;
  final String version;
  final String board;
  final String arquitectura;
  final int cpuCuenta;
  final int cpuFrecuencia;

  static const MikrotikRecursos vacio = MikrotikRecursos();

  int get ramUsada {
    final usada = ramTotal - ramLibre;
    return usada < 0 ? 0 : usada;
  }

  /// 0.0 … 1.0 (lo que comen los gauges).
  double get ramPct => ramTotal <= 0 ? 0 : (ramUsada / ramTotal).clamp(0.0, 1.0);

  double get cpuPct => (cpuLoad / 100).clamp(0.0, 1.0);

  String get uptimeTexto => textoDeDuracion(uptime);

  factory MikrotikRecursos.desdeMap(Map<String, String> m) {
    return MikrotikRecursos(
      cpuLoad: int.tryParse(m['cpu-load'] ?? '') ?? 0,
      ramLibre: bytesDesdeTexto(m['free-memory'] ?? '0'),
      ramTotal: bytesDesdeTexto(m['total-memory'] ?? '0'),
      hddLibre: bytesDesdeTexto(m['free-hdd-space'] ?? '0'),
      hddTotal: bytesDesdeTexto(m['total-hdd-space'] ?? '0'),
      uptime: durationDesdeUptime(m['uptime'] ?? ''),
      version: (m['version'] ?? '').trim(),
      board: (m['board-name'] ?? '').trim(),
      arquitectura: (m['architecture-name'] ?? '').trim(),
      cpuCuenta: int.tryParse(m['cpu-count'] ?? '') ?? 0,
      cpuFrecuencia: int.tryParse(m['cpu-frequency'] ?? '') ?? 0,
    );
  }
}

/// Una interfaz con sus contadores de tráfico.
class InterfazTrafico {
  const InterfazTrafico({
    required this.nombre,
    this.tipo = '',
    this.activa = false,
    this.rxBytes = 0,
    this.txBytes = 0,
    this.esWan = false,
    this.comentario = '',
  });

  final String nombre;
  final String tipo;
  final bool activa;
  final int rxBytes;
  final int txBytes;
  final bool esWan;
  final String comentario;
}

/// Una "foto" del tráfico WAN en un instante.
class MuestraRed {
  const MuestraRed({
    required this.rxMbps,
    required this.txMbps,
    required this.cuando,
    this.rxBytes = 0,
    this.txBytes = 0,
  });

  final double rxMbps;
  final double txMbps;
  final DateTime cuando;
  final int rxBytes;
  final int txBytes;

  static MuestraRed cero(DateTime ahora) =>
      MuestraRed(rxMbps: 0, txMbps: 0, cuando: ahora);
}

/// Estado de una antena según lo que ve el MikroTik.
enum EstadoAntenaTipo {
  enLinea,
  apagada,
  reiniciada,
  sinDatos;

  /// Texto para la UI.
  String get etiqueta => switch (this) {
        EstadoAntenaTipo.enLinea => 'EN LÍNEA',
        EstadoAntenaTipo.apagada => 'APAGADA',
        EstadoAntenaTipo.reiniciada => 'REINICIADA',
        EstadoAntenaTipo.sinDatos => 'SIN DATOS',
      };

  bool get esAlarma =>
      this == EstadoAntenaTipo.apagada || this == EstadoAntenaTipo.reiniciada;
}

/// Lo que el router reporta de una antena en un ciclo.
class LecturaAntena {
  const LecturaAntena({
    required this.id,
    required this.nombre,
    required this.ip,
    required this.presente,
    this.origen = 'ninguno',
    this.mac = '',
    this.senalDbm,
    this.uptimeEquipo,
    this.detalle = '',
  });

  final String id;
  final String nombre;
  final String ip;

  /// true si el router la ve (lease DHCP `bound`, registro inalámbrico o
  /// ping que contestó).
  final bool presente;

  /// De dónde salió el dato de presencia:
  ///  · `dhcp`     → lease DHCP del MikroTik (activo o no)
  ///  · `wifi`     → registro inalámbrico
  ///  · `ping`     → el router contestó el ping (vivo o muerto)
  ///  · `ninguno`  → **no se pudo confirmar nada**: ni tabla, ni ping
  final String origen;

  final String mac;
  final int? senalDbm;

  /// `uptime` del equipo en la tabla de registros (sirve para detectar
  /// reinicios: si baja, el equipo se reinició).
  final Duration? uptimeEquipo;
  final String detalle;

  /// false = el MikroTik no nos dijo nada de esta antena (API caída, socket
  /// muerto, ping que no se pudo hacer). El evaluador NO puede declarar una
  /// caída con una lectura sin confirmar: eso era justo lo que generaba las
  /// notificaciones falsas cada pocos segundos.
  bool get confiable => origen != 'ninguno';

  /// Copia la lectura con otra presencia/origen (la usa el ping).
  LecturaAntena conPresencia({
    required bool presente,
    required String origen,
    required String detalle,
  }) =>
      LecturaAntena(
        id: id,
        nombre: nombre,
        ip: ip,
        presente: presente,
        origen: origen,
        mac: mac,
        senalDbm: senalDbm,
        uptimeEquipo: uptimeEquipo,
        detalle: detalle,
      );
}

/// Estado ya evaluado de una antena (lo que muestra el panel).
class EstadoAntena {
  const EstadoAntena({
    required this.id,
    required this.nombre,
    required this.ip,
    required this.tipo,
    required this.desde,
    this.mac = '',
    this.senalDbm,
    this.uptimeEquipo,
    this.detalle = '',
  });

  final String id;
  final String nombre;
  final String ip;
  final EstadoAntenaTipo tipo;

  /// Desde cuándo está en ese estado (para "apagada hace 4m").
  final DateTime desde;
  final String mac;
  final int? senalDbm;
  final Duration? uptimeEquipo;
  final String detalle;
}

// ─────────────────────────────────────────────────────────────
//  Vigilancia del ENLACE (WAN / internet)
// ─────────────────────────────────────────────────────────────

/// Estado ya evaluado del enlace a internet.
enum EstadoEnlaceTipo {
  enLinea,
  caida,
  sinDatos;

  String get etiqueta => switch (this) {
        EstadoEnlaceTipo.enLinea => 'EN LÍNEA',
        EstadoEnlaceTipo.caida => 'CAÍDA',
        EstadoEnlaceTipo.sinDatos => 'SIN DATOS',
      };

  bool get esAlarma => this == EstadoEnlaceTipo.caida;
}

/// Lo que el router reporta de su enlace en un ciclo.
class LecturaEnlace {
  const LecturaEnlace({
    required this.nombre,
    this.activa,
    this.hayInternet,
    this.detalle = '',
  });

  /// Interfaz WAN detectada (`ether1`, `pppoe-out1`…).
  final String nombre;

  /// `true` si la interfaz está `running`. `null` = no se pudo leer.
  final bool? activa;

  /// `true` si el router llegó a internet (ping del ROUTER a 8.8.8.8/1.1.1.1).
  /// `null` = no se pudo probar (no se inventa una caída).
  final bool? hayInternet;

  final String detalle;

  /// El enlace sirve: interfaz arriba y hay internet. Si un dato no se pudo
  /// leer se asume que está bien: la regla del panel es no alarmar sin dato.
  bool get presente => (activa ?? true) && (hayInternet ?? true);

  /// false = no hay ningún dato real, el evaluador no puede juzgar el enlace.
  bool get confiable => activa != null || hayInternet != null;
}

/// Estado del enlace que pinta el panel.
class EstadoEnlace {
  const EstadoEnlace({
    required this.nombre,
    required this.tipo,
    required this.desde,
    this.hayInternet,
    this.detalle = '',
  });

  final String nombre;
  final EstadoEnlaceTipo tipo;
  final DateTime desde;
  final bool? hayInternet;
  final String detalle;

  /// Texto corto de detalle: `"ether1 · internet OK"`.
  String get resumen {
    final base = nombre.isEmpty ? 'WAN' : nombre;
    if (tipo == EstadoEnlaceTipo.sinDatos) {
      return detalle.isEmpty ? '$base · sin datos' : '$base · $detalle';
    }
    if (hayInternet == false) return '$base · sin internet';
    return detalle.isEmpty ? '$base · internet OK' : '$base · $detalle';
  }
}

class _PrevioEnlace {
  _PrevioEnlace({required this.tipo, required this.desde});
  EstadoEnlaceTipo tipo;
  DateTime desde;
  int fallos = 0;
  DateTime? primerFallo;
  bool caidaAvisada = false;
  DateTime? ultimoAviso;
  bool visto = false;
}

/// Resultado del ciclo del evaluador de enlaces.
class ResultadoEnlaces {
  const ResultadoEnlaces({required this.estados, required this.alertas});
  final List<EstadoEnlace> estados;

  /// SOLO los eventos nuevos (los que hay que notificar).
  final List<AlertaAntena> alertas;
}

/// Vigila la WAN / internet del MikroTik.
///
/// Mismas reglas que las antenas, pero más rápido porque una WAN caída deja
/// sin servicio a TODOS los clientes: 2 lecturas seguidas y 15 s de gracia
/// (con el ciclo de 2 s del panel son ~20 s), un solo aviso por caída y 5 min
/// de enfriamiento para no repetirlo si el enlace flapea.
///
/// Si nunca se vio el enlace arriba desde que se abrió el panel, no se avisa
/// nada: queda en SIN DATOS (así un router apagado al abrir la app no dispara
/// "internet caído").
class EvaluadorEnlaces {
  EvaluadorEnlaces({
    this.confirmacionesCaida = 2,
    this.graciaCaida = const Duration(seconds: 15),
    this.enfriamientoAviso = const Duration(minutes: 5),
  });

  final int confirmacionesCaida;
  final Duration graciaCaida;
  final Duration enfriamientoAviso;

  final Map<String, _PrevioEnlace> _previos = {};

  void reiniciar() => _previos.clear();

  ResultadoEnlaces evaluar(
    List<LecturaEnlace> lecturas, {
    required DateTime ahora,
    bool permitirAvisos = true,
  }) {
    final estados = <EstadoEnlace>[];
    final alertas = <AlertaAntena>[];

    for (final l in lecturas) {
      if (!l.confiable) {
        // No hay dato: se mantiene lo último sabido y no se avisa.
        final previo = _previos[l.nombre];
        estados.add(EstadoEnlace(
          nombre: l.nombre,
          tipo: previo?.tipo ?? EstadoEnlaceTipo.sinDatos,
          desde: previo?.desde ?? ahora,
          detalle: l.detalle,
        ));
        continue;
      }

      final previo = _previos[l.nombre];
      var tipo = previo?.tipo ?? EstadoEnlaceTipo.sinDatos;
      var desde = previo?.desde ?? ahora;
      var fallos = previo?.fallos ?? 0;
      var primerFallo = previo?.primerFallo;
      var caidaAvisada = previo?.caidaAvisada ?? false;
      var ultimoAviso = previo?.ultimoAviso;
      var visto = previo?.visto ?? false;

      if (l.presente) {
        fallos = 0;
        primerFallo = null;
        visto = true;
        final cual = l.nombre.isEmpty ? 'la WAN' : 'la WAN ${l.nombre}';
        if (previo != null && caidaAvisada) {
          alertas.add(AlertaAntena(
            cuando: ahora,
            tipo: 'wan_recuperada',
            nombre: l.nombre.isEmpty ? 'WAN' : l.nombre,
            ip: '',
            texto: 'El internet volvió: $cual está en línea otra vez.',
          ));
        }
        caidaAvisada = false;
        tipo = EstadoEnlaceTipo.enLinea;
        desde = (previo != null && previo.tipo == tipo) ? previo.desde : ahora;
      } else if (!visto) {
        fallos = 0;
        primerFallo = null;
        tipo = EstadoEnlaceTipo.sinDatos;
        desde = previo?.desde ?? ahora;
      } else {
        fallos += 1;
        final inicio = primerFallo ?? ahora;
        primerFallo = inicio;
        final transcurrido = ahora.difference(inicio);
        final confirmada =
            fallos >= confirmacionesCaida && transcurrido >= graciaCaida;

        if (!confirmada) {
          tipo = previo?.tipo ?? EstadoEnlaceTipo.sinDatos;
          desde = previo?.desde ?? inicio;
        } else {
          tipo = EstadoEnlaceTipo.caida;
          desde = inicio;
          if (!caidaAvisada) {
            final puede = permitirAvisos &&
                (ultimoAviso == null ||
                    ahora.difference(ultimoAviso) >= enfriamientoAviso);
            if (puede) {
              final cual = l.nombre.isEmpty ? 'la WAN' : 'la WAN ${l.nombre}';
              alertas.add(AlertaAntena(
                cuando: ahora,
                tipo: 'wan_caida',
                nombre: l.nombre.isEmpty ? 'WAN' : l.nombre,
                ip: '',
                texto: 'Sin internet: $cual no responde. Todos los clientes '
                    'pueden quedar sin servicio.',
              ));
              caidaAvisada = true;
              ultimoAviso = ahora;
            }
          }
        }
      }

      _previos[l.nombre] = _PrevioEnlace(tipo: tipo, desde: desde)
        ..fallos = fallos
        ..primerFallo = primerFallo
        ..caidaAvisada = caidaAvisada
        ..ultimoAviso = ultimoAviso
        ..visto = visto;

      estados.add(EstadoEnlace(
        nombre: l.nombre,
        tipo: tipo,
        desde: desde,
        hayInternet: l.hayInternet,
        detalle: l.detalle,
      ));
    }

    final nombres = lecturas.map((l) => l.nombre).toSet();
    _previos.removeWhere((k, _) => !nombres.contains(k));
    return ResultadoEnlaces(estados: estados, alertas: alertas);
  }
}

// ─────────────────────────────────────────────────────────────
//  Vigilancia de CLIENTES
// ─────────────────────────────────────────────────────────────

/// Cliente que hay que vigilar (lo arma el servicio desde Firestore).
class ClienteVigilado {
  const ClienteVigilado({
    required this.id,
    required this.nombre,
    this.ip = '',
    this.usuarioPpp = '',
    this.plan = '',
  });

  final String id;
  final String nombre;

  /// IP de su antena (`ipatn` / `antenaIp` del cliente).
  final String ip;

  /// Usuario PPPoE (`usuarioatn` / `usuariorouter`), si el cliente es PPPoE.
  final String usuarioPpp;
  final String plan;
}

/// Lo que el router reporta de un cliente en un ciclo.
class LecturaCliente {
  const LecturaCliente({
    required this.id,
    required this.nombre,
    required this.ip,
    required this.presente,
    this.origen = 'ninguno',
    this.detalle = '',
  });

  final String id;
  final String nombre;
  final String ip;
  final bool presente;

  /// `ppp` · `dhcp` · `wifi` · `ping` · `ninguno` (no se pudo confirmar).
  final String origen;
  final String detalle;

  bool get confiable => origen != 'ninguno';

  LecturaCliente conPresencia({
    required bool presente,
    required String origen,
    required String detalle,
  }) =>
      LecturaCliente(
        id: id,
        nombre: nombre,
        ip: ip,
        presente: presente,
        origen: origen,
        detalle: detalle,
      );
}

/// Estado ya evaluado de un cliente.
enum EstadoClienteTipo {
  conectado,
  desconectado,
  sinDatos;

  String get etiqueta => switch (this) {
        EstadoClienteTipo.conectado => 'CONECTADO',
        EstadoClienteTipo.desconectado => 'DESCONECTADO',
        EstadoClienteTipo.sinDatos => 'SIN DATOS',
      };

  bool get esAlarma => this == EstadoClienteTipo.desconectado;
}

class EstadoCliente {
  const EstadoCliente({
    required this.id,
    required this.nombre,
    required this.ip,
    required this.tipo,
    required this.desde,
    this.detalle = '',
  });

  final String id;
  final String nombre;
  final String ip;
  final EstadoClienteTipo tipo;
  final DateTime desde;
  final String detalle;
}

class _PrevioCliente {
  _PrevioCliente({required this.tipo, required this.desde});
  EstadoClienteTipo tipo;
  DateTime desde;
  int fallos = 0;
  DateTime? primerFallo;
  bool caidaAvisada = false;
  DateTime? ultimoAviso;
  bool visto = false;
}

class ResultadoClientes {
  const ResultadoClientes({required this.estados, required this.alertas});
  final List<EstadoCliente> estados;
  final List<AlertaAntena> alertas;
}

/// Vigila que cada cliente **activo** siga conectado.
///
/// Es más tolerante que las antenas (un CPE que reinicia tarda en reconectar):
/// 3 lecturas seguidas + 90 s sin verlo antes de avisar, un aviso por caída y
/// 20 min de enfriamiento. Si nunca se lo vio conectado desde que se abrió el
/// panel, no se avisa (queda SIN DATOS): así los clientes cargados con datos
/// incompletos no generan falsos "se desconectó".
class EvaluadorClientes {
  EvaluadorClientes({
    this.confirmacionesCaida = 3,
    this.graciaCaida = const Duration(seconds: 90),
    this.enfriamientoAviso = const Duration(minutes: 20),
  });

  final int confirmacionesCaida;
  final Duration graciaCaida;
  final Duration enfriamientoAviso;

  final Map<String, _PrevioCliente> _previos = {};

  void reiniciar() => _previos.clear();

  ResultadoClientes evaluar(
    List<LecturaCliente> lecturas, {
    required DateTime ahora,
    bool permitirAvisos = true,
  }) {
    final estados = <EstadoCliente>[];
    final alertas = <AlertaAntena>[];

    for (final l in lecturas) {
      if (!l.confiable) {
        final previo = _previos[l.id];
        estados.add(EstadoCliente(
          id: l.id,
          nombre: l.nombre,
          ip: l.ip,
          tipo: previo?.tipo ?? EstadoClienteTipo.sinDatos,
          desde: previo?.desde ?? ahora,
          detalle: l.detalle,
        ));
        continue;
      }

      final previo = _previos[l.id];
      var tipo = previo?.tipo ?? EstadoClienteTipo.sinDatos;
      var desde = previo?.desde ?? ahora;
      var fallos = previo?.fallos ?? 0;
      var primerFallo = previo?.primerFallo;
      var caidaAvisada = previo?.caidaAvisada ?? false;
      var ultimoAviso = previo?.ultimoAviso;
      var visto = previo?.visto ?? false;

      if (l.presente) {
        fallos = 0;
        primerFallo = null;
        visto = true;
        if (previo != null && caidaAvisada) {
          alertas.add(AlertaAntena(
            cuando: ahora,
            tipo: 'cliente_restablecido',
            nombre: l.nombre,
            ip: l.ip,
            texto: '${l.nombre}${l.ip.isEmpty ? '' : ' (${l.ip})'} '
                'volvió a conectarse.',
          ));
        }
        caidaAvisada = false;
        tipo = EstadoClienteTipo.conectado;
        desde = (previo != null && previo.tipo == tipo) ? previo.desde : ahora;
      } else if (!visto) {
        fallos = 0;
        primerFallo = null;
        tipo = EstadoClienteTipo.sinDatos;
        desde = previo?.desde ?? ahora;
      } else {
        fallos += 1;
        final inicio = primerFallo ?? ahora;
        primerFallo = inicio;
        final transcurrido = ahora.difference(inicio);
        final confirmada =
            fallos >= confirmacionesCaida && transcurrido >= graciaCaida;

        if (!confirmada) {
          tipo = previo?.tipo ?? EstadoClienteTipo.sinDatos;
          desde = previo?.desde ?? inicio;
        } else {
          tipo = EstadoClienteTipo.desconectado;
          desde = inicio;
          if (!caidaAvisada) {
            final puede = permitirAvisos &&
                (ultimoAviso == null ||
                    ahora.difference(ultimoAviso) >= enfriamientoAviso);
            if (puede) {
              alertas.add(AlertaAntena(
                cuando: ahora,
                tipo: 'cliente_caido',
                nombre: l.nombre,
                ip: l.ip,
                texto: '${l.nombre}${l.ip.isEmpty ? '' : ' (${l.ip})'} se '
                    'desconectó: el MikroTik no lo ve hace '
                    '${textoDeDuracion(transcurrido)}.',
              ));
              caidaAvisada = true;
              ultimoAviso = ahora;
            }
          }
        }
      }

      _previos[l.id] = _PrevioCliente(tipo: tipo, desde: desde)
        ..fallos = fallos
        ..primerFallo = primerFallo
        ..caidaAvisada = caidaAvisada
        ..ultimoAviso = ultimoAviso
        ..visto = visto;

      estados.add(EstadoCliente(
        id: l.id,
        nombre: l.nombre,
        ip: l.ip,
        tipo: tipo,
        desde: desde,
        detalle: l.detalle,
      ));
    }

    final ids = lecturas.map((l) => l.id).toSet();
    _previos.removeWhere((k, _) => !ids.contains(k));
    return ResultadoClientes(estados: estados, alertas: alertas);
  }
}

/// Detecta la interfaz WAN a partir de la ruta por defecto.
///
/// RouterOS puede devolver el `gateway` de tres formas distintas según la
/// versión y el tipo de enlace:
///   · `192.168.1.1`        → hay que buscar qué interfaz tiene esa red.
///   · `pppoe-out1`         → el nombre de la interfaz tal cual.
///   · `192.168.1.1%ether1` → IP + interfaz después del `%`.
///
/// Si no hay ruta por defecto (router recién reseteado, o sin internet) se
/// cae a la primera `ether` activa para que el panel igual muestre algo.
String detectarWan({
  required List<Map<String, String>> rutas,
  required List<Map<String, String>> direcciones,
  required List<Map<String, String>> interfaces,
}) {
  final nombres = interfaces
      .map((i) => (i['name'] ?? '').trim())
      .where((n) => n.isNotEmpty)
      .toSet();

  for (final r in rutas) {
    if ((r['dst-address'] ?? '').trim() != '0.0.0.0/0') continue;
    final gateway = (r['gateway'] ?? '').trim();
    if (gateway.isEmpty || gateway.contains('unreachable')) continue;

    // Puede venir más de uno separado por comas: probamos todos.
    for (final parte in gateway.split(',')) {
      final gw = parte.trim();
      if (gw.isEmpty) continue;

      if (gw.contains('%')) {
        final tras = gw.split('%').last.trim();
        if (nombres.contains(tras)) return tras;
      }
      if (nombres.contains(gw)) return gw;

      for (final d in direcciones) {
        final address = (d['address'] ?? '').trim();
        if (address.isEmpty) continue;
        if (AntenasService.ipEnSubred(gw, address)) {
          final iface = (d['interface'] ?? '').trim();
          if (iface.isNotEmpty) return iface;
        }
      }
    }
  }

  // Sin ruta por defecto: la primera ether activa.
  for (final i in interfaces) {
    final tipo = (i['type'] ?? '').toLowerCase();
    if (tipo.contains('ether') && boolRos(i['running'])) {
      return (i['name'] ?? '').trim();
    }
  }
  for (final i in interfaces) {
    if ((i['type'] ?? '').toLowerCase().contains('ether')) {
      return (i['name'] ?? '').trim();
    }
  }
  return '';
}

/// `"true"`/`"false"` (texto) o bool → bool.
bool boolRos(String? valor) {
  final v = (valor ?? '').toString().trim().toLowerCase();
  return v == 'true' || v == 'yes' || v == '1';
}

/// Evento de una antena (alerta o recuperación).
class AlertaAntena {
  const AlertaAntena({
    required this.cuando,
    required this.tipo,
    required this.nombre,
    required this.ip,
    required this.texto,
  });

  /// `apagada` · `encendida` · `reiniciada` · `router_reiniciado` ·
  /// `router_sin_respuesta` · `wan_caida` · `wan_recuperada` ·
  /// `cliente_caido` · `cliente_restablecido`
  final String tipo;
  final String nombre;
  final String ip;
  final String texto;
  final DateTime cuando;

  bool get esProblema =>
      tipo == 'apagada' ||
      tipo == 'reiniciada' ||
      tipo == 'router_reiniciado' ||
      tipo == 'router_sin_respuesta' ||
      tipo == 'wan_caida' ||
      tipo == 'cliente_caido';

  /// Aviso que afecta a TODO el servicio (internet del router).
  bool get esCritico => tipo == 'wan_caida' || tipo == 'router_sin_respuesta';

  String get emoji => switch (tipo) {
        'apagada' => '🔴',
        'encendida' => '🟢',
        'reiniciada' => '🔄',
        'router_reiniciado' => '🛠️',
        'router_sin_respuesta' => '⚠️',
        'wan_caida' => '🌐',
        'wan_recuperada' => '✅',
        'cliente_caido' => '📴',
        'cliente_restablecido' => '📶',
        _ => 'ℹ️',
      };

  Map<String, dynamic> aMapa() => {
        'ts': Timestamp.fromDate(cuando),
        'tipo': tipo,
        'nombre': nombre,
        'ip': ip,
        'texto': texto,
      };

  factory AlertaAntena.desdeMapa(Map<String, dynamic> m) {
    final ts = m['ts'];
    return AlertaAntena(
      cuando: ts is Timestamp ? ts.toDate() : DateTime.now(),
      tipo: (m['tipo'] ?? '').toString(),
      nombre: (m['nombre'] ?? '').toString(),
      ip: (m['ip'] ?? '').toString(),
      texto: (m['texto'] ?? '').toString(),
    );
  }
}

// ─────────────────────────────────────────────────────────────
//  Snapshot del panel
// ─────────────────────────────────────────────────────────────

/// Todo lo que el panel necesita pintar en un ciclo.
class PanelSnapshot {
  const PanelSnapshot({
    required this.cuando,
    this.recursos = MikrotikRecursos.vacio,
    this.interfaces = const [],
    this.muestra,
    this.wan = '',
    this.antenas = const [],
    this.enlaces = const [],
    this.clientes = const [],
    this.alertas = const [],
    this.conectado = false,
    this.host = '',
    this.error,
    this.pista,
  });

  final DateTime cuando;
  final MikrotikRecursos recursos;
  final List<InterfazTrafico> interfaces;
  final MuestraRed? muestra;

  /// Nombre de la interfaz WAN detectada (`ether1`, `pppoe-out1`…).
  final String wan;
  final List<EstadoAntena> antenas;

  /// Estado del enlace a internet (normalmente 1: la WAN del router).
  final List<EstadoEnlace> enlaces;

  /// Estado de cada cliente activo vigilado.
  final List<EstadoCliente> clientes;

  final List<AlertaAntena> alertas;
  final bool conectado;

  /// IP (del túnel o local) a la que se está hablando.
  final String host;
  final String? error;
  final String? pista;

  /// Muestra de red con valor seguro (aunque todavía no haya 2 lecturas).
  MuestraRed get red => muestra ?? MuestraRed.cero(cuando);

  int get antenasEnLinea =>
      antenas.where((a) => a.tipo == EstadoAntenaTipo.enLinea).length;

  int get antenasApagadas =>
      antenas.where((a) => a.tipo == EstadoAntenaTipo.apagada).length;

  int get antenasReiniciadas =>
      antenas.where((a) => a.tipo == EstadoAntenaTipo.reiniciada).length;

  /// Enlace principal (el que se muestra arriba en el semáforo).
  EstadoEnlace? get enlace => enlaces.isEmpty ? null : enlaces.first;

  bool get wanCaida => enlaces.any((e) => e.tipo == EstadoEnlaceTipo.caida);

  bool get hayInternet => enlaces.isNotEmpty && !wanCaida &&
      enlaces.every((e) => e.tipo == EstadoEnlaceTipo.enLinea);

  int get clientesConectados =>
      clientes.where((c) => c.tipo == EstadoClienteTipo.conectado).length;

  int get clientesDesconectados =>
      clientes.where((c) => c.tipo == EstadoClienteTipo.desconectado).length;

  /// Clientes caídos ordenados por tiempo (los más viejos primero).
  List<EstadoCliente> get clientesCaidos =>
      clientes.where((c) => c.tipo == EstadoClienteTipo.desconectado).toList()
        ..sort((a, b) => a.desde.compareTo(b.desde));

  /// Semáforo general del servicio: `ok` · `degradado` · `critico`.
  ///
  /// · critico = sin internet, o TODAS las antenas vigiladas apagadas.
  /// · degradado = alguna antena o algún cliente caído.
  String get salud {
    if (wanCaida) return 'critico';
    final vigiladas = antenas.where((a) => a.tipo != EstadoAntenaTipo.sinDatos);
    if (vigiladas.isNotEmpty && antenasApagadas == vigiladas.length) {
      return 'critico';
    }
    if (antenasApagadas > 0 || clientesDesconectados > 0) return 'degradado';
    return 'ok';
  }

  /// Resumen de una línea para la tarjeta de estado.
  String get resumenServicio {
    final partes = <String>[];
    if (wanCaida) partes.add('SIN INTERNET');
    if (antenasApagadas > 0) {
      partes.add('${antenasApagadas} antena${antenasApagadas == 1 ? '' : 's'} caída${antenasApagadas == 1 ? '' : 's'}');
    }
    if (clientesDesconectados > 0) {
      partes.add('${clientesDesconectados} cliente${clientesDesconectados == 1 ? '' : 's'} sin conexión');
    }
    if (partes.isEmpty) {
      return hayInternet ? 'Todo el servicio está en línea' : 'Servicio estable';
    }
    return partes.join(' · ');
  }
}

// ─────────────────────────────────────────────────────────────
//  ESTADO QUE PUBLICA EL VPS (`monitor_vps/{uid}`)
// ─────────────────────────────────────────────────────────────

/// Lo que el VPS guarda cada minuto en `monitor_vps/{uid}`.
///
/// Es la pieza que mantiene la vigilancia viva con la app CERRADA y el túnel
/// del teléfono apagado: el VPS es el hub WireGuard, así que llega al MikroTik
/// por su IP de túnel y avisa por FCM. El panel lee este documento y, cuando el
/// túnel del teléfono no responde, muestra esto (con la hora del último ciclo
/// del servidor) en vez de quedarse en "sin conexión".
class EstadoMonitorVps {
  const EstadoMonitorVps({
    required this.uid,
    required this.actualizadoEn,
    required this.alcanzable,
    this.motivo = '',
    this.host = '',
    this.salud = 'sinDatos',
    this.resumen = '',
    this.enlaces = const [],
    this.clientesTotal = 0,
    this.clientesConectados = 0,
    this.clientesDesconectados = 0,
    this.clientesSinDatos = 0,
    this.clientesCaidos = const [],
    this.antenasTotal = 0,
    this.antenasEnLinea = 0,
    this.antenasApagadas = 0,
    this.antenasSinDatos = 0,
    this.antenasApagadasDetalle = const [],
    this.alertas = const [],
  });

  final String uid;

  /// Cuándo corrió el último ciclo del VPS (hora del servidor).
  final DateTime actualizadoEn;

  /// false = el VPS no pudo llegar al router (túnel caído o equipo apagado).
  /// En ese caso NO se juzga a nadie: el estado anterior sigue siendo válido.
  final bool alcanzable;
  final String motivo;
  final String host;

  /// `ok` · `degradado` · `critico` (mismo semáforo que el panel local).
  final String salud;
  final String resumen;
  final List<EstadoEnlace> enlaces;

  final int clientesTotal;
  final int clientesConectados;
  final int clientesDesconectados;
  final int clientesSinDatos;
  final List<EstadoCliente> clientesCaidos;

  final int antenasTotal;
  final int antenasEnLinea;
  final int antenasApagadas;
  final int antenasSinDatos;
  final List<EstadoAntena> antenasApagadasDetalle;

  /// Historial corto de avisos (lo último primero).
  final List<AlertaAntena> alertas;

  EstadoEnlace? get enlace => enlaces.isEmpty ? null : enlaces.first;

  bool get wanCaida => enlaces.any((e) => e.tipo == EstadoEnlaceTipo.caida);

  /// Segundos desde el último ciclo del VPS (para "hace 40s" / "hace 3m").
  int get atrasoSegundos =>
      DateTime.now().difference(actualizadoEn).inSeconds.clamp(0, 86400);

  /// El VPS dejó de publicar (cron caído) → el dato ya no es confiable.
  bool get caducado => atrasoSegundos > 300;

  AlertaAntena? get ultimaAlerta => alertas.isEmpty ? null : alertas.first;

  /// Semáforo listo para pintar: si el VPS no llegó al router, no se inventa
  /// una caída (se mantiene el último estado conocido).
  String get estadoTexto {
    if (!alcanzable) return 'SIN CONTACTO CON EL ROUTER';
    if (wanCaida) return 'SIN INTERNET';
    if (salud == 'critico') return 'CRÍTICO';
    if (salud == 'degradado') return 'CON FALLAS';
    return 'EN LÍNEA';
  }

  factory EstadoMonitorVps.desdeMapa(String uid, Map<String, dynamic> m) {
    final enlaces = <EstadoEnlace>[];
    final enlaceM = m['enlace'];
    if (enlaceM is Map) {
      final e = Map<String, dynamic>.from(enlaceM);
      enlaces.add(EstadoEnlace(
        nombre: (e['nombre'] ?? '').toString(),
        tipo: _tipoEnlaceVps((e['tipo'] ?? '').toString()),
        desde: _fechaVps(e['desdeMs'], e['desde']),
        hayInternet: e['internet'] is bool ? e['internet'] as bool : null,
        detalle: (e['detalle'] ?? '').toString(),
      ));
    }

    final cl = m['clientes'] is Map
        ? Map<String, dynamic>.from(m['clientes'] as Map)
        : const <String, dynamic>{};
    final caidos = <EstadoCliente>[];
    for (final item in (cl['caidos'] as List? ?? const []).whereType<Map>()) {
      final c = Map<String, dynamic>.from(item);
      caidos.add(EstadoCliente(
        id: (c['id'] ?? '').toString(),
        nombre: (c['nombre'] ?? '').toString(),
        ip: (c['ip'] ?? '').toString(),
        tipo: EstadoClienteTipo.desconectado,
        desde: _fechaVps(null, c['desde']),
        detalle: (c['detalle'] ?? '').toString(),
      ));
    }

    final an = m['antenas'] is Map
        ? Map<String, dynamic>.from(m['antenas'] as Map)
        : const <String, dynamic>{};
    final apagadas = <EstadoAntena>[];
    for (final item
        in (an['apagadasDetalle'] as List? ?? const []).whereType<Map>()) {
      final a = Map<String, dynamic>.from(item);
      apagadas.add(EstadoAntena(
        id: (a['id'] ?? '').toString(),
        nombre: (a['nombre'] ?? '').toString(),
        ip: (a['ip'] ?? '').toString(),
        tipo: EstadoAntenaTipo.apagada,
        desde: _fechaVps(null, a['desde']),
        detalle: (a['detalle'] ?? '').toString(),
      ));
    }

    final alertas = <AlertaAntena>[];
    for (final item in (m['alertas'] as List? ?? const []).whereType<Map>()) {
      final a = Map<String, dynamic>.from(item);
      alertas.add(AlertaAntena(
        cuando: _fechaVps(a['cuandoMs'], a['cuando']),
        tipo: (a['tipo'] ?? '').toString(),
        nombre: (a['nombre'] ?? '').toString(),
        ip: (a['ip'] ?? '').toString(),
        texto: (a['texto'] ?? '').toString(),
      ));
    }

    return EstadoMonitorVps(
      uid: uid,
      actualizadoEn: _fechaVps(m['actualizadoEn'], m['actualizadoEn']),
      alcanzable: m['alcanzable'] != false,
      motivo: (m['motivo'] ?? '').toString(),
      host: (m['host'] ?? '').toString(),
      salud: (m['salud'] ?? 'sinDatos').toString(),
      resumen: (m['resumen'] ?? '').toString(),
      enlaces: enlaces,
      clientesTotal: _enteroVps(cl['total']),
      clientesConectados: _enteroVps(cl['conectados']),
      clientesDesconectados: _enteroVps(cl['desconectados']),
      clientesSinDatos: _enteroVps(cl['sinDatos']),
      clientesCaidos: caidos,
      antenasTotal: _enteroVps(an['total']),
      antenasEnLinea: _enteroVps(an['enLinea']),
      antenasApagadas: _enteroVps(an['apagadas']),
      antenasSinDatos: _enteroVps(an['sinDatos']),
      antenasApagadasDetalle: apagadas,
      alertas: alertas,
    );
  }
}

/// `EstadoEnlaceTipo` desde el texto que guarda el VPS (`caida`, `enLinea`…).
EstadoEnlaceTipo _tipoEnlaceVps(String texto) => switch (texto.trim()) {
      'enLinea' => EstadoEnlaceTipo.enLinea,
      'caida' => EstadoEnlaceTipo.caida,
      _ => EstadoEnlaceTipo.sinDatos,
    };

int _enteroVps(dynamic v) {
  if (v is num) return v.toInt();
  return int.tryParse('${v ?? ''}') ?? 0;
}

/// Fecha del documento del VPS: epoch ms (`desdeMs`), `Timestamp` o ISO 8601.
DateTime _fechaVps(dynamic ms, dynamic otro) {
  if (ms is num) return DateTime.fromMillisecondsSinceEpoch(ms.toInt());
  if (otro is Timestamp) return otro.toDate();
  if (otro is num) return DateTime.fromMillisecondsSinceEpoch(otro.toInt());
  if (otro is String) {
    final d = DateTime.tryParse(otro);
    if (d != null) return d.toLocal();
  }
  return DateTime.now();
}



/// Resultado de un ciclo del evaluador.
class ResultadoEvaluacion {
  const ResultadoEvaluacion({required this.estados, required this.alertas});
  final List<EstadoAntena> estados;

  /// SOLO los eventos nuevos (los que hay que notificar).
  final List<AlertaAntena> alertas;
}

class _PrevioAntena {
  _PrevioAntena({
    required this.tipo,
    required this.desde,
    this.uptimeEquipo,
  });
  EstadoAntenaTipo tipo;
  DateTime desde;
  Duration? uptimeEquipo;

  /// Ciclos seguidos en los que NO se pudo ver la antena (histéresis: un
  /// solo ciclo perdido no es una antena caída).
  int fallos = 0;

  /// Cuándo empezó la racha de fallos (`null` = se la está viendo).
  DateTime? primerFallo;

  /// Ya le avisamos al usuario de esta caída (así el "volvió" tiene sentido).
  bool caidaAvisada = false;

  /// Alguna vez se la vio EN LÍNEA. Mientras no pase esto, la antena no se
  /// da por caída ni se avisa: las IP de relleno (un cliente creado con una
  /// IP que no existe / que es de otro equipo) se quedan en SIN DATOS en vez
  /// de generar "está en línea / se desconectó" todo el día.
  bool visto = false;

  /// Último aviso emitido para esta antena (enfriamiento anti-spam).
  DateTime? ultimoAviso;
}

/// Lleva el estado entre ciclos y decide CUÁNDO avisar.
///
/// Reglas (pensadas para NO dar falsos positivos):
///  · Una lectura **sin confirmar** ([LecturaAntena.confiable] == false: el
///    MikroTik no contestó ni las tablas ni el ping) no cambia nada: se
///    mantiene el último estado conocido y no se avisa. Antes, un socket
///    caído o un comando que vencía se tomaban como "no responde" y saltaba
///    la notificación de antena apagada cada pocos segundos.
///  · Para declarar **apagada** hacen falta [confirmacionesCaida] ciclos
///    seguidos sin verla **y** que haya pasado [graciaCaida] desde el primer
///    fallo: un ping perdido o un lease que tarda no es una antena caída.
///  · La primera vez que ve una antena **no avisa** (solo pinta el estado);
///    si no, cada vez que abrís el panel saltarían 20 avisos viejos.
///  · "Volvió" solo se avisa si antes avisamos que se cayó.
///  · Avisa "reiniciada" cuando el `uptime` del equipo **baja**: se reinició
///    aunque siga respondiendo.
///  · [enfriamientoAviso] / [enfriamientoReinicio] evitan repetir el aviso de
///    la MISMA antena en poco tiempo cuando la red está inestable.
class EvaluadorAntenas {
  EvaluadorAntenas({
    this.confirmacionesCaida = 3,
    this.graciaCaida = const Duration(seconds: 30),
    this.enfriamientoAviso = const Duration(minutes: 10),
    this.enfriamientoReinicio = const Duration(minutes: 10),
  });

  /// Ciclos seguidos sin ver la antena antes de darla por caída.
  final int confirmacionesCaida;

  /// Tiempo mínimo (reloj real) desde el primer fallo antes de avisar.
  final Duration graciaCaida;

  /// No se repite el aviso de "apagada" de la misma antena antes de esto.
  final Duration enfriamientoAviso;

  /// Ídem para el aviso de "reiniciada".
  final Duration enfriamientoReinicio;

  final Map<String, _PrevioAntena> _previos = {};

  /// Se llama al reconectar o al cambiar de router.
  void reiniciar() => _previos.clear();

  /// Evalúa un ciclo de lecturas.
  ///
  /// [permitirAvisos] en false = este ciclo no sirve para avisar (falló una
  /// lectura clave del router). Se actualizan los contadores y el estado
  /// visible, pero no se manda ninguna notificación de caída: cuando la
  /// lectura vuelva a ser buena, si el problema sigue, se avisa ahí.
  ResultadoEvaluacion evaluar(
    List<LecturaAntena> lecturas, {
    required DateTime ahora,
    bool permitirAvisos = true,
  }) {
    final estados = <EstadoAntena>[];
    final alertas = <AlertaAntena>[];
    final vistos = <String>{};

    for (final l in lecturas) {
      // La clave es el **id** de la antena, no la IP: si dos clientes quedaron
      // con la misma IP de relleno, compartir clave mezclaba sus estados y el
      // panel saltaba de "en línea" a "desconectada" sin que pasara nada.
      final clave = l.id.isNotEmpty ? l.id : l.ip;
      vistos.add(clave);
      final previo = _previos[clave];

      // ── 1. Lectura sin confirmar: no se toca el estado ni se avisa ──
      if (!l.confiable) {
        estados.add(EstadoAntena(
          id: l.id,
          nombre: l.nombre,
          ip: l.ip,
          tipo: previo?.tipo ?? EstadoAntenaTipo.sinDatos,
          desde: previo?.desde ?? ahora,
          mac: l.mac,
          senalDbm: l.senalDbm,
          uptimeEquipo: previo?.uptimeEquipo,
          detalle: l.detalle.isEmpty ? 'sin datos del MikroTik' : l.detalle,
        ));
        continue;
      }

      var tipo = previo?.tipo ?? EstadoAntenaTipo.sinDatos;
      var desde = previo?.desde ?? ahora;
      var fallos = previo?.fallos ?? 0;
      var primerFallo = previo?.primerFallo;
      var caidaAvisada = previo?.caidaAvisada ?? false;
      var ultimoAviso = previo?.ultimoAviso;
      var visto = previo?.visto ?? false;
      var detalle = l.detalle;
      final up = l.uptimeEquipo;

      // ── 2. ¿Reinicio? El uptime del equipo bajó respecto del ciclo previo.
      var reinicio = false;
      final upPrevio = previo?.uptimeEquipo;
      if (l.presente &&
          previo != null &&
          previo.tipo == EstadoAntenaTipo.enLinea &&
          up != null &&
          upPrevio != null &&
          up.inSeconds + 10 < upPrevio.inSeconds) {
        reinicio = true;
      }

      if (l.presente) {
        // ── La antena está: lease DHCP, registro inalámbrico o ping ──
        fallos = 0;
        primerFallo = null;
        visto = true;

        // "Volvió" solo si antes avisamos que se cayó.
        if (previo != null && caidaAvisada) {
          alertas.add(AlertaAntena(
            cuando: ahora,
            tipo: 'encendida',
            nombre: l.nombre,
            ip: l.ip,
            texto: '${l.nombre} (${l.ip}) volvió a estar en línea.',
          ));
        }
        caidaAvisada = false;

        tipo = reinicio ? EstadoAntenaTipo.reiniciada : EstadoAntenaTipo.enLinea;
        desde = (previo != null && previo.tipo == tipo) ? previo.desde : ahora;

        if (reinicio) {
          final puede = permitirAvisos &&
              (ultimoAviso == null ||
                  ahora.difference(ultimoAviso) >= enfriamientoReinicio);
          if (puede) {
            alertas.add(AlertaAntena(
              cuando: ahora,
              tipo: 'reiniciada',
              nombre: l.nombre,
              ip: l.ip,
              texto: '${l.nombre} (${l.ip}) se reinició: el uptime del '
                  'equipo volvió a empezar.',
            ));
            ultimoAviso = ahora;
          }
        }
      } else {
        // ── No se la ve ──
        if (!visto) {
          // NUNCA se la vio en línea desde que se abrió el panel: es el caso
          // de las **IP de relleno** (cliente creado con una IP que no existe,
          // que es de otro equipo o de otro segmento). Antes, a los 30 s de no
          // verla, el panel avisaba "antena desconectada" para todas; ahora
          // queda en SIN DATOS y no se notifica nada.
          fallos = 0;
          primerFallo = null;
          tipo = EstadoAntenaTipo.sinDatos;
          desde = previo?.desde ?? ahora;
          detalle = 'nunca apareció en el MikroTik (¿IP de relleno?)';
        } else {
          // ── Se la vio antes: hay que confirmar la caída antes de alarmar ──
          fallos += 1;
          final inicioCaida = primerFallo ?? ahora;
          primerFallo = inicioCaida;
          final transcurrido = ahora.difference(inicioCaida);
          final confirmada =
              fallos >= confirmacionesCaida && transcurrido >= graciaCaida;

          if (!confirmada) {
            // Todavía puede ser un hipo de la red: se mantiene lo último
            // sabido y NO se avisa (antes se avisaba al primer fallo).
            tipo = previo?.tipo ?? EstadoAntenaTipo.sinDatos;
            desde = previo?.desde ?? inicioCaida;
          } else {
            tipo = EstadoAntenaTipo.apagada;
            desde = inicioCaida;
            // Se avisa UNA sola vez por caída. Si el enfriamiento lo bloquea
            // (la antena venía flapeando) se reintenta en el ciclo siguiente:
            // cuando la antena sigue caída de verdad, el aviso llega igual.
            if (!caidaAvisada) {
              final puede = permitirAvisos &&
                  (ultimoAviso == null ||
                      ahora.difference(ultimoAviso) >= enfriamientoAviso);
              if (puede) {
                alertas.add(AlertaAntena(
                  cuando: ahora,
                  tipo: 'apagada',
                  nombre: l.nombre,
                  ip: l.ip,
                  texto: _textoApagada(l),
                ));
                caidaAvisada = true;
                ultimoAviso = ahora;
              }
            }
          }
        }
      }

      _previos[clave] = _PrevioAntena(
        tipo: tipo,
        desde: desde,
        uptimeEquipo: up ?? previo?.uptimeEquipo,
      )
        ..fallos = fallos
        ..primerFallo = primerFallo
        ..caidaAvisada = caidaAvisada
        ..ultimoAviso = ultimoAviso
        ..visto = visto;

      estados.add(EstadoAntena(
        id: l.id,
        nombre: l.nombre,
        ip: l.ip,
        tipo: tipo,
        desde: desde,
        mac: l.mac,
        senalDbm: l.senalDbm,
        uptimeEquipo: up,
        detalle: detalle,
      ));
    }

    // Las que ya no se consultan (se borró la antena): no se pintan.
    _previos.removeWhere((k, _) => !vistos.contains(k));
    return ResultadoEvaluacion(estados: estados, alertas: alertas);
  }

  /// Texto del aviso, según lo que realmente dijo el MikroTik.
  static String _textoApagada(LecturaAntena l) {
    final quien = '${l.nombre} (${l.ip})';
    if (l.origen == 'ping') {
      return '$quien dejó de responder en el MikroTik: no contesta ping y no '
          'figura en el DHCP. Se apagó o se desconectó de la red.';
    }
    return '$quien dejó de responder en el MikroTik: no aparece en el DHCP ni '
        'en los registros inalámbricos. Se apagó o se desconectó.';
  }
}

/// Título corto de la notificación según el tipo de evento.
///
/// Se separa de `_notificar` para poder testearlo: en la barra del teléfono
/// tiene que leerse claro ("SIN INTERNET", "Juan Pérez sin conexión") y no
/// quedar en un nombre técnico como `ether1`. Se usan emojis distintos para
/// caída y recuperación del enlace, así se distinguen de las antenas.
String tituloNotificacion(AlertaAntena a) {
  return switch (a.tipo) {
    'wan_caida' => '${a.emoji} SIN INTERNET',
    'wan_recuperada' => '${a.emoji} Internet restablecido',
    'cliente_caido' => '${a.emoji} ${a.nombre} sin conexión',
    'cliente_restablecido' => '${a.emoji} ${a.nombre} reconectado',
    'router_reiniciado' => '${a.emoji} MikroTik reiniciado',
    'router_sin_respuesta' => '${a.emoji} MikroTik sin respuesta',
    'apagada' => '${a.emoji} ${a.nombre} apagada',
    'encendida' => '${a.emoji} ${a.nombre} encendida',
    'reiniciada' => '${a.emoji} ${a.nombre} reiniciada',
    _ => '${a.emoji} ${a.nombre}',
  };
}

// ─────────────────────────────────────────────────────────────
//  Servicio (singleton): una sola conexión reutilizada
// ─────────────────────────────────────────────────────────────

/// Panel en vivo + alertas del MikroTik.
///
/// Se usa así desde la pantalla:
/// ```dart
/// final svc = MikrotikPanelService.instance;
/// svc.actualizarAntenas(listaDeAntenasDelUsuario);
/// await for (final s in svc.iniciar(intervalo: const Duration(seconds: 2))) {
///   setState(() => _snap = s);
/// }
/// ```
class MikrotikPanelService {
  MikrotikPanelService._();
  static final MikrotikPanelService instance = MikrotikPanelService._();

  static const String _coleccionMonitor = 'monitor_mikrotik';

  /// Documento que escribe el cron del VPS cada minuto (`monitor_vps/{uid}`).
  static const String _coleccionVps = 'monitor_vps';

  RouterOSClient? _cliente;
  String _host = '';
  bool _conectado = false;

  final EvaluadorAntenas _evaluador = EvaluadorAntenas();
  final EvaluadorEnlaces _evaluadorEnlaces = EvaluadorEnlaces();
  final EvaluadorClientes _evaluadorClientes = EvaluadorClientes();
  final List<MuestraRed> _historial = [];
  final List<AlertaAntena> _alertas = [];
  final StreamController<PanelSnapshot> _salida =
      StreamController<PanelSnapshot>.broadcast();

  /// Catálogo de antenas del usuario (lo manda la pantalla).
  List<AntenaModel> _antenas = const [];

  InterfazTrafico? _wanAnterior;
  DateTime? _cuandoAnterior;
  Duration? _uptimeRouterPrevio;
  Timer? _timer;
  bool _leyendo = false;
  int _ticks = 0;

  /// Último estado bueno de las antenas: se conserva cuando una lectura sale
  /// incompleta, para no vaciar el panel ni disparar avisos falsos.
  List<EstadoAntena> _ultimosEstados = const [];

  /// Lo mismo para el enlace y los clientes.
  List<EstadoEnlace> _ultimosEnlaces = const [];
  List<EstadoCliente> _ultimosClientes = const [];

  /// Catálogo de clientes activos a vigilar (se recarga de Firestore cada
  /// 5 min, o cuando la pantalla llama a [actualizarClientes]).
  List<ClienteVigilado> _clientes = const [];
  DateTime? _clientesCargadosEn;

  /// Último resultado del ping del ROUTER a internet y en qué tick se hizo.
  bool? _internetPrevio;
  int _tickInternet = -999;

  /// Máximo de pings de clientes por ciclo (ventana rotativa, igual que las
  /// antenas): el resto queda sin confirmar y se prueba en el ciclo siguiente.
  static const int _pingsClientesPorCiclo = 6;
  int _pingClientesRotacion = 0;

  /// true si en ESTE ciclo falló una lectura crítica (socket/API caídos).
  /// Sirve para no avisar caídas basándose en un ciclo incompleto.
  bool _falloLectura = false;

  /// Máximo de pings por ciclo: con muchas antenas no se pueden probar todas
  /// sin colgar el panel, así que se rota ([_pingRotacion]) y las que quedan
  /// fuera se dejan **sin confirmar** (nunca "apagadas").
  static const int _pingsPorCiclo = 12;
  int _pingRotacion = 0;

  /// Pantallas que están pidiendo datos (panel = 2 s, VPN = 20 s).
  final Map<Object, Duration> _suscriptores = {};

  /// Últimas 60 muestras (sparkline del gráfico).
  static const int _maxHistorial = 60;

  Stream<PanelSnapshot> get stream => _salida.stream;
  bool get conectado => _conectado;
  String get host => _host;
  List<MuestraRed> get historial => List.unmodifiable(_historial);
  List<AlertaAntena> get alertas => List.unmodifiable(_alertas);

  /// La pantalla avisa qué antenas hay que vigilar (nombre + IP).
  void actualizarAntenas(List<AntenaModel> lista) {
    _antenas = List<AntenaModel>.unmodifiable(lista);
  }

  /// Catálogo de clientes a vigilar. Si nadie lo pasa, el servicio lo carga
  /// solo de Firestore (ver [_cargarClientes]).
  void actualizarClientes(List<ClienteVigilado> lista) {
    _clientes = List<ClienteVigilado>.unmodifiable(lista);
    _clientesCargadosEn = DateTime.now();
  }

  /// Clientes que se están vigilando (para pintar el resumen en pantalla).
  List<ClienteVigilado> get clientesVigilados => List.unmodifiable(_clientes);

  /// Lee de Firestore los clientes que **deberían estar navegando**.
  ///
  /// Solo `status == 'activo'`: los que están en `mora` o `inactivo` pueden
  /// estar cortados a propósito y avisar por ellos sería un falso positivo
  /// (el corte del sistema los deja sin servicio a propósito).
  ///
  /// Se refresca cada 5 min para no golpear Firestore en cada ciclo de 2 s.
  Future<void> _cargarClientes({bool forzar = false}) async {
    final ahora = DateTime.now();
    final cargado = _clientesCargadosEn;
    if (!forzar &&
        cargado != null &&
        ahora.difference(cargado) < const Duration(minutes: 5)) {
      return;
    }
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return;
    try {
      final snap = await FirebaseFirestore.instance
          .collection('clientes')
          .where('propietarioUid', isEqualTo: uid)
          .limit(500)
          .get();
      final lista = <ClienteVigilado>[];
      for (final d in snap.docs) {
        final m = d.data();
        final status = (m['status'] ?? '').toString().trim().toLowerCase();
        if (status.isNotEmpty && status != 'activo') continue;
        final ip = (m['ipatn'] ?? m['antenaIp'] ?? '').toString().trim();
        final ppp = (m['usuarioatn'] ?? m['usuariorouter'] ?? '')
            .toString()
            .trim();
        // Sin IP y sin usuario PPPoE no hay forma de saber si está conectado.
        if (ip.isEmpty && ppp.isEmpty) continue;
        final nombre = ('${m['nombre'] ?? ''} ${m['apellido'] ?? ''}').trim();
        lista.add(ClienteVigilado(
          id: d.id,
          nombre: nombre.isEmpty ? d.id : nombre,
          ip: ip,
          usuarioPpp: ppp,
          plan: (m['planCliente'] ?? '').toString(),
        ));
      }
      _clientes = List<ClienteVigilado>.unmodifiable(lista);
      _clientesCargadosEn = ahora;
      debugPrint('[Panel] ${lista.length} clientes activos para vigilar');
    } catch (e) {
      debugPrint('[Panel] No pude cargar los clientes: $e');
      _clientesCargadosEn = ahora; // no reintentar en cada ciclo
    }
  }

  // ── Conexión ──────────────────────────────────────────────

  /// Resuelve IP + credenciales que ya están guardadas en Firebase.
  ///
  /// Preferencia: si el túnel está conectado → `mikrotikTunelIp` (10.50.50.Y).
  /// Si no → `mikrotikIp` (la LAN), que sirve cuando estás en la misma WiFi.
  Future<({String host, String usuario, String clave})> _credenciales() async {
    final cfg = await VpsService.obtenerConfig();
    if (cfg == null) {
      throw PanelException(
        'No hay configuración del MikroTik guardada',
        pista: 'Andá a Config. MikroTik, cargá la IP y el usuario/clave, '
            'y volvé a abrir el panel.',
      );
    }
    final usuario = (cfg['mikrotikUser'] ?? '').toString().trim();
    final clave = (cfg['mikrotikPass'] ?? '').toString();
    final tunel = (cfg['mikrotikTunelIp'] ?? '').toString().trim();
    final tunelAsignada =
        (cfg['mikrotikTunelIpAsignada'] ?? '').toString().trim();
    final local = (cfg['mikrotikIp'] ?? '').toString().trim();

    if (usuario.isEmpty || clave.isEmpty) {
      throw PanelException(
        'Faltan el usuario o la clave del MikroTik',
        pista: 'Guardalos en Config. MikroTik. El panel los usa para entrar '
            'por la API 8728 (no son los de tu cuenta de la app).',
      );
    }

    final ipTunel = tunel.isNotEmpty ? tunel : tunelAsignada;
    VpnStatus vpn = VpnStatus.disconnected;
    try {
      vpn = await VpnController.instance.status();
    } catch (e) {
      debugPrint('[Panel] No pude leer el estado del túnel: $e');
    }

    final host = (vpn == VpnStatus.connected && ipTunel.isNotEmpty)
        ? ipTunel
        : (local.isNotEmpty ? local : ipTunel);

    if (host.isEmpty) {
      throw PanelException(
        'No sé a qué IP del MikroTik conectarme',
        pista: 'Cargá la IP del router o registrá el MikroTik en '
            'Configurar VPN para que el VPS te asigne la IP del túnel.',
      );
    }
    return (host: host, usuario: usuario, clave: clave);
  }

  /// Conecta (o devuelve la conexión ya abierta).
  Future<void> conectar({bool forzar = false}) async {
    if (!forzar && _cliente != null && _cliente!.isConnected) return;

    final cred = await _credenciales();
    final cambiaDeRouter = _host.isNotEmpty && _host != cred.host;
    _host = cred.host;
    if (cambiaDeRouter) {
      // Otro router: los estados y avisos del anterior no aplican (si no,
      // la misma IP podía "revivir" como encendida/apagada sin motivo).
      _evaluador.reiniciar();
      _evaluadorEnlaces.reiniciar();
      _evaluadorClientes.reiniciar();
      _uptimeRouterPrevio = null;
      _ultimosEstados = const [];
      _ultimosEnlaces = const [];
      _ultimosClientes = const [];
      _internetPrevio = null;
      _tickInternet = -999;
      _pingRotacion = 0;
      _pingClientesRotacion = 0;
      _clientesCargadosEn = null;
    }

    await _cerrarSilencioso();

    final cliente = RouterOSClient(
      host: cred.host,
      user: cred.usuario,
      password: cred.clave,
      port: 8728,
      defaultTimeout: const Duration(seconds: 8),
      heartbeatInterval: const Duration(seconds: 20),
    );

    try {
      await cliente.connect().timeout(const Duration(seconds: 12));
      _cliente = cliente;
      _conectado = true;
      debugPrint('[Panel] Conectado a $host:8728');
    } on TimeoutException {
      cliente.close();
      throw PanelException(
        'El MikroTik ($host) no contestó en 12 s',
        pista: 'Revisá en este orden: (1) el túnel WireGuard prendido, '
            '(2) "/ip service api" habilitado en el router (puerto 8728), '
            '(3) la regla de firewall que acepta la subred 10.50.50.0/24, '
            '(4) que la IP del túnel del router sea la misma que muestra la app.',
      );
    } catch (e) {
      cliente.close();
      final msg = e.toString().toLowerCase();
      final esLogin = msg.contains('login') ||
          msg.contains('password') ||
          msg.contains('auth') ||
          msg.contains('cannot log in');
      throw PanelException(
        esLogin
            ? 'Usuario o clave del MikroTik incorrectos'
            : 'No pude conectarme a $host:8728',
        pista: esLogin
            ? 'Corregilos en Config. MikroTik. Ojo: es el usuario del ROUTER, '
                'no el de la app.'
            : 'El teléfono no llega al router. Con el túnel arriba debería '
                'entrar a $host; si estás en la WiFi, revisá que el servicio '
                'api esté habilitado en el MikroTik.',
      );
    }
  }

  /// Ejecuta un comando de SOLO LECTURA. Nunca tira: si el path no existe
  /// (por ejemplo la tabla wifi en RouterOS v6) devuelve lista vacía.
  ///
  /// [critico] marca las lecturas sin las cuales NO se puede juzgar a las
  /// antenas (recursos, interfaces, leases): si una de esas falla se anota en
  /// [_falloLectura] y el ciclo no sirve para avisar caídas, porque lo más
  /// probable es que el problema sea la conexión y no las antenas.
  Future<List<Map<String, String>>> _exec(
    String path, {
    Map<String, String>? params,
    List<String>? queries,
    bool critico = false,
  }) async {
    final cliente = _cliente;
    if (cliente == null || !cliente.isConnected) {
      if (critico) _falloLectura = true;
      return const [];
    }
    try {
      return await cliente
          .execute(path, params: params, queries: queries)
          .timeout(const Duration(seconds: 8));
    } catch (e) {
      if (critico) _falloLectura = true;
      debugPrint('[Panel] $path falló: $e');
      return const [];
    }
  }

  Future<void> _cerrarSilencioso() async {
    try {
      _cliente?.close();
    } catch (_) {
      // Si el socket ya estaba muerto, no importa.
    }
    _cliente = null;
    _conectado = false;
  }

  /// Corta la conexión y los ciclos automáticos.
  ///
  /// Está **referenciado por pantalla**: el panel pide 2 s y VPN · Antenas
  /// pide 20 s. Si el panel se cierra, el vigía de fondo sigue con 20 s; el
  /// socket solo se cierra cuando no queda ninguna pantalla usándolo.
  Future<void> detener({Object? quien}) async {
    _suscriptores.remove(quien ?? _salida);
    if (_suscriptores.isNotEmpty) {
      _reiniciarTimer();
      return;
    }
    _timer?.cancel();
    _timer = null;
    await _cerrarSilencioso();
  }

  // ── Ciclos automáticos ───────────────────────────────────

  /// Arranca los ciclos y devuelve el stream.
  ///
  /// [quien] identifica a la pantalla que pide los datos (normalmente
  /// `this` del State). Si hay varias pantallas, se usa el intervalo más
  /// corto y cada una puede darse de baja con [detener].
  Stream<PanelSnapshot> iniciar({
    Object? quien,
    Duration intervalo = const Duration(seconds: 2),
  }) {
    _suscriptores[quien ?? _salida] = intervalo;
    _reiniciarTimer();
    unawaited(_ciclo());
    return stream;
  }

  void _reiniciarTimer() {
    _timer?.cancel();
    if (_suscriptores.isEmpty) {
      _timer = null;
      return;
    }
    var menor = const Duration(minutes: 1);
    for (final d in _suscriptores.values) {
      if (d < menor) menor = d;
    }
    _timer = Timer.periodic(menor, (_) => _ciclo());
  }

  Future<void> _ciclo() async {
    if (_leyendo) return;
    _leyendo = true;
    try {
      final snap = await leer();
      if (!_salida.isClosed) _salida.add(snap);
    } catch (e) {
      final ahora = DateTime.now();
      final err = e is PanelException ? e : PanelException('$e');
      debugPrint('[Panel] Ciclo con error: ${err.mensaje}');
      if (!_salida.isClosed) {
        _salida.add(PanelSnapshot(
          cuando: ahora,
          host: _host,
          // Se mantiene el último estado conocido de las antenas: si el
          // túnel se cayó o el router no contesta, el panel NO debe mostrar
          // "todo apagado" (ese era el falso positivo de las notificaciones).
          antenas: _ultimosEstados,
          enlaces: _ultimosEnlaces,
          clientes: _ultimosClientes,
          alertas: List<AlertaAntena>.unmodifiable(_alertas),
          error: err.mensaje,
          pista: err.pista,
        ));
      }
      // Si la conexión se cayó, el próximo ciclo vuelve a intentar solo.
      await _cerrarSilencioso();
    } finally {
      _leyendo = false;
    }
  }

  // ── Lectura del router ───────────────────────────────────

  /// Una lectura completa: recursos, interfaces, WAN, antenas y alertas.
  Future<PanelSnapshot> leer() async {
    final ahora = DateTime.now();
    await conectar();
    _falloLectura = false;

    final res = await _exec('/system/resource/print', critico: true);
    final ifaces = await _exec('/interface/print', critico: true);
    final rutas = await _exec('/ip/route/print');
    final dirs = await _exec('/ip/address/print');
    final leases = await _exec('/ip/dhcp-server/lease/print', critico: true);

    // Tabla de registros inalámbricos: RouterOS v7 (paquete wifi) y
    // v6/legacy (wireless). La que no existe devuelve lista vacía.
    var wifi = await _exec('/interface/wifi/registration-table/print');
    if (wifi.isEmpty) {
      wifi = await _exec('/interface/wireless/registration-table/print');
    }

    // Sesiones PPPoE activas: la forma más fiable de saber si un cliente
    // PPPoE está conectado. Se lee "seguro" (ok/filas) porque en un RouterOS
    // sin el paquete PPP el path no existe, y eso NO debe contar como fallo
    // del ciclo ni hacer creer que todos los clientes se desconectaron.
    final pppRes = await _execSeguro('/ppp/active/print');

    final recursos =
        res.isNotEmpty ? MikrotikRecursos.desdeMap(res.first) : MikrotikRecursos.vacio;
    final wan = detectarWan(rutas: rutas, direcciones: dirs, interfaces: ifaces);

    final interfaces = ifaces.map((i) {
      final nombre = (i['name'] ?? '').trim();
      return InterfazTrafico(
        nombre: nombre,
        tipo: (i['type'] ?? '').trim(),
        activa: boolRos(i['running']),
        rxBytes: bytesDesdeTexto(i['rx-byte'] ?? '0'),
        txBytes: bytesDesdeTexto(i['tx-byte'] ?? '0'),
        esWan: nombre.isNotEmpty && nombre == wan,
        comentario: (i['comment'] ?? '').trim(),
      );
    }).toList();

    final muestra = _calcularMuestra(interfaces, ahora, wan);
    final lecturas = await _leerAntenas(leases, wifi);

    // ── Enlace a internet (WAN + ping del router) ──
    final enlace = await _leerEnlace(ifaces, wan);
    final evaluadoEnlace = _evaluadorEnlaces.evaluar(
      [enlace],
      ahora: ahora,
      permitirAvisos: !_falloLectura,
    );
    _ultimosEnlaces = evaluadoEnlace.estados;

    // ── Clientes activos ──
    await _cargarClientes();
    final lecturasClientes = await _leerClientes(
      _clientes,
      pppRes.filas,
      leases,
      wifi,
      pppOk: pppRes.ok,
    );
    final evaluadoClientes = _evaluadorClientes.evaluar(
      lecturasClientes,
      ahora: ahora,
      // Si el internet del router está caído, los clientes se caen como
      // CONSECUENCIA: ya se avisó la WAN y no se repite cliente por cliente.
      permitirAvisos: !_falloLectura && enlace.presente,
    );
    _ultimosClientes = evaluadoClientes.estados;

    // Si falló una lectura crítica (socket muerto, API que no contesta) el
    // ciclo NO sirve para avisar caídas: se sigue evaluando para que el panel
    // no se quede congelado, pero sin notificar. Así una caída del túnel o un
    // MikroTik saturado no se convierte en 20 avisos de "antena desconectada".
    final evaluado = _evaluador.evaluar(
      lecturas,
      ahora: ahora,
      permitirAvisos: !_falloLectura,
    );
    _ultimosEstados = evaluado.estados;

    // ¿Se reinició el propio router? (uptime hacia atrás)
    final alertas = <AlertaAntena>[
      // Primero la causa raíz: si no hay internet, todo lo demás es consecuencia.
      ...evaluadoEnlace.alertas,
      ...evaluado.alertas,
      ...evaluadoClientes.alertas,
    ];
    final uptime = recursos.uptime;
    if (!_falloLectura &&
        _uptimeRouterPrevio != null &&
        uptime.inSeconds > 0 &&
        uptime.inSeconds + 30 < _uptimeRouterPrevio!.inSeconds) {
      alertas.add(AlertaAntena(
        cuando: ahora,
        tipo: 'router_reiniciado',
        nombre: 'MikroTik',
        ip: _host,
        texto: 'El MikroTik ($_host) se reinició: su uptime volvió a '
            'empezar. Las antenas pueden tardar un minuto en reconectar.',
      ));
    }
    if (uptime.inSeconds > 0) _uptimeRouterPrevio = uptime;

    for (final a in alertas) {
      _alertas.insert(0, a);
      unawaited(_notificar(a));
    }
    if (_alertas.length > 50) _alertas.removeRange(50, _alertas.length);

    final snap = PanelSnapshot(
      cuando: ahora,
      recursos: recursos,
      interfaces: interfaces,
      muestra: muestra,
      wan: wan,
      antenas: evaluado.estados,
      enlaces: evaluadoEnlace.estados,
      clientes: evaluadoClientes.estados,
      alertas: List<AlertaAntena>.unmodifiable(_alertas),
      conectado: _conectado,
      host: _host,
    );

    // Se guarda en Firestore cada 20 s (y siempre que haya un evento) para
    // que el estado quede aunque cierres la app: 10 ticks × 2 s.
    _ticks++;
    if (alertas.isNotEmpty || _ticks % 10 == 1) unawaited(_persistir(snap));
    return snap;
  }

  /// Mbps de la WAN comparando con la lectura anterior (delta de contadores).
  MuestraRed _calcularMuestra(
    List<InterfazTrafico> interfaces,
    DateTime ahora,
    String wan,
  ) {
    if (interfaces.isEmpty) return MuestraRed.cero(ahora);

    final actual = wan.isEmpty
        ? interfaces.first
        : interfaces.firstWhere((i) => i.esWan, orElse: () => interfaces.first);

    final anterior = _wanAnterior;
    final desde = _cuandoAnterior;
    _wanAnterior = actual;
    _cuandoAnterior = ahora;

    if (anterior == null || desde == null) return MuestraRed.cero(ahora);

    final delta = ahora.difference(desde);
    final muestra = MuestraRed(
      rxMbps: mbpsDesdeDelta(anterior.rxBytes, actual.rxBytes, delta),
      txMbps: mbpsDesdeDelta(anterior.txBytes, actual.txBytes, delta),
      cuando: ahora,
      rxBytes: actual.rxBytes,
      txBytes: actual.txBytes,
    );
    _historial.add(muestra);
    if (_historial.length > _maxHistorial) _historial.removeAt(0);
    return muestra;
  }

  /// Cruza el catálogo de antenas con lo que ve el router.
  ///
  /// Orden de confianza para decir "está en línea":
  ///   1. lease DHCP `bound`
  ///   2. registro en la tabla inalámbrica
  ///   3. **ping** (IP fija / router que no es el AP): así no se marcan
  ///      como caídas antenas que en realidad responden.
  ///
  /// Lo importante: si NADA de eso contesta, la lectura queda **sin
  /// confirmar** ([LecturaAntena.origen] == `ninguno`) y el evaluador no la
  /// usa para declarar una caída. Antes, un ping que vencía o un error de la
  /// API se devolvían como "no está" y el panel avisaba falsas caídas cada
  /// pocos segundos. Tampoco se marcan caídas las antenas que quedan fuera de
  /// la ventana de ping: quedan sin confirmar y se prueban en el ciclo
  /// siguiente (ventana rotativa).
  ///
  /// Las antenas **sin IP** o con la **IP repetida** en el catálogo (por
  /// ejemplo una IP de relleno puesta para que el campo no quede vacío) se
  /// devuelven también como `ninguno`, con un detalle que lo explica: se ven
  /// en el panel como SIN DATOS pero nunca disparan un aviso.
  Future<List<LecturaAntena>> _leerAntenas(
    List<Map<String, String>> leases,
    List<Map<String, String>> wifi,
  ) async {
    final salida = <LecturaAntena>[];
    // Índice en [salida] + IP + texto base de las que hay que probar por ping.
    final pendientes = <({int indice, String ip, String base})>[];

    // Cuántas antenas del catálogo comparten la misma IP. Cuando son 2 o más
    // (el caso típico es poner la misma IP de relleno en varios clientes para
    // no dejar el campo vacío) NO se vigilan: ninguna se marca en línea ni se
    // avisa de su caída, porque el dato no identifica a la antena.
    final repetidas = <String, int>{};
    for (final a in _antenas) {
      final ip = a.ip.trim();
      if (ip.isEmpty) continue;
      repetidas[ip] = (repetidas[ip] ?? 0) + 1;
    }

    for (final antena in _antenas) {
      final ip = antena.ip.trim();
      if (ip.isEmpty) {
        // Sin IP no hay nada que cruzar: se muestra en el panel como SIN
        // DATOS, pero no cuenta como caída ni genera avisos.
        salida.add(LecturaAntena(
          id: antena.id,
          nombre: antena.nombre,
          ip: '',
          presente: false,
          origen: 'ninguno',
          detalle: 'sin IP configurada (no se vigila)',
        ));
        continue;
      }

      if ((repetidas[ip] ?? 0) > 1) {
        // IP repetida en el catálogo: no se puede saber cuál antena es, así
        // que no se usa ni para "en línea" ni para avisar de una caída.
        salida.add(LecturaAntena(
          id: antena.id,
          nombre: antena.nombre,
          ip: ip,
          presente: false,
          origen: 'ninguno',
          detalle: 'IP repetida en el catálogo (no se vigila)',
        ));
        continue;
      }

      Map<String, String>? lease;
      for (final l in leases) {
        if ((l['address'] ?? '').trim() == ip) {
          lease = l;
          break;
        }
      }
      final mac = (lease?['mac-address'] ?? '').trim();
      final estadoLease = (lease?['status'] ?? '').trim().toLowerCase();
      final leaseOk = estadoLease == 'bound';

      Map<String, String>? registro;
      for (final w in wifi) {
        final wMac = (w['mac-address'] ?? '').trim().toLowerCase();
        final wIp = (w['last-ip'] ?? w['address'] ?? '').trim();
        final coincideMac =
            mac.isNotEmpty && wMac.isNotEmpty && wMac == mac.toLowerCase();
        final coincideIp = wIp.isNotEmpty && wIp == ip;
        if (coincideMac || coincideIp) {
          registro = w;
          break;
        }
      }

      final uptimeTexto = (registro?['uptime'] ?? '').trim();
      final uptimeEquipo =
          uptimeTexto.isEmpty ? null : durationDesdeUptime(uptimeTexto);

      if (leaseOk || registro != null) {
        salida.add(LecturaAntena(
          id: antena.id,
          nombre: antena.nombre,
          ip: ip,
          presente: true,
          origen: leaseOk ? 'dhcp' : 'wifi',
          mac: mac.isNotEmpty ? mac : (registro?['mac-address'] ?? '').trim(),
          senalDbm: _senalDbm(registro),
          uptimeEquipo: uptimeEquipo,
          detalle: _detalleAntena(lease, estadoLease, registro),
        ));
        continue;
      }

      // Sin lease activo ni registro: hay que preguntarle al router por ping.
      final base = lease == null
          ? 'no figura en el DHCP ni en los inalámbricos'
          : 'lease DHCP ${estadoLease.isEmpty ? 'inactivo' : estadoLease}';
      pendientes.add((indice: salida.length, ip: ip, base: base));
      salida.add(LecturaAntena(
        id: antena.id,
        nombre: antena.nombre,
        ip: ip,
        presente: false,
        origen: 'ninguno', // se completa con el ping
        mac: mac.isNotEmpty ? mac : (registro?['mac-address'] ?? '').trim(),
        senalDbm: _senalDbm(registro),
        uptimeEquipo: uptimeEquipo,
        detalle: 'sin datos del MikroTik',
      ));
    }

    if (pendientes.isEmpty) return salida;

    // Ping en ventana ROTATIVA: como máximo [_pingsPorCiclo] por ciclo para
    // que el panel no se cuelgue cuando hay muchas antenas. Antes las que
    // sobraban quedaban como "apagadas" sin haberlas probado; ahora quedan
    // SIN CONFIRMAR y se prueban en el ciclo siguiente.
    final inicio = _pingRotacion % pendientes.length;
    final cuantas = pendientes.length < _pingsPorCiclo
        ? pendientes.length
        : _pingsPorCiclo;

    for (var k = 0; k < cuantas; k++) {
      final p = pendientes[(inicio + k) % pendientes.length];
      final actual = salida[p.indice];
      final vivo = await _ping(p.ip);

      if (vivo == null) {
        // No se pudo preguntar (socket caído, API sin respuesta): se deja sin
        // confirmar. Es la diferencia clave con el bug anterior, que lo tomaba
        // como "no responde" y notificaba una caída que nunca ocurrió.
        salida[p.indice] = actual.conPresencia(
          presente: false,
          origen: 'ninguno',
          detalle: 'sin datos del MikroTik',
        );
        continue;
      }

      salida[p.indice] = actual.conPresencia(
        presente: vivo,
        origen: 'ping',
        detalle: vivo
            ? 'responde ping (sin lease)'
            : '${p.base} y no responde ping',
      );
    }

    _pingRotacion = (inicio + cuantas) % pendientes.length;
    return salida;
  }

  /// Como [_exec] pero distingue **tabla vacía** de **no se pudo leer**.
  ///
  /// Se usa con tablas opcionales: `/ppp/active` no existe si el router no
  /// tiene el paquete PPP, y ese error no debe contar como fallo del ciclo ni
  /// hacer creer que todos los clientes se desconectaron.
  Future<({List<Map<String, String>> filas, bool ok})> _execSeguro(
    String path,
  ) async {
    final cliente = _cliente;
    if (cliente == null || !cliente.isConnected) {
      return (filas: const <Map<String, String>>[], ok: false);
    }
    try {
      final filas =
          await cliente.execute(path).timeout(const Duration(seconds: 8));
      return (filas: filas, ok: true);
    } catch (e) {
      debugPrint('[Panel] $path no se pudo leer (se ignora): $e');
      return (filas: const <Map<String, String>>[], ok: false);
    }
  }

  /// Arma la lectura del enlace: interfaz WAN arriba **y** salida a internet.
  ///
  /// Se combinan las dos señales a propósito: la interfaz puede estar
  /// `running` y el proveedor caído (o al revés, PPPoE caído pero el puerto
  /// arriba). Si falta una de las dos, no se puede juzgar el enlace.
  Future<LecturaEnlace> _leerEnlace(
    List<Map<String, String>> ifaces,
    String wan,
  ) async {
    bool? activa;
    if (wan.isNotEmpty) {
      for (final i in ifaces) {
        if ((i['name'] ?? '').trim() == wan) {
          activa = boolRos(i['running']);
          break;
        }
      }
    }

    // Si la interfaz está abajo, no se gasta un ping: ya sabemos que por ahí
    // no hay internet.
    final internet = activa == false ? false : await _pingInternet();

    final detalle = activa == false
        ? 'interfaz abajo'
        : (internet == false ? 'sin salida a internet' : '');
    return LecturaEnlace(
      nombre: wan,
      activa: activa,
      hayInternet: internet,
      detalle: detalle,
    );
  }

  /// ¿El ROUTER llega a internet? (ping desde el router a 8.8.8.8 / 1.1.1.1)
  ///
  /// Se refresca cada 4 ticks (≈8 s con el panel abierto) para no meter 2-6 s
  /// de ping en cada ciclo de 2 s; entre medio se reusa el último resultado.
  /// Devuelve `null` cuando no se pudo preguntar: eso NUNCA se toma como
  /// caída (misma regla que las antenas).
  Future<bool?> _pingInternet() async {
    if (_internetPrevio != null && _ticks - _tickInternet < 4) {
      return _internetPrevio;
    }

    final a = await _ping('8.8.8.8');
    bool? valor = a;
    if (a != true) {
      final b = await _ping('1.1.1.1');
      if (b == true) {
        valor = true;
      } else if (a == false && b == false) {
        valor = false; // el router contestó y ningún destino respondió
      } else {
        valor = null; // no se pudo preguntar: no se inventa una caída
      }
    }
    if (valor != null) {
      _internetPrevio = valor;
      _tickInternet = _ticks;
    }
    return valor;
  }

  /// Cruza el catálogo de clientes con lo que ve el router.
  ///
  /// Orden de confianza (el primero que conteste gana):
  ///   1. sesión PPPoE activa (`/ppp/active`)
  ///   2. lease DHCP `bound`
  ///   3. registro en la tabla inalámbrica
  ///   4. **ping** (IP fija), en ventana rotativa de [_pingsClientesPorCiclo]
  ///
  /// Si nada de eso confirma, la lectura queda con `origen: 'ninguno'` y el
  /// evaluador NO la usa para declarar una caída: igual que las antenas, un
  /// cliente sin dato no se reporta como desconectado.
  Future<List<LecturaCliente>> _leerClientes(
    List<ClienteVigilado> clientes,
    List<Map<String, String>> ppp,
    List<Map<String, String>> leases,
    List<Map<String, String>> wifi, {
    required bool pppOk,
  }) async {
    if (clientes.isEmpty) return const [];

    final pppNombres = <String>{};
    for (final s in ppp) {
      final n = (s['name'] ?? '').trim().toLowerCase();
      if (n.isNotEmpty) pppNombres.add(n);
    }

    final leasesPorIp = <String, Map<String, String>>{};
    for (final l in leases) {
      final ip = (l['address'] ?? '').trim();
      if (ip.isNotEmpty) leasesPorIp[ip] = l;
    }
    final wifiPorIp = <String, Map<String, String>>{};
    for (final r in wifi) {
      final ip = (r['last-ip'] ?? r['address'] ?? '').trim();
      if (ip.isNotEmpty) wifiPorIp[ip] = r;
    }

    final salida = <LecturaCliente>[];
    final pendientes = <({int indice, String ip})>[];

    for (final c in clientes) {
      final ip = c.ip;
      final usuario = c.usuarioPpp.toLowerCase();

      if (usuario.isNotEmpty && pppOk && pppNombres.contains(usuario)) {
        salida.add(LecturaCliente(
          id: c.id,
          nombre: c.nombre,
          ip: ip,
          presente: true,
          origen: 'ppp',
          detalle: 'sesión PPPoE activa',
        ));
        continue;
      }

      final lease = ip.isEmpty ? null : leasesPorIp[ip];
      if (lease != null &&
          (lease['status'] ?? '').trim().toLowerCase() == 'bound') {
        salida.add(LecturaCliente(
          id: c.id,
          nombre: c.nombre,
          ip: ip,
          presente: true,
          origen: 'dhcp',
          detalle: 'lease DHCP activo',
        ));
        continue;
      }

      final reg = ip.isEmpty ? null : wifiPorIp[ip];
      if (reg != null) {
        salida.add(LecturaCliente(
          id: c.id,
          nombre: c.nombre,
          ip: ip,
          presente: true,
          origen: 'wifi',
          detalle: 'registrado en el inalámbrico',
        ));
        continue;
      }

      if (ip.isEmpty) {
        // Cliente PPPoE sin IP: solo se puede juzgar si la tabla PPP se pudo
        // leer. Si el router no tiene paquete PPP, queda SIN DATOS.
        final confiable = usuario.isNotEmpty && pppOk;
        salida.add(LecturaCliente(
          id: c.id,
          nombre: c.nombre,
          ip: ip,
          presente: false,
          origen: confiable ? 'ppp' : 'ninguno',
          detalle: confiable
              ? 'sin sesión PPPoE'
              : 'sin IP ni sesión PPPoE (no se vigila)',
        ));
        continue;
      }

      // Sin PPPoE / lease / wifi: se prueba por ping (rotativo).
      salida.add(LecturaCliente(
        id: c.id,
        nombre: c.nombre,
        ip: ip,
        presente: false,
        origen: 'ninguno',
        detalle: 'pendiente de ping',
      ));
      pendientes.add((indice: salida.length - 1, ip: ip));
    }

    if (pendientes.isEmpty) return salida;

    final inicio = _pingClientesRotacion % pendientes.length;
    final cuantas = pendientes.length < _pingsClientesPorCiclo
        ? pendientes.length
        : _pingsClientesPorCiclo;

    for (var k = 0; k < cuantas; k++) {
      final p = pendientes[(inicio + k) % pendientes.length];
      final actual = salida[p.indice];
      final vivo = await _ping(p.ip);
      salida[p.indice] = actual.conPresencia(
        presente: vivo == true,
        origen: vivo == null ? 'ninguno' : 'ping',
        detalle: vivo == null
            ? 'sin datos del MikroTik'
            : (vivo ? 'responde ping' : 'no responde ping'),
      );
    }

    _pingClientesRotacion = (inicio + cuantas) % pendientes.length;
    return salida;
  }

  /// Ping desde el router a una IP (respaldo del lease y prueba de internet).
  ///
  /// `true` = contestó · `false` = el router dice que NO está ·
  /// `null` = **no se pudo preguntar** (sin conexión, timeout, error de la
  /// API). El `null` es la clave del arreglo: antes cualquier error devolvía
  /// `false` y la antena se marcaba "apagada" aunque el problema fuera el
  /// túnel o la API saturada, lo que disparaba notificaciones cada pocos
  /// segundos.
  Future<bool?> _ping(String ip) async {
    final cliente = _cliente;
    if (cliente == null || !cliente.isConnected) return null;
    try {
      final r = await cliente
          .execute('/ping', params: {'address': ip, 'count': '2'})
          .timeout(const Duration(seconds: 3));
      for (final m in r) {
        if ((m['time'] ?? '').isNotEmpty) return true;
      }
      // El router contestó el comando y no hubo respuesta: sí está caída.
      return false;
    } on TimeoutException {
      debugPrint('[Panel] ping a $ip venció: lectura sin confirmar');
      return null;
    } catch (e) {
      debugPrint('[Panel] ping a $ip falló: $e');
      return null;
    }
  }

  /// `signal-strength: "-56dBm@6Mbps"` (wireless) o `signal: "-56"` (wifi).
  int? _senalDbm(Map<String, String>? registro) {
    if (registro == null) return null;
    final texto =
        (registro['signal-strength'] ?? registro['signal'] ?? '').trim();
    if (texto.isEmpty) return null;
    final m = RegExp(r'-?\d+').firstMatch(texto);
    if (m == null) return null;
    return int.tryParse(m.group(0) ?? '');
  }

  String _detalleAntena(
    Map<String, String>? lease,
    String estadoLease,
    Map<String, String>? registro,
  ) {
    if (registro != null) {
      final iface = (registro['interface'] ?? '').trim();
      return iface.isEmpty ? 'registrada en el inalámbrico' : 'en $iface';
    }
    if (lease == null) return 'no figura en el MikroTik';
    if (estadoLease == 'bound') return 'lease DHCP activo';
    return 'lease DHCP ${estadoLease.isEmpty ? 'inactivo' : estadoLease}';
  }

  // ── Avisos y persistencia ────────────────────────────────

  /// Notificación local (aparece con la app abierta o en segundo plano).
  Future<void> _notificar(AlertaAntena a) async {
    try {
      await NotificacionesService.instance.mostrarNotificacion(
        id: _idNotificacion('${a.nombre}|${a.ip}|${a.tipo}'),
        titulo: tituloNotificacion(a),
        cuerpo: a.texto,
      );
    } catch (e) {
      debugPrint('[Panel] No pude mostrar la notificación: $e');
    }
  }

  /// id estable por antena+evento (así el mismo aviso no se apila).
  int _idNotificacion(String clave) {
    var h = 0;
    for (final c in clave.codeUnits) {
      h = (h * 31 + c) & 0x7fffffff;
    }
    return 5000 + (h % 4000);
  }

  /// Guarda el estado en `monitor_mikrotik/{uid}` (para ver el último
  /// estado y el historial de alertas aun cerrando la app).
  Future<void> _persistir(PanelSnapshot s) async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return;
    try {
      await FirebaseFirestore.instance
          .collection(_coleccionMonitor)
          .doc(uid)
          .set({
        'propietarioUid': uid,
        'actualizadoEn': FieldValue.serverTimestamp(),
        'host': s.host,
        'wan': s.wan,
        'router': {
          'cpuLoad': s.recursos.cpuLoad,
          'ramLibre': s.recursos.ramLibre,
          'ramTotal': s.recursos.ramTotal,
          'uptimeSegundos': s.recursos.uptime.inSeconds,
          'version': s.recursos.version,
          'board': s.recursos.board,
          'rxMbps': double.parse(s.red.rxMbps.toStringAsFixed(2)),
          'txMbps': double.parse(s.red.txMbps.toStringAsFixed(2)),
        },
        'antenas': s.antenas
            .map((a) => {
                  'id': a.id,
                  'nombre': a.nombre,
                  'ip': a.ip,
                  'estado': a.tipo.name,
                  'desde': Timestamp.fromDate(a.desde),
                  'senal': a.senalDbm,
                })
            .toList(),
        'enlaces': s.enlaces
            .map((e) => {
                  'nombre': e.nombre,
                  'estado': e.tipo.name,
                  'desde': Timestamp.fromDate(e.desde),
                  'internet': e.hayInternet,
                  'detalle': e.detalle,
                })
            .toList(),
        'clientes': {
          'total': s.clientes.length,
          'conectados': s.clientesConectados,
          'desconectados': s.clientesDesconectados,
          'sinDatos': s.clientes
              .where((c) => c.tipo == EstadoClienteTipo.sinDatos)
              .length,
          'caidos': s.clientesCaidos
              .take(50)
              .map((c) => {
                    'id': c.id,
                    'nombre': c.nombre,
                    'ip': c.ip,
                    'desde': Timestamp.fromDate(c.desde),
                    'detalle': c.detalle,
                  })
              .toList(),
        },
        'salud': s.salud,
        'resumen': s.resumenServicio,
        'alertas': _alertas.take(50).map((a) => a.aMapa()).toList(),
      }, SetOptions(merge: true));
    } catch (e) {
      debugPrint('[Panel] No pude guardar el monitor: $e');
    }
  }

  /// Historial de alertas guardado en Firestore (lo último primero).
  Future<List<AlertaAntena>> cargarAlertasGuardadas() async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return const [];
    try {
      final doc = await FirebaseFirestore.instance
          .collection(_coleccionMonitor)
          .doc(uid)
          .get();
      final data = doc.data();
      if (data == null) return const [];
      final lista = (data['alertas'] as List?) ?? const [];
      return lista
          .whereType<Map>()
          .map((m) => AlertaAntena.desdeMapa(Map<String, dynamic>.from(m)))
          .toList();
    } catch (e) {
      debugPrint('[Panel] No pude leer las alertas guardadas: $e');
      return const [];
    }
  }

  /// Estado guardado de las antenas (por si abrís el panel sin conexión).
  Future<Map<String, String>> estadosGuardados() async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return const {};
    try {
      final doc = await FirebaseFirestore.instance
          .collection(_coleccionMonitor)
          .doc(uid)
          .get();
      final data = doc.data();
      final lista = (data?['antenas'] as List?) ?? const [];
      final salida = <String, String>{};
      for (final item in lista.whereType<Map>()) {
        final ip = (item['ip'] ?? '').toString();
        final estado = (item['estado'] ?? '').toString();
        if (ip.isNotEmpty && estado.isNotEmpty) salida[ip] = estado;
      }
      return salida;
    } catch (_) {
      return const {};
    }
  }

  // ── Vigilancia 24/7 del VPS ──────────────────────────────

  /// Estado que publica el VPS cada minuto en `monitor_vps/{uid}`.
  ///
  /// Este documento lo escribe el cron del servidor (el hub WireGuard), así que
  /// existe aunque el túnel del teléfono esté apagado: es la fuente de verdad
  /// cuando la app no puede llegar al router.
  Future<EstadoMonitorVps?> leerMonitorVps() async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return null;
    try {
      final doc = await FirebaseFirestore.instance
          .collection(_coleccionVps)
          .doc(uid)
          .get();
      final data = doc.data();
      if (data == null) return null;
      return EstadoMonitorVps.desdeMapa(uid, data);
    } catch (e) {
      debugPrint('[Panel] No pude leer el monitor del VPS: $e');
      return null;
    }
  }

  /// Escucha `monitor_vps/{uid}`: se refresca solo cuando el VPS escribe (una
  /// vez por minuto), sin gastar datos del teléfono.
  Stream<EstadoMonitorVps?> monitorVpsStream() {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return Stream<EstadoMonitorVps?>.value(null);
    return FirebaseFirestore.instance
        .collection(_coleccionVps)
        .doc(uid)
        .snapshots()
        .map((doc) {
      final data = doc.data();
      return data == null ? null : EstadoMonitorVps.desdeMapa(uid, data);
    });
  }

  /// Pide al VPS que corra un ciclo ahora mismo (botón "Probar ahora").
  ///
  /// No hace falta el túnel del teléfono: el servidor llega al router por su
  /// propia IP de túnel. Devuelve `true` si el VPS aceptó la orden.
  Future<bool> pedirCicloAlVps({bool avisar = false}) async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return false;
    try {
      final uri = Uri.parse('$_baseUrlMonitor/monitor/mikrotik'
          '?apikey=$_claveMonitor'
          '&uid=${Uri.encodeQueryComponent(uid)}'
          '&avisar=${avisar ? 1 : 0}');
      // El VPS corre el ciclo COMPLETO antes de responder (medido: 41 s para
      // un operador grande, 62 s para los 22), así que hay que esperar más que
      // el ciclo o la app muestra "no pude" aunque el servidor sí leyó.
      final resp = await http
          .get(uri)
          .timeout(const Duration(seconds: 120));
      if (resp.statusCode != 200) {
        debugPrint('[Panel] El VPS respondió ${resp.statusCode}');
        return false;
      }
      return true;
    } catch (e) {
      debugPrint('[Panel] No pude pedir el ciclo al VPS: $e');
      return false;
    }
  }

  /// VPS (hub WireGuard) donde corre el cron del monitor.
  static const String _baseUrlMonitor = 'http://5.161.88.42:3000';

  /// Clave del endpoint manual (la misma que valida `functions/index.js`).
  static const String _claveMonitor = 'starkgo_admin_2025';
}




