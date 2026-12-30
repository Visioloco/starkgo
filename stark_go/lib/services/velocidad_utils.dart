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

// ══════════════════════════════════════════════════════════════
//  RÁFAGA (burst) — OPCIONAL, por velocidad
//
//  Se guarda en `velocidades/{uid}.perfiles["<subida>/<bajada>"]` con
//  las mismas 5 llaves que usaba la versión anterior de la app:
//    { burstSubida, burstBajada, umbralSubida, umbralBajada, tiempo }
//  y viaja al VPS junto con la velocidad (POST /limitar). El VPS la
//  aplica en una línea APARTE y protegida (ver `functions/cola.js` →
//  `_colaBurst`), así que si algo no cuadra la cola igual queda con su
//  `max-limit`.
//
//  OJO con el orden: RouterOS escribe estos valores SUBIDA/BAJADA, igual
//  que `max-limit=subida/bajada`.
// ══════════════════════════════════════════════════════════════

/// Ráfaga (burst) de una velocidad ya validada, en el orden de RouterOS
/// (subida/bajada).
class RafagaCola {
  const RafagaCola({
    required this.burstSubida,
    required this.burstBajada,
    required this.umbralSubida,
    required this.umbralBajada,
    required this.tiempo,
  });

  /// `burst-limit` de subida (ej: "4M").
  final String burstSubida;

  /// `burst-limit` de bajada (ej: "10M").
  final String burstBajada;

  /// `burst-threshold` de subida (ej: "2M").
  final String umbralSubida;

  /// `burst-threshold` de bajada (ej: "5M").
  final String umbralBajada;

  /// Segundos de ráfaga, como texto (ej: "8").
  final String tiempo;

  /// `burst-limit=` para RouterOS (subida/bajada).
  String get burstLimit => '$burstSubida/$burstBajada';

  /// `burst-threshold=` para RouterOS (subida/bajada).
  String get burstThreshold => '$umbralSubida/$umbralBajada';

  /// `burst-time=` para RouterOS: SIEMPRE subida/bajada (ej: "8/8").
  /// Con un solo valor (`burst-time=8`) RouterOS corta el /import con
  /// "expected value of download-burst-time".
  String get burstTime => '$tiempo/$tiempo';

  /// Mapa que se guarda en Firestore y que viaja al VPS: mismos nombres de
  /// campo que espera `functions/cola.js`.
  Map<String, String> toMap() => {
        'burstSubida': burstSubida,
        'burstBajada': burstBajada,
        'umbralSubida': umbralSubida,
        'umbralBajada': umbralBajada,
        'tiempo': tiempo,
      };

  @override
  String toString() =>
      'burst-limit=$burstLimit burst-threshold=$burstThreshold burst-time=$burstTime';

  @override
  bool operator ==(Object other) =>
      other is RafagaCola &&
      other.burstSubida == burstSubida &&
      other.burstBajada == burstBajada &&
      other.umbralSubida == umbralSubida &&
      other.umbralBajada == umbralBajada &&
      other.tiempo == tiempo;

  @override
  int get hashCode =>
      Object.hash(burstSubida, burstBajada, umbralSubida, umbralBajada, tiempo);
}

/// Segundos de ráfaga válidos (enteros 1..3600) como texto, o null.
/// Mismo criterio que `_rosTiempo` del VPS.
String? tiempoValido(String? valor) {
  final s = (valor ?? '').trim();
  if (!RegExp(r'^[0-9]{1,4}$').hasMatch(s)) return null;
  final n = int.tryParse(s);
  return (n != null && n >= 1 && n <= 3600) ? '$n' : null;
}

/// Velocidad de RouterOS en bits por segundo (para comparar burst/umbral con
/// el max-limit), o null. Mismo criterio que `_rosBps` del VPS.
int? rateABps(String? valor) {
  final s = rateValido(valor);
  if (s == null) return null;
  final m = RegExp(r'^([0-9]+(\.[0-9]+)?)([kKmMgG]?)$').firstMatch(s);
  if (m == null) return null;
  const mult = {'': 1, 'k': 1000, 'm': 1000000, 'g': 1000000000};
  final unidad = (m.group(3) ?? '').toLowerCase();
  return (double.parse(m.group(1)!) * mult[unidad]!).round();
}

