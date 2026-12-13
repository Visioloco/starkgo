import 'dart:async';
import 'dart:convert';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'package:stark_go/services/vps_service.dart';

// ══════════════════════════════════════════════════════════════
//  AsistenteService — chat de ayuda de la app (Zeus, el asistente de StarkGo).
//
//  ¿POR QUÉ NO LLAMA A DEEPSEEK DIRECTO DESDE LA APP?
//  Porque la API key quedaría dentro del APK y cualquiera podría
//  sacarla y gastar el saldo. La app manda la pregunta al VPS
//  (POST /asistente) y el VPS es el único que conoce la clave.
//
//  La autenticación usa la MISMA `vpsApiKey` que ya se guarda en
//  `config_mikrotik/{uid}` para hablar con el MikroTik remoto: no
//  hay nada nuevo que configurar de este lado.
//
//  El "conocimiento" de la app (pantallas, pasos, problemas
//  frecuentes) vive en el VPS: `functions/asistente.js`.
// ══════════════════════════════════════════════════════════════

/// Resultado de una pregunta al asistente.
class AsistenteRespuesta {
  const AsistenteRespuesta({required this.ok, this.texto = '', this.error});

  /// Respuesta válida del asistente.
  factory AsistenteRespuesta.exito(String texto) =>
      AsistenteRespuesta(ok: true, texto: texto);

  /// No se pudo responder: [error] ya viene listo para mostrar al usuario.
  factory AsistenteRespuesta.fallo(String error) =>
      AsistenteRespuesta(ok: false, error: error);

  final bool ok;
  final String texto;
  final String? error;
}

class AsistenteService {
  static const String _baseUrl = 'http://5.161.88.42:3000';

  /// El modelo puede tardar: se espera más que en otros endpoints.
  static const Duration _timeout = Duration(seconds: 70);

  /// Cuántos mensajes de la conversación se reenvían como contexto.
  static const int maxHistorial = 12;

  /// Preguntas sugeridas cuando el chat está vacío.
  static const List<String> sugerencias = [
    '¿Cómo genero vouchers?',
    '¿Dónde veo mi IP fija del túnel?',
    'Mi MikroTik no aparece conectado por VPN',
    'Cambié los megas y la velocidad no cambia',
    'Pagué y no se activó mi membresía',
    '¿Para qué sirve la API Key del VPS?',
  ];

  // ══════════════════════════════════════════════════════════
  //  PREGUNTAR
  //
  //  [historial] es la conversación previa (sin la pregunta actual),
  //  en el formato que espera el VPS:
  //      [{'role': 'user', 'content': '...'}, {'role': 'assistant', ...}]
  //  [contexto] son datos reales de la cuenta (plan, IP fija…) para
  //  que responda con los valores exactos. NUNCA se manda la API key
  //  ni claves privadas dentro del contexto.
  // ══════════════════════════════════════════════════════════
  static Future<AsistenteRespuesta> preguntar({
    required String mensaje,
    List<Map<String, String>> historial = const [],
    Map<String, dynamic>? contexto,
  }) async {
    final texto = mensaje.trim();
    if (texto.isEmpty) {
      return AsistenteRespuesta.fallo('Escribe tu pregunta.');
    }

    final config = await VpsService.obtenerConfig();
    final key = (config?['vpsApiKey'] ?? '').toString().trim();
    if (key.isEmpty) {
      return AsistenteRespuesta.fallo(
        'Todavía no tienes API Key del VPS. Genérala una sola vez en '
        'Menú (☰) → MikroTik & VPN → Config. MikroTik VPS.',
      );
    }
    return _enviarAlServidor(
      key: key,
      texto: texto,
      historial: historial,
      contexto: contexto,
    );
  }

  static Future<AsistenteRespuesta> _enviarAlServidor({
    required String key,
    required String texto,
    required List<Map<String, String>> historial,
    Map<String, dynamic>? contexto,
  }) async {
    try {
      final resp = await http
          .post(
            Uri.parse('$_baseUrl/asistente'),
            headers: const {'Content-Type': 'application/json'},
            body: jsonEncode({
              'apikey': key,
              'mensaje': texto,
              'historial':
                  historial.length > maxHistorial
                      ? historial.sublist(historial.length - maxHistorial)
                      : historial,
              'contexto': contexto ?? const <String, dynamic>{},
            }),
          )
          .timeout(_timeout);

      // El VPS siempre responde JSON, incluso en los errores.
      Map<String, dynamic> datos = const {};
      if (resp.body.isNotEmpty) {
        try {
          final decodificado = jsonDecode(resp.body);
          if (decodificado is Map<String, dynamic>) datos = decodificado;
        } catch (_) {
          datos = const {};
        }
      }

      if (resp.statusCode == 200) {
        final respuesta = (datos['respuesta'] ?? '').toString().trim();
        if (respuesta.isEmpty) {
          return AsistenteRespuesta.fallo(
            'El asistente no devolvió texto. Intenta de nuevo.',
          );
        }
        return AsistenteRespuesta.exito(respuesta);
      }

      debugPrint('[Asistente] HTTP ${resp.statusCode}: ${resp.body}');
      final mensajeError = (datos['error'] ?? '').toString().trim();
      if (mensajeError.isNotEmpty) {
        return AsistenteRespuesta.fallo(mensajeError);
      }
      if (resp.statusCode == 401) {
        return AsistenteRespuesta.fallo(
          'Tu API Key no es válida o cambió. Entra a Config. MikroTik VPS '
          'y guarda la configuración otra vez.',
        );
      }
      return AsistenteRespuesta.fallo(
        'No se pudo obtener respuesta (HTTP ${resp.statusCode}).',
      );
    } on TimeoutException {
      return AsistenteRespuesta.fallo(
        'El asistente tardó demasiado. Revisa tu internet e intenta de nuevo.',
      );
    } catch (e) {
      debugPrint('[Asistente] Error de red: $e');
      // Ojo: este error también aparece cuando el VPS está caído o
      // reiniciándose, no sólo cuando falla el internet del operador.
      return AsistenteRespuesta.fallo(
        'No se pudo conectar con el servidor de StarkGo.\n\n'
        '• Revisa que tengas internet (probá abrir otra pantalla de la app).\n'
        '• Si el resto de la app funciona, el servidor se está reiniciando: '
        'espera un minuto y vuelve a intentar.',
      );
    }
  }

