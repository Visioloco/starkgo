// ══════════════════════════════════════════════════════════════
//  ApiKeyService — la API Key del VPS de UNA cuenta (uid).
//
//  Regla del producto: **una sola clave por usuario autenticado**.
//    · Se deriva del uid (determinística): el mismo uid devuelve SIEMPRE
//      la misma clave, aunque la app se reinstale o la pantalla se abra
//      mil veces. Antes la clave llevaba la hora (`sg_xxx_123456`), así
//      que cada carga de pantalla creaba una clave nueva y el VPS
//      terminaba con varias claves del mismo operador.
//    · Se guarda en `config_mikrotik/{uid}.vpsApiKey` la primera vez y
//      desde ahí NO se regenera ni se puede editar (la pantalla la
//      muestra como solo-lectura).
//
//  Formato: `sg_<8 primeros del uid>_<6 caracteres estables>`.
// ══════════════════════════════════════════════════════════════

class ApiKeyService {
  const ApiKeyService._();

  /// Prefijo de todas las claves de StarkGo.
  static const String prefijo = 'sg';

  static final RegExp _formato = RegExp(r'^sg_[A-Za-z0-9]{1,16}_[a-z0-9]{6}$');

  /// Clave del VPS para [uid]. Es **determinística**: mismo uid → misma clave.
  ///
  /// Devuelve `''` si el uid viene vacío (sin sesión no hay clave).
  static String claveParaUid(String uid) {
    final limpio = uid.trim();
    if (limpio.isEmpty) return '';
    final parte = limpio.length >= 8 ? limpio.substring(0, 8) : limpio;
    return '${prefijo}_${parte}_${_sufijoEstable(limpio)}';
  }

  /// true si [clave] tiene el formato de una API Key de StarkGo.
  static bool esClaveValida(String clave) =>
      _formato.hasMatch(clave.trim());

  /// Sufijo de 6 caracteres derivado del texto (FNV-1a de 32 bits).
  ///
  /// Es un cálculo estable entre plataformas/versiones de Dart —no usa
  /// `hashCode`, que puede cambiar— así la clave del uid nunca cambia.
  static String _sufijoEstable(String texto) {
    var hash = 0x811c9dc5;
    for (final unidad in texto.codeUnits) {
      hash ^= unidad;
      // 0x01000193 (primo FNV) en 32 bits sin signo.
      hash = (hash * 0x01000193) & 0xFFFFFFFF;
    }
    final base36 = hash.toRadixString(36).padLeft(6, '0');
    return base36.substring(base36.length - 6);
  }
}