/// Multiplica una velocidad de RouterOS por [factor] conservando la unidad:
///   multiplicarRate("5M", 2)   → "10M"
///   multiplicarRate("768k", 2) → "1536k"
/// Devuelve null si no es una velocidad válida.
String? multiplicarRate(String? valor, [num factor = 2]) {
  final s = rateValido(valor);
  if (s == null) return null;
  final m = RegExp(r'^([0-9]+(\.[0-9]+)?)([kKmMgG]?)$').firstMatch(s)!;
  final n = double.parse(m.group(1)!) * factor;
  final unidad = m.group(3) ?? '';
  final txt = n == n.roundToDouble() ? n.round().toString() : n.toString();
  return '$txt$unidad';
}

/// Clave normalizada de una velocidad ("5m / 10M" → "5M/10M") para buscar su
/// perfil de ráfaga aunque se haya escrito distinto.
String claveVelocidad(String? velocidad) =>
    (velocidad ?? '').replaceAll(RegExp(r'\s+'), '').toUpperCase();

/// Ráfaga guardada en `perfiles[velocidad]` YA VALIDADA, o null si falta un
/// dato o si RouterOS la rechazaría. Mismo criterio que `_colaBurst` del VPS:
///
///   · los 4 valores tienen que ser velocidades de RouterOS,
///   · `tiempo` tiene que ser un entero 1..3600,
///   · burst-limit ≥ max-limit ([subida]/[bajada], los del cliente),
///   · 0 < burst-threshold < burst-limit.
RafagaCola? parseRafaga(
  Map<String, dynamic>? perfil, {
  required String? subida,
  required String? bajada,
}) {
  if (perfil == null || perfil.isEmpty) return null;
  final maxSub = rateValido(subida);
  if (maxSub == null) return null;
  final maxBaj = rateValido(bajada) ?? maxSub;

  final bSub = rateValido(perfil['burstSubida']?.toString());
  final bBaj = rateValido(perfil['burstBajada']?.toString());
  final uSub = rateValido(perfil['umbralSubida']?.toString());
  final uBaj = rateValido(perfil['umbralBajada']?.toString());
  final tiempo = tiempoValido(perfil['tiempo']?.toString());
  if (bSub == null || bBaj == null || uSub == null || uBaj == null || tiempo == null) {
    return null;
  }

  final bs = rateABps(bSub)!;
  final bb = rateABps(bBaj)!;
  final us = rateABps(uSub)!;
  final ub = rateABps(uBaj)!;
  if (bs < rateABps(maxSub)! || bb < rateABps(maxBaj)!) return null;
  if (us <= 0 || ub <= 0) return null;
  if (us >= bs || ub >= bb) return null;

  return RafagaCola(
    burstSubida: bSub,
    burstBajada: bBaj,
    umbralSubida: uSub,
    umbralBajada: uBaj,
    tiempo: tiempo,
  );
}

/// Ráfaga sugerida para una velocidad: burst-limit = 2× la velocidad y
/// umbral = la velocidad misma (siempre válida: umbral < burst y
/// burst ≥ max-limit). Null si la velocidad no se puede partir.
RafagaCola? rafagaPorDefecto(String? velocidad, {String tiempo = '8'}) {
  final v = parseVelocidad(velocidad);
  if (v == null) return null;
  final bs = multiplicarRate(v.subida, 2);
  final bb = multiplicarRate(v.bajada, 2);
  if (bs == null || bb == null) return null;
  return RafagaCola(
    burstSubida: bs,
    burstBajada: bb,
    umbralSubida: v.subida,
    umbralBajada: v.bajada,
    tiempo: tiempoValido(tiempo) ?? '8',
  );
}
