import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';

/// ════════════════════════════════════════════════════════════════════
///  AVATAR (emote) DEL OPERADOR — campo `avatarEmote` en `user/{uid}`
///
///  ¿QUÉ ES?
///  El operador elige en **Mi Perfil** un emote (🦊 🐺 🐯 …) para su
///  "rostro". El drawer (menú ☰) lo pinta arriba en vez de la inicial
///  del nombre. Si no elige ninguno, todo se ve como siempre (la
///  inicial), así que esta función es 100 % opcional.
///
///  ¿DÓNDE SE GUARDA?
///  `user/{uid}.avatarEmote` = el emoji (texto), p. ej. "🦊".
///  Se usa un campo propio y NO `photo_url` para no pisar lo que pone
///  FlutterFlow / Google al iniciar sesión. Las reglas de Firestore ya
///  permiten que la cuenta logueada lea y escriba su documento `user`.
///
///  ¿POR QUÉ UN SINGLETON?
///  Porque el drawer (home) y Mi Perfil son pantallas distintas: al
///  tocar un emote en el perfil, `guardar()` notifica de inmediato y el
///  drawer ya se repinta con el emote nuevo, sin volver a leer nada.
/// ════════════════════════════════════════════════════════════════════

/// Un emote del catálogo (emoji + nombre para el tooltip).
@immutable
class AvatarEmote {
  const AvatarEmote(this.emoji, this.nombre);

  final String emoji;
  final String nombre;
}

class AvatarEmoteService extends ChangeNotifier {
  AvatarEmoteService._();
  static final AvatarEmoteService instance = AvatarEmoteService._();

  static const String kColeccion = 'user';
  static const String kCampo = 'avatarEmote';

  /// Catálogo de emotes disponibles. Todos son emojis de un solo
  /// carácter (sin ZWJ ni tonos de piel) para que se vean igual en
  /// cualquier Android.
  static const List<AvatarEmote> catalogo = <AvatarEmote>[
    AvatarEmote('🦊', 'Zorro'),
    AvatarEmote('🐺', 'Lobo'),
    AvatarEmote('🐯', 'Tigre'),
    AvatarEmote('🦁', 'León'),
    AvatarEmote('🐸', 'Rana'),
    AvatarEmote('🐼', 'Panda'),
    AvatarEmote('🐨', 'Koala'),
    AvatarEmote('🐵', 'Mono'),
    AvatarEmote('🐧', 'Pingüino'),
    AvatarEmote('🦉', 'Búho'),
    AvatarEmote('🦅', 'Águila'),
    AvatarEmote('🐬', 'Delfín'),
    AvatarEmote('🦈', 'Tiburón'),
    AvatarEmote('🐙', 'Pulpo'),
    AvatarEmote('🐢', 'Tortuga'),
    AvatarEmote('🦄', 'Unicornio'),
    AvatarEmote('🐝', 'Abeja'),
    AvatarEmote('🦋', 'Mariposa'),
    AvatarEmote('👑', 'Corona'),
    AvatarEmote('🚀', 'Cohete'),
    AvatarEmote('⚡', 'Rayo'),
    AvatarEmote('🔥', 'Fuego'),
    AvatarEmote('🌟', 'Estrella'),
    AvatarEmote('🌙', 'Luna'),
    AvatarEmote('🎯', 'Diana'),
    AvatarEmote('💎', 'Diamante'),
    AvatarEmote('🔒', 'Candado'),
    AvatarEmote('🥇', 'Medalla'),
  ];

  String _emote = '';

  /// Emote activo (`''` = ninguno ⇒ se pinta la inicial).
  String get emote => _emote;
  bool get tieneEmote => _emote.isNotEmpty;

  /// Devuelve el emote sólo si está en el catálogo; cualquier otra cosa
  /// (vacío, nulo, un valor viejo o basura en Firestore) ⇒ `''`.
  static String normalizar(dynamic valor) {
    if (valor is! String) return '';
    final texto = valor.trim();
    if (texto.isEmpty) return '';
    for (final item in catalogo) {
      if (item.emoji == texto) return texto;
    }
    return '';
  }

  /// Aplica lo que vino en `user/{uid}`. Se llama al leer el perfil
  /// (login y `_verificarMembresia` del Home). No escribe en Firestore.
  void aplicarDesde(Map<String, dynamic>? data) {
    final nuevo = normalizar(data?[kCampo]);
    if (nuevo == _emote) return;
    _emote = nuevo;
    notifyListeners();
  }

  /// Guarda la elección en `user/{uid}` (`''` = volver a la inicial) y
  /// avisa a la UI. Devuelve `true` si Firestore aceptó el cambio.
  Future<bool> guardar({required String uid, required String emote}) async {
    if (uid.isEmpty) return false;
    final nuevo = normalizar(emote);
    try {
      await FirebaseFirestore.instance
          .collection(kColeccion)
          .doc(uid)
          .set({kCampo: nuevo}, SetOptions(merge: true));
      if (nuevo != _emote) {
        _emote = nuevo;
        notifyListeners();
      }
      return true;
    } catch (e) {
      debugPrint('[Avatar] No pude guardar $kCampo en user/$uid: $e');
      return false;
    }
  }

  /// Al cerrar sesión: el siguiente operador no hereda el emote.
  void limpiar() {
    if (_emote.isEmpty) return;
    _emote = '';
    notifyListeners();
  }
}
