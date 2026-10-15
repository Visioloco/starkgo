import 'dart:convert';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

// ══════════════════════════════════════════════════════════════════════════════
//  MENSAJE MASIVO POR WHATSAPP (Evolution API)
// ══════════════════════════════════════════════════════════════════════════════
// Réplica EXACTA del camino que usa el recordatorio automático de 24 h
// (functions/mensajes.js → `enviarWhatsAppEvolution`):
//
//   · instancia  → colección `whatsapp_instances` del operador (uid)
//                  campos: serverUrl, instanceName, apiKey, status
//   · endpoint   → POST {serverUrl}/message/sendText/{instanceName}
//   · headers    → { Content-Type: application/json, apikey: <apiKey> }
//   · body       → { number: <numero normalizado>, text: <mensaje> }
//
// La única diferencia es que acá SÍ se espera un intervalo entre mensajes
// (3 segundos) para no saturar la instancia / que WhatsApp no marque el
// número como spam, tal como se pidió.
//
// La lógica vive en un singleton para que el envío NO se detenga si el
// operador sale de la pantalla (mientras la app siga viva). La página sólo
// escucha `estado` (ValueNotifier) y dibuja el progreso.
// ══════════════════════════════════════════════════════════════════════════════

/// Fase en la que va el envío masivo.
enum FaseMasivo {
  /// Nunca se ha lanzado un envío (o se reinició).
  inactivo,

  /// Leyendo configuración de Evolution + lista de clientes.
  preparando,

  /// Enviando mensaje por mensaje (con la pausa de 3 s entre cada uno).
  enviando,

  /// Terminó de recorrer toda la lista.
  completado,

  /// El operador detuvo el envío.
  cancelado,

  /// No se pudo iniciar (sin Evolution, sin clientes, error inesperado…).
  error,
}

/// Estado mutable del envío masivo. Se publica a través de un [ValueNotifier],
/// por lo que la UI reacciona a cada cambio (envíos, fallos, cliente actual…).
class EstadoMasivo {
  FaseMasivo fase;
  int total;
  int enviados;
  int fallidos;
  int omitidos;
  String? actual;
  String? error;
  DateTime? iniciadoEn;

  EstadoMasivo({
    this.fase = FaseMasivo.inactivo,
    this.total = 0,
    this.enviados = 0,
    this.fallidos = 0,
    this.omitidos = 0,
    this.actual,
    this.error,
    this.iniciadoEn,
  });

  /// Clientes a los que YA se intentó escribir (enviados + fallidos). Los
  /// "omitidos" son los que no tienen número válido y nunca se intentan.
  int get procesados => enviados + fallidos;

  /// 0.0 → 1.0 sobre el total de la lista (incluye los omitidos).
  double get progreso {
    if (total <= 0) return 0;
    final avance = enviados + fallidos + omitidos;
    return (avance / total).clamp(0.0, 1.0);
  }

  bool get enCurso => fase == FaseMasivo.preparando || fase == FaseMasivo.enviando;

  bool get terminado =>
      fase == FaseMasivo.completado || fase == FaseMasivo.cancelado || fase == FaseMasivo.error;

  void reiniciar() {
    fase = FaseMasivo.inactivo;
    total = 0;
    enviados = 0;
    fallidos = 0;
    omitidos = 0;
    actual = null;
    error = null;
    iniciadoEn = null;
  }
}

/// ValueNotifier del estado masivo.
///
/// Se necesita el método público [avisar] porque [EstadoMasivo] es SIEMPRE el
/// mismo objeto (se muta in-place) y `notifyListeners()` es protegido, así que
/// no puede llamarse desde afuera de la clase.
class EstadoMasivoNotifier extends ValueNotifier<EstadoMasivo> {
  EstadoMasivoNotifier([EstadoMasivo? inicial]) : super(inicial ?? EstadoMasivo());

  /// Publica a la UI el estado actual (aunque el objeto sea el mismo).
  void avisar() => notifyListeners();
}