  // ══════════════════════════════════════════════════════════
  //  CONTEXTO REAL DE LA CUENTA
  //
  //  Se lee UNA vez al abrir el chat y se envía con cada pregunta.
  //  Son sólo datos que el usuario ya ve en pantalla: así el
  //  asistente puede responder "tu IP fija es 10.50.50.7" en vez de
  //  "no sé". Nunca se incluye la API key ni claves privadas.
  // ══════════════════════════════════════════════════════════
  static Future<Map<String, dynamic>> contextoDeLaCuenta() async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return const {};
    final ctx = <String, dynamic>{};

    // ── Plan / membresía (`user/{uid}`) ────────────────────
    try {
      final doc =
          await FirebaseFirestore.instance.collection('user').doc(uid).get();
      if (doc.exists) {
        final d = doc.data() ?? const <String, dynamic>{};
        final plan =
            (d['planMembresia'] ?? d['plan'] ?? '').toString().trim();
        if (plan.isNotEmpty) ctx['plan'] = plan;
        final vence = d['fechaVencimiento'];
        if (vence is Timestamp) {
          final f = vence.toDate();
          final dia = f.day.toString().padLeft(2, '0');
          final mes = f.month.toString().padLeft(2, '0');
          ctx['membresiaVence'] = '$dia/$mes/${f.year}';
        }
        final activo = d['activo'];
        if (activo is bool) ctx['cuentaActiva'] = activo;
      }
    } catch (e) {
      debugPrint('[Asistente] No se pudo leer el perfil: $e');
    }

    // ── MikroTik / VPS (`config_mikrotik/{uid}`) ───────────
    try {
      final doc = await FirebaseFirestore.instance
          .collection('config_mikrotik')
          .doc(uid)
          .get();
      if (doc.exists) {
        final d = doc.data() ?? const <String, dynamic>{};
        // `mikrotikTunelIpAsignada` es la IP fija de la cuenta.
        final ip = (d['mikrotikTunelIpAsignada'] ?? d['mikrotikTunelIp'] ?? '')
            .toString()
            .trim();
        if (ip.isNotEmpty) ctx['ipFijaTunelMikrotik'] = ip;
        ctx['tieneApiKeyVps'] =
            (d['vpsApiKey'] ?? '').toString().trim().isNotEmpty;
        final subred = (d['subredLocal'] ?? '').toString().trim();
        if (subred.isNotEmpty) ctx['redLocal'] = subred;
        final ipLocal = (d['ipLocal'] ?? '').toString().trim();
        if (ipLocal.isNotEmpty) ctx['ipDelRouter'] = ipLocal;
        if (d['usarNetmap'] == true) ctx['usaNetmap'] = true;
      } else {
        ctx['tieneConfigMikrotik'] = false;
      }
    } catch (e) {
      debugPrint('[Asistente] No se pudo leer config_mikrotik: $e');
    }

    // ── VPN (`vpn_config/{uid}`) ───────────────────────────
    try {
      final doc = await FirebaseFirestore.instance
          .collection('vpn_config')
          .doc(uid)
          .get();
      if (doc.exists) {
        final d = doc.data() ?? const <String, dynamic>{};
        ctx['vpnConfigurada'] = true;
        final address = (d['address'] ?? '').toString().trim();
        if (address.isNotEmpty) ctx['ipDelTelefonoEnElTunel'] = address;
        final redAntenas = (d['redAntenas'] ?? '').toString().trim();
        if (redAntenas.isNotEmpty) ctx['redAntenas'] = redAntenas;
      } else {
        ctx['vpnConfigurada'] = false;
      }
    } catch (e) {
      debugPrint('[Asistente] No se pudo leer vpn_config: $e');
    }

    return ctx;
  }
}
