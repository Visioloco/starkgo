import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';

/// ════════════════════════════════════════════════════════════════════
///  PERFIL DEL OPERADOR — colección `user/{uid}`
///
///  ¿POR QUÉ EXISTE ESTE SERVICIO?
///
///  FlutterFlow crea el documento del usuario al iniciar sesión con
///  `maybeCreateUser()` (`lib/backend/backend.dart`, llamado desde
///  `FirebaseAuthManager._signInOrCreateAccount`), pero lo crea sólo con:
///      uid · email · display_name · photo_url · created_time · phone_number
///
///  Eso ocurre ANTES de que las pantallas de la app (`login_widget`,
///  `registro_widget`) lean el documento. Por eso el documento SIEMPRE
///  existía y las ramas "usuario nuevo" (`if (!doc.exists)`) nunca se
///  ejecutaban: una cuenta creada con Google quedaba SIN los campos que
///  usan el Home y el flujo de pago:
///      nombre · apellido · telefono · activo · rol ·
///      planMembresia · mesesMembresia · fechaVencimiento · plan
///
///  Con `asegurarPerfil()` esos campos se completan en CADA inicio de
///  sesión (con `merge`, sin pisar nunca lo que ya existe) y, si la misma
///  persona ya había pagado con otra cuenta con el mismo correo, hereda esa
///  membresía vigente. Así no hay que crear nada a mano en Firebase.
/// ════════════════════════════════════════════════════════════════════

/// Estado de la membresía según lo que hay en `user/{uid}`.
enum EstadoMembresia {
  /// No tiene plan (nunca pagó) → pantalla "Activar membresía".
  sinPlan,

  /// Tiene plan pero la fecha de vencimiento ya pasó → "Renovar membresía".
  vencida,

  /// Tiene plan y vigencia, pero `activo` es false → "Activar membresía".
  inactiva,

  /// Membresía vigente → Home.
  activa,
}

class PerfilUsuarioService {
  static const String kColeccion = 'user';

  /// Planes de acceso completo / solo vouchers (los mismos de `home_widget`).
  static const Set<String> _planesCompletos = {'1m', '3m', '6m', '1a'};
  static const Set<String> _planesVouchers = {'v1m', 'v3m', 'v6m', 'v1a'};

  static DocumentReference<Map<String, dynamic>> _ref(String uid) =>
      FirebaseFirestore.instance.collection(kColeccion).doc(uid);

  // ══════════════════════════════════════════════════════════
  //  ASEGURAR EL PERFIL COMPLETO
  //
  //  Se llama después de iniciar sesión (Google, correo o el que sea).
  //  Devuelve el documento final para que la pantalla decida a dónde ir.
  // ══════════════════════════════════════════════════════════
  static Future<Map<String, dynamic>> asegurarPerfil({
    String? uid,
    String email = '',
    String? displayName,
    String? photoUrl,
    String? telefono,
  }) async {
    // `BaseAuthUser.uid` es `String?` (así lo define FlutterFlow), por eso se
    // acepta nulo y se normaliza aquí en vez de obligar a cada pantalla.
    final String id = uid ?? '';
    if (id.isEmpty) return const {};

    final ref = _ref(id);
    var data = <String, dynamic>{};
    try {
      final snap = await ref.get();
      data = Map<String, dynamic>.from(snap.data() ?? const {});
    } catch (e) {
      // Sin permisos o sin red: no rompemos el login (la app navega igual).
      debugPrint('[Perfil] No pude leer user/$id: $e');
      return const {};
    }

    // Nombre y apellido a partir de lo que devuelve Google.
    final nombreCompleto = (displayName ?? '').trim();
    final partes = nombreCompleto.isEmpty
        ? <String>[]
        : nombreCompleto.split(RegExp(r'\s+'));
    final nombreGoogle = partes.isNotEmpty ? partes.first : '';
    final apellidoGoogle = partes.length > 1 ? partes.sublist(1).join(' ') : '';

    final faltantes = <String, dynamic>{};

    /// Completa sólo si el campo está ausente, `null` o vacío.
    void falta(String clave, dynamic valor) {
      if (valor == null) return;
      final actual = data[clave];
      final vacio = !data.containsKey(clave) ||
          actual == null ||
          (actual is String && actual.trim().isEmpty);
      if (vacio) faltantes.putIfAbsent(clave, () => valor);
    }

    falta('uid', id);
    if (email.isNotEmpty) falta('email', email);
    if (nombreGoogle.isNotEmpty) {
      falta('nombre', nombreGoogle);
      falta('apellido', apellidoGoogle);
      // `display_name` es el que lee el `UserRecord` de FlutterFlow.
      falta('display_name', nombreCompleto);
    }
    if (photoUrl != null && photoUrl.trim().isNotEmpty) {
      falta('photo_url', photoUrl.trim());
    }
    if (telefono != null && telefono.trim().isNotEmpty) {
      falta('telefono', telefono.trim());
    }

    // ── Campos base que el resto de la app espera encontrar ──
    //    (los que sí faltan en el documento que crea `maybeCreateUser`).
    falta('rol', 'operador');
    falta('planMembresia', '');
    falta('mesesMembresia', 0);
    falta('activo', false);
    // Fecha "ya vencida": deja claro que todavía no pagó, y así el Home
    // manda a la pantalla de activación (no a la de renovación).
    falta(
      'fechaVencimiento',
      Timestamp.fromDate(DateTime.now().subtract(const Duration(days: 1))),
    );
    falta('created_time', FieldValue.serverTimestamp());

    if (faltantes.isNotEmpty) {
      try {
        await ref.set(faltantes, SetOptions(merge: true));
        data = {...data, ...faltantes};
        debugPrint('[Perfil] user/$id completado '
            '(faltaban: ${faltantes.keys.join(', ')})');
      } catch (e) {
        debugPrint('[Perfil] No pude completar user/$id: $e');
      }
    }

    // ── Herencia de membresía ──
    // Si esta cuenta todavía no tiene plan, pero la MISMA persona ya pagó
    // con otra cuenta (mismo correo): hereda esa membresía vigente.
    // Antes esto vivía en el login con `if (!doc.exists)` y nunca corría.
    if (estadoDe(data) == EstadoMembresia.sinPlan && email.isNotEmpty) {
      data = await _heredarMembresiaPorEmail(ref, data, email);
    }

    return data;
  }