/// Un cliente activo al que se le puede escribir.
class DestinatarioMasivo {
  final String docId;
  final String nombre;

  /// Número ya normalizado con el código de país (o '' si es inválido).
  final String telefono;

  /// Número tal como está guardado en Firestore (para mostrarlo en pantalla).
  final String telefonoLocal;

  /// `true` si el número pasó la normalización (se puede intentar el envío).
  final bool valido;

  const DestinatarioMasivo({
    required this.docId,
    required this.nombre,
    required this.telefono,
    required this.telefonoLocal,
    required this.valido,
  });
}

/// Configuración de la instancia Evolution del operador.
class ConfigEvolution {
  final String serverUrl;
  final String instanceName;
  final String apiKey;
  final String status;

  const ConfigEvolution({
    required this.serverUrl,
    required this.instanceName,
    required this.apiKey,
    required this.status,
  });

  /// `status` guardado en Firestore por la pantalla "WhatsApp · Evolution"
  /// ('open' | 'connected' | 'close' | 'disconnected').
  bool get pareceConectada => status == 'open' || status == 'connected';
}

/// Orquesta el envío masivo. Usar SIEMPRE [MensajeMasivoService.instance].
class MensajeMasivoService {
  MensajeMasivoService._();

  /// Singleton: el envío sobrevive a la navegación dentro de la app.
  static final MensajeMasivoService instance = MensajeMasivoService._();

  /// Pausa entre cada mensaje (pedido explícito: "cada 3 segundos").
  static const Duration intervalo = Duration(seconds: 3);

  /// Timeout por petición HTTP a Evolution.
  static const Duration timeoutEnvio = Duration(seconds: 25);

  /// Estado publicado a la UI.
  final EstadoMasivoNotifier estado = EstadoMasivoNotifier();

  bool _cancelado = false;

  String get uid => FirebaseAuth.instance.currentUser?.uid ?? '';

  // ══════════════════════════════════════════════════════════════════════════
  //  CONFIGURACIÓN EVOLUTION (whatsapp_instances)
  // ══════════════════════════════════════════════════════════════════════════
  /// Instancia Evolution del operador o `null` si no está configurada
  /// (mismos campos que usa `functions/mensajes.js`).
  Future<ConfigEvolution?> configEvolution() async {
    if (uid.isEmpty) return null;

    final snap = await FirebaseFirestore.instance
        .collection('whatsapp_instances')
        .where('uid', isEqualTo: uid)
        .limit(1)
        .get();
    if (snap.docs.isEmpty) return null;

    final data = snap.docs.first.data();
    final serverUrl =
        (data['serverUrl'] ?? '').toString().trim().replaceAll(RegExp(r'/+$'), '');
    final instanceName = (data['instanceName'] ?? '').toString().trim();
    final apiKey = (data['apiKey'] ?? '').toString().trim();
    final status = (data['status'] ?? '').toString().trim();

    if (serverUrl.isEmpty || instanceName.isEmpty) return null;

    return ConfigEvolution(
      serverUrl: serverUrl,
      instanceName: instanceName,
      apiKey: apiKey,
      status: status,
    );
  }

