import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';

import 'notificaciones_service.dart';

// ════════════════════════════════════════════════════════════════
//  PUSH SERVICE — avisos del monitor del VPS (FCM)
//
//  El que vigila el MikroTik ahora es el VPS (hub WireGuard). Cuando el
//  servicio se cae, el servidor manda un push a los teléfonos del operador.
//  Para eso necesita los tokens del teléfono en `usuarios/{uid}.fcmTokens`:
//  este servicio es el que los registra (y los refresca cuando cambian).
//
//  · Arranca una sola vez, desde `main()` (MyApp.initState).
//  · En primer plano Android no muestra la notificación: la mostramos
//    nosotros en el canal `monitoreo_mikrotik` (importancia máxima).
//  · Al tocar el aviso se abre el panel del MikroTik (`data.pagina`).
// ════════════════════════════════════════════════════════════════

/// Manejador de mensajes en segundo plano (tiene que ser una función de nivel
/// superior y con esta anotación, si no `firebase_messaging` lo rechaza).
///
/// El push trae bloque `notification`, así que el sistema la muestra solo: acá
/// únicamente se deja rastro en el log para poder diagnosticar desde el equipo.
@pragma('vm:entry-point')
Future<void> manejadorFondoMikrotik(RemoteMessage message) async {
  debugPrint('[PUSH] en segundo plano: ${message.messageId} · '
      '${message.notification?.title ?? ''}');
}

class PushService {
  PushService._();

  static final PushService instance = PushService._();

  static const String _coleccionUsuarios = 'usuarios';

  bool _iniciado = false;
  StreamSubscription<String>? _tokenSub;
  StreamSubscription<User?>? _authSub;
  StreamSubscription<RemoteMessage>? _mensajeSub;
  StreamSubscription<RemoteMessage>? _abrirSub;

  /// Lo llama `main()`: navega a la página que pide el aviso (`panelMikrotik`).
  void Function(String pagina)? onAbrir;

  /// Página pedida por un aviso que llegó antes de que hubiera router.
  String? _paginaPendiente;

  /// Registra el teléfono para recibir los avisos del VPS. Idempotente.
  Future<void> iniciar() async {
    if (kIsWeb || _iniciado) return;
    _iniciado = true;

    FirebaseMessaging.onBackgroundMessage(manejadorFondoMikrotik);

    // iOS: mostrar banner/sonido también con la app abierta.
    await FirebaseMessaging.instance
        .setForegroundNotificationPresentationOptions(
      alert: true,
      badge: true,
      sound: true,
    );

    // El canal tiene que existir ANTES del primer push, si no no suena.
    await NotificacionesService.instance.crearCanalMikrotik();

    // Android 13+ pide permiso explícito; iOS también (APNs).
    final permiso = await FirebaseMessaging.instance.requestPermission(
      alert: true,
      badge: true,
      sound: true,
    );
    debugPrint('[PUSH] permiso=${permiso.authorizationStatus}');

    // Token actual + los refrescos que haga Firebase.
    final token = await FirebaseMessaging.instance.getToken();
    if (token != null) await _guardarToken(token);
    _tokenSub = FirebaseMessaging.instance.onTokenRefresh.listen(_guardarToken);

    // Si el operador entra recién después (login), se vuelve a registrar.
    _authSub = FirebaseAuth.instance.authStateChanges().listen((u) async {
      if (u == null) return;
      final t = await FirebaseMessaging.instance.getToken();
      if (t != null) await _guardarToken(t);
    });

    _mensajeSub = FirebaseMessaging.onMessage.listen(_enPrimerPlano);
    _abrirSub = FirebaseMessaging.onMessageOpenedApp.listen(_alTocar);

    final inicial = await FirebaseMessaging.instance.getInitialMessage();
    if (inicial != null) _alTocar(inicial);
  }

  /// Suelta las suscripciones y deja el servicio listo para volver a arrancar
  /// (tests o cierre de sesión). La app normal no lo llama: el servicio vive
  /// mientras viva el proceso.
  Future<void> detener() async {
    await _tokenSub?.cancel();
    await _authSub?.cancel();
    await _mensajeSub?.cancel();
    await _abrirSub?.cancel();
    _tokenSub = null;
    _authSub = null;
    _mensajeSub = null;
    _abrirSub = null;
    _iniciado = false;
  }

  /// Toma la página que quedó pendiente (si el aviso se tocó muy temprano).
  String? tomarPaginaPendiente() {
    final p = _paginaPendiente;
    _paginaPendiente = null;
    return p;
  }

  /// Guarda el token en `usuarios/{uid}.fcmTokens` (el VPS lee ese arreglo).
  Future<void> _guardarToken(String token) async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null || token.isEmpty) return;
    try {
      await FirebaseFirestore.instance
          .collection(_coleccionUsuarios)
          .doc(uid)
          .set({
        'fcmTokens': FieldValue.arrayUnion([token]),
        'fcmActualizadoEn': FieldValue.serverTimestamp(),
      }, SetOptions(merge: true));
      debugPrint('[PUSH] token guardado para $uid');
    } catch (e) {
      debugPrint('[PUSH] no pude guardar el token: $e');
    }
  }

  /// Con la app abierta Android no muestra la notificación: la mostramos acá.
  Future<void> _enPrimerPlano(RemoteMessage m) async {
    final titulo = m.notification?.title ?? 'Panel MikroTik';
    var cuerpo = m.notification?.body ?? (m.data['texto'] ?? '').toString();
    if (cuerpo.trim().isEmpty) cuerpo = 'Alerta del monitor del servidor';
    await NotificacionesService.instance.mostrarAlertaMikrotik(
      id: _idAviso('$titulo|$cuerpo'),
      titulo: titulo,
      cuerpo: cuerpo,
    );
  }

  /// El usuario tocó un aviso: se abre la página que pide (`data.pagina`).
  void _alTocar(RemoteMessage m) {
    final pagina = (m.data['pagina'] ?? '').toString();
    if (pagina.isEmpty) return;
    final cb = onAbrir;
    if (cb == null) {
      _paginaPendiente = pagina;
      return;
    }
    cb(pagina);
  }

  /// id estable para que el mismo aviso reemplace al anterior.
  int _idAviso(String clave) {
    var h = 0;
    for (final c in clave.codeUnits) {
      h = (h * 31 + c) & 0x7fffffff;
    }
    return 6000 + (h % 2000);
  }
}