  /// Lee `user/{uid}` (vacío si no existe / sin permisos).
  static Future<Map<String, dynamic>> leerPerfil(String uid) async {
    if (uid.isEmpty) return const {};
    try {
      final snap = await _ref(uid).get();
      return Map<String, dynamic>.from(snap.data() ?? const {});
    } catch (e) {
      debugPrint('[Perfil] No pude leer user/$uid: $e');
      return const {};
    }
  }

  /// Decide qué pantalla le toca al usuario (misma lógica que el Home).
  static EstadoMembresia estadoDe(Map<String, dynamic>? data) {
    if (data == null || data.isEmpty) return EstadoMembresia.sinPlan;
    if (tipoPlanDe(data).isEmpty) return EstadoMembresia.sinPlan;
    final vence = _fechaDe(data['fechaVencimiento']);
    if (vence != null && DateTime.now().isAfter(vence)) {
      return EstadoMembresia.vencida;
    }
    if (data['activo'] == true) return EstadoMembresia.activa;
    return EstadoMembresia.inactiva;
  }

  /// `'completo'`, `'vouchers'` o `''` (sin plan).
  static String tipoPlanDe(Map<String, dynamic>? data) {
    if (data == null) return '';
    final plan = data['plan'];
    if (plan is Map) {
      final tipo = (plan['tipo'] ?? '').toString().toLowerCase().trim();
      if (tipo == 'completo') return 'completo';
      if (tipo == 'vouchers') return 'vouchers';
    }
    final planMembresia =
        (data['planMembresia'] ?? '').toString().toLowerCase().trim();
    if (_planesCompletos.contains(planMembresia)) return 'completo';
    if (_planesVouchers.contains(planMembresia)) return 'vouchers';
    return '';
  }

  // ══════════════════════════════════════════════════════════
  //  HERENCIA DE MEMBRESÍA POR CORREO
  //
  //  Copia la membresía VIGENTE de otra cuenta de la misma persona.
  //  · Se copia sólo lo relacionado con el pago + datos de contacto.
  //  · NUNCA se copia `rol` ni `admin` (seguridad).
  //  · NO se borra la cuenta vieja: si algo sale mal, sigue intacta.
  // ══════════════════════════════════════════════════════════
  static Future<Map<String, dynamic>> _heredarMembresiaPorEmail(
    DocumentReference<Map<String, dynamic>> ref,
    Map<String, dynamic> data,
    String email,
  ) async {
    try {
      final query = await FirebaseFirestore.instance
          .collection(kColeccion)
          .where('email', isEqualTo: email)
          .limit(5)
          .get();

      Map<String, dynamic>? mejor;
      DateTime? mejorFecha;
      for (final doc in query.docs) {
        if (doc.id == ref.id) continue;
        final otro = doc.data();
        if (estadoDe(otro) == EstadoMembresia.sinPlan) continue;
        final vence = _fechaDe(otro['fechaVencimiento']);
        // Sólo membresías VIGENTES: no se hereda algo ya vencido.
        if (vence == null || !vence.isAfter(DateTime.now())) continue;
        if (mejorFecha == null || vence.isAfter(mejorFecha)) {
          mejor = otro;
          mejorFecha = vence;
        }
      }
      if (mejor == null || mejorFecha == null) return data;

      final herencia = <String, dynamic>{
        'activo': true,
        'planMembresia': mejor['planMembresia'] ?? '',
        'mesesMembresia': mejor['mesesMembresia'] ?? 0,
        // Ya validada como futura.
        'fechaVencimiento': Timestamp.fromDate(mejorFecha),
        if (mejor['plan'] != null) 'plan': mejor['plan'],
      };
      // Datos de contacto: sólo si a esta cuenta le faltan.
      for (final clave in const [
        'nombre',
        'apellido',
        'telefono',
        'indicativoPais',
      ]) {
        final propio = data[clave];
        final ajeno = mejor[clave];
        if (ajeno == null) continue;
        if (propio == null || (propio is String && propio.trim().isEmpty)) {
          herencia[clave] = ajeno;
        }
      }

      await ref.set(herencia, SetOptions(merge: true));
      debugPrint('[Perfil] user/${ref.id} heredó la membresía vigente '
          '(mismo correo: $email) hasta ${mejorFecha.toIso8601String()}');
      return {...data, ...herencia};
    } catch (e) {
      debugPrint('[Perfil] No pude buscar cuentas con el mismo correo: $e');
      return data;
    }
  }

  static DateTime? _fechaDe(dynamic valor) {
    if (valor is Timestamp) return valor.toDate();
    if (valor is DateTime) return valor;
    if (valor is String && valor.trim().isNotEmpty) {
      return DateTime.tryParse(valor.trim());
    }
    return null;
  }
}