  /// Pregunta el estado REAL de la instancia en el servidor Evolution.
  ///   · true  → 'open' / 'connected'
  ///   · false → 'close', 'connecting', 404 (instancia inexistente)…
  ///   · null  → no se pudo consultar (sin red / URL caída) → desconocido
  Future<bool?> estadoRemoto(ConfigEvolution cfg) async {
    try {
      final resp = await http
          .get(
            Uri.parse('${cfg.serverUrl}/instance/connectionState/${cfg.instanceName}'),
            headers: {'Content-Type': 'application/json', 'apikey': cfg.apiKey},
          )
          .timeout(const Duration(seconds: 8));

      if (resp.statusCode != 200) return false;

      final data = jsonDecode(resp.body);
      final state = (data['instance']?['state'] ?? data['state'] ?? '').toString();
      return state == 'open' || state == 'connected';
    } catch (_) {
      return null; // desconocido: no bloqueamos el envío por un fallo de red
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  DESTINATARIOS (clientes ACTIVOS del operador)
  // ══════════════════════════════════════════════════════════════════════════
  /// Lee `clientes` del operador y devuelve SOLO los que están en estado
  /// `activo` (los `mora` / `inactivo` quedan fuera, igual que el recordatorio).
  ///
  /// Los números se normalizan con el mismo algoritmo que `normalizarNumero()`
  /// de `functions/mensajes.js` y se deduplican (dos clientes pueden compartir
  /// el mismo WhatsApp).
  Future<List<DestinatarioMasivo>> destinatarios() async {
    if (uid.isEmpty) return const <DestinatarioMasivo>[];

    final snap = await FirebaseFirestore.instance
        .collection('clientes')
        .where('propietarioUid', isEqualTo: uid)
        .get();

    final lista = <DestinatarioMasivo>[];
    final vistos = <String>{};

    for (final doc in snap.docs) {
      final d = doc.data();
      final status = (d['status'] ?? '').toString();
      if (!esDestinatario(status)) continue;

      final crudo = (d['numero'] ?? '').toString().trim();
      final codigoPais = (d['codigoPais'] ?? '+57').toString().trim();
      final telefono = normalizarNumero(crudo, codigoPais);
      final nombre = '${d['nombre'] ?? ''} ${d['apellido'] ?? ''}'.trim();

      // Sin número válido → se registra como OMITIDO (nunca se intenta enviar).
      if (telefono == null || telefono.isEmpty) {
        lista.add(DestinatarioMasivo(
          docId: doc.id,
          nombre: nombre.isEmpty ? 'Cliente' : nombre,
          telefono: '',
          telefonoLocal: crudo,
          valido: false,
        ));
        continue;
      }

      // Número repetido (mismo WhatsApp en dos clientes) → se envía una sola vez.
      if (vistos.contains(telefono)) continue;
      vistos.add(telefono);

      lista.add(DestinatarioMasivo(
        docId: doc.id,
        nombre: nombre.isEmpty ? 'Cliente' : nombre,
        telefono: telefono,
        telefonoLocal: crudo,
        valido: true,
      ));
    }

    lista.sort((a, b) => a.nombre.toLowerCase().compareTo(b.nombre.toLowerCase()));
    return lista;
  }

  /// ¿Este cliente entra en el masivo? Sólo los **activos**.
  ///
  /// Los 'mora' están cortados y los 'inactivo' están TOTALMENTE suspendidos
  /// (sin servicio, sin portal y sin mensajes): a ninguno de los dos se les
  /// escribe un masivo. Se compara sin espacios y sin importar mayúsculas
  /// ('Activo', ' activo ' → sí).
  static bool esDestinatario(String? status) =>
      (status ?? '').trim().toLowerCase() == 'activo';

  /// Misma normalización que el backend (`functions/mensajes.js`):
  /// quita espacios/guiones/paréntesis, elimina el 0 inicial y antepone el
  /// código de país si falta. Devuelve `null` si el número es demasiado corto.
  static String? normalizarNumero(dynamic numero, String codigoPais) {
    if (numero == null) return null;
    // Se deja SOLO lo que es dígito: así un número guardado como
    // '+57 300 123 4567' (con +, espacios o puntos) no se rompe. Antes los
    // '+'/'/'/puntos quedaban dentro y el número salía '57+5730…': Evolution
    // nunca lo entregaba y el cliente no recibía NADA.
    var num = numero.toString().replaceAll(RegExp(r'[^0-9]'), '');
    if (num.isEmpty) return null;
    if (num.startsWith('0')) num = num.substring(1);
    final prefijo = (codigoPais.isEmpty ? '+57' : codigoPais).replaceAll('+', '');
    if (!num.startsWith(prefijo)) num = '$prefijo$num';
    if (num.length < 10) return null;
    return num;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  ENVÍO
  // ══════════════════════════════════════════════════════════════════════════
  /// Detiene el envío en curso (corta después del mensaje que está en vuelo).
  void cancelar() {
    _cancelado = true;
  }

  /// Limpia el resumen anterior para volver a empezar desde la pantalla.
  void reiniciar() {
    if (estado.value.enCurso) return;
    _cancelado = false;
    estado.value.reiniciar();
    estado.avisar();
  }

  /// Envía [texto] a todos los clientes activos, uno cada [intervalo] (3 s).
  ///
  /// Nunca lanza excepciones: cualquier problema queda reflejado en [estado]
  /// (fase `error`) para que la pantalla lo muestre.
  Future<void> enviar(String texto) async {
    final est = estado.value;
    if (est.enCurso) return;

    final mensaje = texto.trim();
    if (mensaje.isEmpty) return;

    _cancelado = false;
    est.reiniciar();
    est.fase = FaseMasivo.preparando;
    est.iniciadoEn = DateTime.now();
    estado.avisar();

    try {
      // 1) Instancia Evolution del operador.
      final cfg = await configEvolution();
      if (cfg == null) {
        _fallar('No hay una instancia de WhatsApp (Evolution API) configurada. '
            'Ve a Configuración → WhatsApp · Evolution y conecta tu número.');
        return;
      }

      // 2) ¿Está conectada? Si el servidor dice que NO y Firestore tampoco la
      //    marca como conectada, se aborta. Si la consulta falla (sin red) se
      //    continúa: el propio envío reportará el error si algo está mal.
      final remoto = await estadoRemoto(cfg);
      if (remoto == false && !cfg.pareceConectada) {
        _fallar('El WhatsApp no está conectado (estado: '
            '${cfg.status.isEmpty ? 'sin conexión' : cfg.status}). '
            'Reconéctalo en Configuración → WhatsApp · Evolution.');
        return;
      }

      // 3) Destinatarios (SOLO clientes activos).
      final todos = await destinatarios();
      final destinos = todos.where((d) => d.valido).toList();
      est.total = destinos.length;
      est.enviados = 0;
      est.fallidos = 0;
      est.omitidos = todos.length - destinos.length;
      estado.avisar();

      if (destinos.isEmpty) {
        _fallar('No hay clientes activos con un número de WhatsApp válido.');
        return;
      }

      // 4) Envío secuencial con la pausa pedida.
      est.fase = FaseMasivo.enviando;
      estado.avisar();

      for (var i = 0; i < destinos.length; i++) {
        if (_cancelado) break;
        final d = destinos[i];
        est.actual = d.nombre;
        estado.avisar();

        final ok = await _enviarUno(cfg, d.telefono, mensaje);
        if (ok) {
          est.enviados++;
        } else {
          est.fallidos++;
        }
        estado.avisar();

        // Pausa entre mensajes (no se espera después del último).
        if (i < destinos.length - 1 && !_cancelado) {
          await Future.delayed(intervalo);
        }
      }

      est.actual = null;
      est.fase = _cancelado ? FaseMasivo.cancelado : FaseMasivo.completado;
      estado.avisar();
    } catch (e) {
      _fallar('Error inesperado al enviar: $e');
    }
  }

  /// Envía UN mensaje. Réplica exacta de `enviarWhatsAppEvolution()` del
  /// backend (`functions/mensajes.js`).
  Future<bool> _enviarUno(ConfigEvolution cfg, String numero, String texto) async {
    try {
      final resp = await http
          .post(
            Uri.parse('${cfg.serverUrl}/message/sendText/${cfg.instanceName}'),
            headers: {'Content-Type': 'application/json', 'apikey': cfg.apiKey},
            body: jsonEncode({'number': numero, 'text': texto}),
          )
          .timeout(timeoutEnvio);
      return resp.statusCode == 200 || resp.statusCode == 201;
    } catch (_) {
      return false;
    }
  }

  void _fallar(String mensaje) {
    final est = estado.value;
    est.fase = FaseMasivo.error;
    est.error = mensaje;
    est.actual = null;
    estado.avisar();
  }



}


