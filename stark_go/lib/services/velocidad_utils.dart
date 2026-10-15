// ══════════════════════════════════════════════════════════════
//  velocidad_utils.dart — utilidades PURAS para los comandos que
//  la app le manda al VPS (que después los aplica en el MikroTik).
//
//  Están aparte de VpsService por dos razones:
//    · Se pueden testear sin Firebase ni red
//      (ver `test/velocidad_utils_test.dart`).
//    · El nombre de la Simple Queue y el formato de la velocidad
//      tienen que dar EXACTAMENTE lo mismo al crear el cliente y al
//      editarlo. Si no, el router crea una cola nueva con otro
//      nombre y el cliente termina con DOS colas (la vieja sigue
//      limitando).
//
//  IMPORTANTE: los criterios son los mismos que usa el VPS
//  (`functions/cola.js` → `_rosRate`, `_rosIp`, `_ros`). Si cambia
//  uno, hay que cambiar el otro y correr los dos tests.
// ══════════════════════════════════════════════════════════════

/// Velocidad partida en subida y bajada, tal como se escribe en
/// RouterOS (`max-limit=subida/bajada`).
class VelocidadCola {
  const VelocidadCola(this.subida, this.bajada);

  /// Subida (upload del cliente). Ej: "5M".
  final String subida;

  /// Bajada (download del cliente). Ej: "10M".
  final String bajada;

  @override
  String toString() => '$subida/$bajada';

  @override
  bool operator ==(Object other) =>
      other is VelocidadCola && other.subida == subida && other.bajada == bajada;

  @override
  int get hashCode => Object.hash(subida, bajada);
}

/// Velocidad de RouterOS válida (5M, 10M, 1.5M, 768k) o null.
/// Mismo patrón que `_rosRate` del VPS.
String? rateValido(String? valor) {
  final s = (valor ?? '').trim();
  return RegExp(r'^[0-9]+(\.[0-9]+)?[kKmMgG]?$').hasMatch(s) ? s : null;
}

/// IPv4 utilizable por el router (sin máscara, sin espacios) o null.
/// Mismo criterio que `_rosIp` del VPS.
String? ipValida(String? ip) {
  final s = (ip ?? '').trim().split('/').first.trim();
  final ok = RegExp(r'^(\d{1,3}\.){3}\d{1,3}$').hasMatch(s);
  return ok ? s : null;
}

/// Parte la velocidad guardada del cliente ("5M/10M") en subida y bajada.
///
///   "5M/10M"      → subida "5M",  bajada "10M"
///   "5M"          → subida "5M",  bajada "5M"
///   "5M/10M/2M"   → subida "5M",  bajada "10M"  (lo de más se ignora)
///   "" / "10 Megas" → null (no es una velocidad de RouterOS)
VelocidadCola? parseVelocidad(String? velocidad) {
  final s = (velocidad ?? '').trim();
  if (s.isEmpty) return null;
  final partes = s.split('/');
  final subida = rateValido(partes.first);
  if (subida == null) return null;
  final bajada = partes.length > 1 ? rateValido(partes[1]) : null;
  return VelocidadCola(subida, bajada ?? subida);
}

/// Nombre con el que se crea la Simple Queue del cliente (`name=`), igual
/// que el comentario/address-list: nombre + apellido, sin espacios de más y
/// en una sola línea. Tiene que usarse en TODOS los lugares donde se encola
/// una cola o un binding para que el `find name="..."` del router encuentre
/// la cola que ya existe.
String nombreCola(String nombre, String? apellido) =>
    [nombre.trim(), (apellido ?? '').trim()]
        .where((p) => p.isNotEmpty)
        .join(' ')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
