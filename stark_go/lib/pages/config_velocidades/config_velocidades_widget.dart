import 'package:flutter/material.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';

// Validación de velocidades/ráfagas (puro y testeado en
// `test/velocidad_utils_test.dart` y espejo de `functions/cola.js`).
import 'package:stark_go/services/velocidad_utils.dart';

// ─────────────────────────────────────────────
//  PALETA
// ─────────────────────────────────────────────
class _C {
  static const Color primary = Color(0xFF1A73E8);
  static const Color accent = Color(0xFF00C6AE);
  static const Color danger = Color(0xFFE53935);
  static const Color warning = Color(0xFFF59E0B);
  static const Color success = Color(0xFF22C55E);
  static const Color surface = Color(0xFFFFFFFF);
  static const Color surfaceDim = Color(0xFFF1F5F9);
  static const Color textPri = Color(0xFF0F172A);
  static const Color textSec = Color(0xFF64748B);
  static const Color cardBorder = Color(0xFFE2E8F0);
}

// ─────────────────────────────────────────────
//  ESTRUCTURA FIRESTORE
//  colección: "velocidades"
//  documento: velocidades/{uid}
//  campos:    { uid,
//               lista: ["2M/10M","512k/2M",...],
//               perfiles: { "<velocidad>": { burstSubida, burstBajada,
//                                            umbralSubida, umbralBajada,
//                                            tiempo } },   ← OPCIONAL (ráfaga)
//               actualizadoEn }
//
//  `perfiles` es EXACTAMENTE el formato que usaba la versión anterior de la
//  app, así que las ráfagas ya guardadas se siguen leyendo. La ráfaga es
//  OPCIONAL y se activa velocidad por velocidad: si una velocidad no tiene
//  perfil, su cola se crea sólo con `max-limit=subida/bajada`.
// ─────────────────────────────────────────────
class ConfigVelocidadesWidget extends StatefulWidget {
  const ConfigVelocidadesWidget({super.key});

  static String routeName = 'ConfigVelocidades';
  static String routePath = 'config-velocidades';

  @override
  State<ConfigVelocidadesWidget> createState() => _ConfigVelocidadesWidgetState();
}

class _ConfigVelocidadesWidgetState extends State<ConfigVelocidadesWidget> {
  // ── colección dedicada por usuario ──────────
  static const String _kCol = 'velocidades'; // velocidades/{uid}

  String get _uid => FirebaseAuth.instance.currentUser?.uid ?? '';

  List<String> _velocidades = [];

  // ⚡ Ráfaga (burst) OPCIONAL por velocidad: `perfiles["2M/10M"] = {...}`.
  // Mismo formato que la versión anterior de la app.
  final Map<String, Map<String, String>> _perfiles = {};

  bool _cargando = true;
  bool _guardando = false;

  final _ctrlSubida = TextEditingController();
  final _ctrlBajada = TextEditingController();
  final _formKey = GlobalKey<FormState>();

  // Switch + campos de ráfaga del formulario "Agregar velocidad".
  bool _burstActivo = false;
  final _burst = _BurstCampos();

  @override
  void initState() {
    super.initState();
    _cargar();
  }

  @override
  void dispose() {
    _ctrlSubida.dispose();
    _ctrlBajada.dispose();
    _burst.dispose();
    super.dispose();
  }

  // ──────────────────────────────────────────
  //  FIRESTORE — lee velocidades/{uid}
  // ──────────────────────────────────────────
  Future<void> _cargar() async {
    if (_uid.isEmpty) {
      setState(() => _cargando = false);
      return;
    }
    try {
      final doc = await FirebaseFirestore.instance.collection(_kCol).doc(_uid).get();
      if (doc.exists && mounted) {
        final data = doc.data() as Map<String, dynamic>;
        final raw = data['lista'];
        // ⚡ Ráfagas guardadas (formato de la versión anterior). Si no hay
        // `perfiles`, queda vacío y todo funciona como antes: sólo max-limit.
        final rawPerfiles = data['perfiles'];
        final perfiles = <String, Map<String, String>>{};
        if (rawPerfiles is Map) {
          rawPerfiles.forEach((k, v) {
            if (v is! Map) return;
            final m = <String, String>{};
            v.forEach((kk, vv) {
              if (vv != null) m[kk.toString()] = vv.toString();
            });
            if (m.isNotEmpty) perfiles[k.toString()] = m;
          });
        }
        setState(() {
          _velocidades = raw is List ? List<String>.from(raw.map((e) => e.toString())) : [];
          _perfiles
            ..clear()
            ..addAll(perfiles);
        });
      }
    } catch (e) {
      debugPrint('[StarkGo] Error cargando velocidades: $e');
    } finally {
      if (mounted) setState(() => _cargando = false);
    }
  }

  // ── guarda/sobreescribe velocidades/{uid} ──
  Future<void> _guardar() async {
    if (_uid.isEmpty || _guardando) return;
    setState(() => _guardando = true);
    try {
      await FirebaseFirestore.instance.collection(_kCol).doc(_uid).set({
        'uid': _uid,
        'lista': _velocidades,
        // ⚡ Ráfagas por velocidad (opcional). Sólo se guardan las velocidades
        // que siguen en la lista y tienen perfil.
        'perfiles': {
          for (final v in _velocidades)
            if (_perfiles[v] != null) v: Map<String, String>.from(_perfiles[v]!),
        },
        'actualizadoEn': FieldValue.serverTimestamp(),
      });
      if (mounted) _snack('Velocidades guardadas', _C.success);
    } catch (e) {
      if (mounted) _snack('Error al guardar: $e', _C.danger);
    } finally {
      if (mounted) setState(() => _guardando = false);
    }
  }

  void _agregarVelocidad() {
    if (!_formKey.currentState!.validate()) return;
    final subida = _ctrlSubida.text.trim().toUpperCase();
    final bajada = _ctrlBajada.text.trim().toUpperCase();
    final nueva = '$subida/$bajada';

    if (_velocidades.contains(nueva)) {
      _snack('Esa velocidad ya existe', _C.warning);
      return;
    }

    // ⚡ Ráfaga OPCIONAL: se valida contra ESTA velocidad antes de agregarla
    // (mismos límites que RouterOS: burst ≥ velocidad y umbral < burst). Si no
    // cuadra, no se agrega nada: el operador corrige y vuelve a intentar.
    Map<String, String>? perfil;
    if (_burstActivo) {
      final raf = parseRafaga(_burst.toMap(), subida: subida, bajada: bajada);
      if (raf == null) {
        _snack('Ráfaga inválida: burst-limit ≥ $nueva y umbral < burst-limit '
            '(${_burst.toMap()['burstSubida']}/${_burst.toMap()['burstBajada']})', _C.warning);
        return;
      }
      perfil = raf.toMap();
    }

    setState(() {
      _velocidades.add(nueva);
      _perfiles.remove(nueva);
      if (perfil != null) _perfiles[nueva] = perfil;
      _ctrlSubida.clear();
      _ctrlBajada.clear();
      // La ráfaga queda apagada y limpia para la próxima velocidad.
      _burstActivo = false;
      _burst.limpiar();
    });
    FocusScope.of(context).unfocus();
  }

  void _eliminar(int i) {
    setState(() {
      final v = _velocidades.removeAt(i);
      _perfiles.remove(v);
    });
  }

  void _snack(String msg, Color color) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(
        content: Text(msg, style: GoogleFonts.spaceGrotesk(color: Colors.white)),
        backgroundColor: color,
        behavior: SnackBarBehavior.floating,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
      ));

  // ──────────────────────────────────────────
  //  BUILD
  // ──────────────────────────────────────────
  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: () => FocusScope.of(context).unfocus(),
      child: Scaffold(
        backgroundColor: _C.surfaceDim,
        appBar: AppBar(
          backgroundColor: _C.surface,
          elevation: 0,
          surfaceTintColor: Colors.transparent,
          leading: IconButton(
            icon: const Icon(Icons.arrow_back_ios_new_rounded, color: _C.textPri, size: 20),
            onPressed: () => Navigator.of(context).pop(),
          ),
          title:
              Text('Velocidades MikroTik', style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 17, fontWeight: FontWeight.w700)),
          centerTitle: false,
          bottom: PreferredSize(
            preferredSize: const Size.fromHeight(1),
            child: Divider(color: _C.cardBorder, height: 1),
          ),
        ),
        body: _cargando
            ? Center(child: CircularProgressIndicator(color: _C.primary, strokeWidth: 2.5))
            : SingleChildScrollView(
                padding: const EdgeInsets.all(20),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  // ── Header gradient ───────────────────────
                  Container(
                    padding: const EdgeInsets.all(18),
                    decoration: BoxDecoration(
                      gradient: const LinearGradient(
                        colors: [_C.primary, _C.accent],
                        begin: Alignment.topLeft,
                        end: Alignment.bottomRight,
                      ),
                      borderRadius: BorderRadius.circular(20),
                      boxShadow: [BoxShadow(color: _C.primary.withOpacity(0.3), blurRadius: 16, offset: const Offset(0, 6))],
                    ),
                    child: Row(children: [
                      Container(
                        padding: const EdgeInsets.all(10),
                        decoration: BoxDecoration(
                          color: Colors.white.withOpacity(0.2),
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: const Icon(Icons.speed_rounded, color: Colors.white, size: 24),
                      ),
                      const SizedBox(width: 14),
                      Expanded(
                        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          Text('Velocidades MikroTik',
                              style: GoogleFonts.spaceGrotesk(color: Colors.white, fontSize: 15, fontWeight: FontWeight.w700)),
                          Text(
                            'Define las velocidades en formato MikroTik.\n'
                            'Ej: 2M/10M  ·  512k/2M  ·  5M/20M',
                            style: GoogleFonts.spaceGrotesk(color: Colors.white70, fontSize: 11, height: 1.4),
                          ),
                        ]),
                      ),
                    ]),
                  ),

                  const SizedBox(height: 12),

                  // ── Info aislamiento por usuario ──────────
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                    decoration: BoxDecoration(
                      color: _C.success.withOpacity(0.06),
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: _C.success.withOpacity(0.25)),
                    ),
                    child: Row(children: [
                      Icon(Icons.person_pin_rounded, color: _C.success, size: 16),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          'Estas velocidades son exclusivas de tu cuenta. '
                          'Cada usuario administra las suyas de forma independiente.',
                          style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11, height: 1.4),
                        ),
                      ),
                    ]),
                  ),

                  const SizedBox(height: 24),

                  // ── Formulario nueva velocidad ────────────
                  Text('AGREGAR VELOCIDAD',
                      style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11, fontWeight: FontWeight.w700, letterSpacing: 1.1)),
                  const SizedBox(height: 10),

                  Form(
                    key: _formKey,
                    child: Container(
                      padding: const EdgeInsets.all(16),
                      decoration: BoxDecoration(
                        color: _C.surface,
                        borderRadius: BorderRadius.circular(16),
                        border: Border.all(color: _C.cardBorder, width: 1.2),
                        boxShadow: [BoxShadow(color: Colors.black.withOpacity(0.04), blurRadius: 10, offset: const Offset(0, 3))],
                      ),
                      child: Column(children: [
                        Row(children: [
                          Expanded(
                              child: _velocityField(
                            controller: _ctrlSubida,
                            label: 'SUBIDA',
                            hint: 'Ej: 2M',
                            icon: Icons.upload_rounded,
                            color: _C.primary,
                          )),
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 10),
                            child: Text('/', style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 22, fontWeight: FontWeight.w700)),
                          ),
                          Expanded(
                              child: _velocityField(
                            controller: _ctrlBajada,
                            label: 'BAJADA',
                            hint: 'Ej: 10M',
                            icon: Icons.download_rounded,
                            color: _C.accent,
                          )),
                        ]),
                        const SizedBox(height: 14),
                        // ── ⚡ Ráfaga (burst) OPCIONAL ───────────────
                        _buildBurstToggle(
                          activo: _burstActivo,
                          titulo: 'Ráfaga (burst) de esta velocidad',
                          subtitulo: _burstActivo
                              ? 'Se aplica a los clientes que usen esta velocidad'
                              : 'Opcional · apagada la cola usa sólo max-limit',
                          onChanged: (v) => setState(() {
                            _burstActivo = v;
                            if (v) {
                              _burst.sugerirSiVacio(
                                  '${_ctrlSubida.text.trim().toUpperCase()}/${_ctrlBajada.text.trim().toUpperCase()}');
                            }
                          }),
                        ),
                        if (_burstActivo) ...[
                          const SizedBox(height: 12),
                          _buildBurstFields(_burst),
                        ],
                        const SizedBox(height: 14),
                        SizedBox(
                          width: double.infinity,
                          height: 48,
                          child: ElevatedButton.icon(
                            style: ElevatedButton.styleFrom(
                              backgroundColor: _C.primary,
                              elevation: 0,
                              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                            ),
                            icon: const Icon(Icons.add_rounded, color: Colors.white, size: 20),
                            label: Text('Agregar velocidad',
                                style: GoogleFonts.spaceGrotesk(color: Colors.white, fontSize: 14, fontWeight: FontWeight.w700)),
                            onPressed: _agregarVelocidad,
                          ),
                        ),
                        const SizedBox(height: 12),
                        Container(
                          padding: const EdgeInsets.all(10),
                          decoration: BoxDecoration(
                            color: _C.primary.withOpacity(0.05),
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(color: _C.primary.withOpacity(0.15)),
                          ),
                          child: Row(children: [
                            Icon(Icons.info_outline_rounded, color: _C.primary, size: 15),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                'Usa formato MikroTik: k = kilobits, M = megabits.\n'
                                'Ejemplos: 512k · 1M · 2M · 5M · 10M · 20M',
                                style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11, height: 1.4),
                              ),
                            ),
                          ]),
                        ),
                      ]),
                    ),
                  ),

                  const SizedBox(height: 24),

                  const SizedBox(height: 14),

                  // ── Lista configuradas ────────────────────
                  Row(children: [
                    Expanded(
                      child: Text('VELOCIDADES CONFIGURADAS',
                          style:
                              GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11, fontWeight: FontWeight.w700, letterSpacing: 1.1)),
                    ),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                      decoration: BoxDecoration(
                        color: _C.primary.withOpacity(0.1),
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Text('${_velocidades.length}',
                          style: GoogleFonts.spaceGrotesk(color: _C.primary, fontSize: 12, fontWeight: FontWeight.w700)),
                    ),
                  ]),
                  const SizedBox(height: 10),

                  if (_velocidades.isEmpty) _buildEmptyState() else ..._velocidades.asMap().entries.map((e) => _buildTile(e.value, e.key)),

                  const SizedBox(height: 28),

                  // ── Guardar ───────────────────────────────
                  if (_velocidades.isNotEmpty)
                    GestureDetector(
                      onTap: _guardando ? null : _guardar,
                      child: AnimatedContainer(
                        duration: const Duration(milliseconds: 300),
                        width: double.infinity,
                        height: 54,
                        decoration: BoxDecoration(
                          gradient: LinearGradient(
                            colors: _guardando ? [_C.cardBorder, _C.cardBorder] : [_C.primary, _C.accent],
                            begin: Alignment.topLeft,
                            end: Alignment.bottomRight,
                          ),
                          borderRadius: BorderRadius.circular(16),
                          boxShadow:
                              _guardando ? [] : [BoxShadow(color: _C.primary.withOpacity(0.3), blurRadius: 16, offset: const Offset(0, 6))],
                        ),
                        child: Center(
                          child: _guardando
                              ? const SizedBox(
                                  width: 22,
                                  height: 22,
                                  child: CircularProgressIndicator(color: Colors.white, strokeWidth: 2),
                                )
                              : Row(mainAxisSize: MainAxisSize.min, children: [
                                  const Icon(Icons.save_rounded, color: Colors.white, size: 20),
                                  const SizedBox(width: 8),
                                  Text('Guardar velocidades',
                                      style: GoogleFonts.spaceGrotesk(color: Colors.white, fontSize: 15, fontWeight: FontWeight.w700)),
                                ]),
                        ),
                      ),
                    ),

                  const SizedBox(height: 32),
                ]),
              ),
      ),
    );
  }

  // ──────────────────────────────────────────
  //  WIDGETS HELPERS
  // ──────────────────────────────────────────

  Widget _velocityField({
    required TextEditingController controller,
    required String label,
    required String hint,
    required IconData icon,
    required Color color,
    String? Function(String?)? validator,
  }) {
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Padding(
        padding: const EdgeInsets.only(left: 2, bottom: 5),
        child:
            Text(label, style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11, fontWeight: FontWeight.w600, letterSpacing: 0.3)),
      ),
      TextFormField(
        controller: controller,
        textCapitalization: TextCapitalization.characters,
        style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 15, fontWeight: FontWeight.w700),
        validator: validator ??
            (v) {
              if (v == null || v.trim().isEmpty) return 'Requerido';
              if (!RegExp(r'^\d+[kKmM]$').hasMatch(v.trim())) {
                return 'Ej: 2M ó 512k';
              }
              return null;
            },
        decoration: InputDecoration(
          hintText: hint,
          hintStyle: GoogleFonts.spaceGrotesk(color: _C.textSec.withOpacity(0.5), fontSize: 13),
          prefixIcon: Container(
            margin: const EdgeInsets.fromLTRB(10, 8, 8, 8),
            width: 32,
            height: 32,
            decoration: BoxDecoration(color: color.withOpacity(0.1), borderRadius: BorderRadius.circular(8)),
            child: Icon(icon, color: color, size: 16),
          ),
          filled: true,
          fillColor: _C.surfaceDim,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 13),
          enabledBorder:
              OutlineInputBorder(borderSide: BorderSide(color: _C.cardBorder, width: 1.2), borderRadius: BorderRadius.circular(12)),
          focusedBorder: OutlineInputBorder(borderSide: BorderSide(color: color, width: 1.8), borderRadius: BorderRadius.circular(12)),
          errorBorder: OutlineInputBorder(borderSide: BorderSide(color: _C.danger, width: 1.4), borderRadius: BorderRadius.circular(12)),
          focusedErrorBorder:
              OutlineInputBorder(borderSide: BorderSide(color: _C.danger, width: 1.8), borderRadius: BorderRadius.circular(12)),
          errorStyle: GoogleFonts.spaceGrotesk(color: _C.danger, fontSize: 10),
        ),
      ),
    ]);
  }

  // ──────────────────────────────────────────
  //  ⚡ RÁFAGA (burst) — widgets y validadores
  // ──────────────────────────────────────────

  /// Validador de los 4 valores de ráfaga: velocidad de RouterOS (permite
  /// decimales y G, igual que `rateValido`).
  String? _validarRateBurst(String? v) {
    if (v == null || v.trim().isEmpty) return 'Requerido';
    if (rateValido(v) == null) return 'Ej: 2M';
    return null;
  }

  /// Validador de `tiempo`: segundos enteros (1..3600), SIN unidad.
  String? _validarTiempoBurst(String? v) {
    if (v == null || v.trim().isEmpty) return 'Requerido';
    if (tiempoValido(v) == null) return '1-3600';
    return null;
  }

  /// Fila con el switch de ráfaga (se usa igual en Agregar y en Editar).
  Widget _buildBurstToggle({
    required bool activo,
    required String titulo,
    required String subtitulo,
    required ValueChanged<bool> onChanged,
  }) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
      decoration: BoxDecoration(
        color: activo ? _C.warning.withOpacity(0.07) : _C.surfaceDim,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: activo ? _C.warning.withOpacity(0.35) : _C.cardBorder, width: 1.2),
      ),
      child: Row(children: [
        Icon(Icons.bolt_rounded, size: 18, color: activo ? _C.warning : _C.textSec),
        const SizedBox(width: 8),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(titulo, style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 12, fontWeight: FontWeight.w700)),
            Text(subtitulo, style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 10.5, height: 1.3)),
          ]),
        ),
        const SizedBox(width: 6),
        Switch(
          value: activo,
          activeThumbColor: _C.warning,
          onChanged: onChanged,
        ),
      ]),
    );
  }

  /// Los 5 campos de la ráfaga (burst-limit ↑↓, burst-threshold ↑↓ y tiempo).
  Widget _buildBurstFields(_BurstCampos b) {
    Widget sep() => Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8),
          child: Text('·', style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 18, fontWeight: FontWeight.w700)),
        );
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Row(children: [
        Expanded(
          child: _velocityField(
            controller: b.cSub,
            label: 'BURST-LIMIT SUBIDA',
            hint: 'Ej: 4M',
            icon: Icons.bolt_rounded,
            color: _C.warning,
            validator: _validarRateBurst,
          ),
        ),
        sep(),
        Expanded(
          child: _velocityField(
            controller: b.cBaj,
            label: 'BURST-LIMIT BAJADA',
            hint: 'Ej: 10M',
            icon: Icons.bolt_rounded,
            color: _C.warning,
            validator: _validarRateBurst,
          ),
        ),
      ]),
      const SizedBox(height: 10),
      Row(children: [
        Expanded(
          child: _velocityField(
            controller: b.uSub,
            label: 'UMBRAL SUBIDA',
            hint: 'Ej: 2M',
            icon: Icons.speed_rounded,
            color: _C.primary,
            validator: _validarRateBurst,
          ),
        ),
        sep(),
        Expanded(
          child: _velocityField(
            controller: b.uBaj,
            label: 'UMBRAL BAJADA',
            hint: 'Ej: 5M',
            icon: Icons.speed_rounded,
            color: _C.accent,
            validator: _validarRateBurst,
          ),
        ),
      ]),
      const SizedBox(height: 10),
      SizedBox(
        width: 150,
        child: _velocityField(
          controller: b.tiempo,
          label: 'TIEMPO (SEG)',
          hint: 'Ej: 8',
          icon: Icons.timer_outlined,
          color: _C.textSec,
          validator: _validarTiempoBurst,
        ),
      ),
      const SizedBox(height: 8),
      Text(
        'burst-limit ≥ velocidad y umbral < burst-limit. '
        'Si el router no acepta la ráfaga, la cola igual queda con su velocidad.',
        style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 10.5, height: 1.35),
      ),
    ]);
  }

  Widget _buildTile(String velocidad, int index) {
    final parts = velocidad.split('/');
    final subida = parts.isNotEmpty ? parts[0] : '-';
    final bajada = parts.length > 1 ? parts[1] : '-';

    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      decoration: BoxDecoration(
        color: _C.surface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: _C.cardBorder, width: 1.2),
        boxShadow: [BoxShadow(color: Colors.black.withOpacity(0.03), blurRadius: 8, offset: const Offset(0, 2))],
      ),
      child: Row(children: [
        Container(
          width: 40,
          height: 40,
          decoration: BoxDecoration(
            color: _C.primary.withOpacity(0.08),
            borderRadius: BorderRadius.circular(10),
          ),
          child: const Icon(Icons.speed_rounded, color: _C.primary, size: 20),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(velocidad, style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 15, fontWeight: FontWeight.w700)),
            Row(children: [
              Icon(Icons.upload_rounded, size: 11, color: _C.primary),
              const SizedBox(width: 3),
              Text('$subida subida', style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11)),
              const SizedBox(width: 8),
              Icon(Icons.download_rounded, size: 11, color: _C.accent),
              const SizedBox(width: 3),
              Text('$bajada bajada', style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11)),
            ]),
            const SizedBox(height: 4),
            _buildTileRafaga(subida, bajada, velocidad),
          ]),
        ),
        GestureDetector(
          onTap: () => _abrirEditarVelocidad(index),
          child: Container(
            padding: const EdgeInsets.all(8),
            decoration: BoxDecoration(
              color: _C.primary.withOpacity(0.08),
              borderRadius: BorderRadius.circular(9),
            ),
            child: const Icon(Icons.edit_outlined, color: Color(0xFF1A73E8), size: 18),
          ),
        ),
        const SizedBox(width: 6),
        GestureDetector(
          onTap: () => _confirmarEliminar(index, velocidad),
          child: Container(
            padding: const EdgeInsets.all(8),
            decoration: BoxDecoration(
              color: _C.danger.withOpacity(0.08),
              borderRadius: BorderRadius.circular(9),
            ),
            child: const Icon(Icons.delete_outline_rounded, color: _C.danger, size: 18),
          ),
        ),
      ]),
    );
  }

  /// Resumen de la ráfaga de una velocidad en su tarjeta (sólo informativo).
  Widget _buildTileRafaga(String subida, String bajada, String velocidad) {
    final perfil = _perfiles[velocidad];
    final raf = parseRafaga(perfil, subida: subida, bajada: bajada);
    if (raf != null) {
      return Row(children: [
        const Icon(Icons.bolt_rounded, size: 11, color: _C.warning),
        const SizedBox(width: 3),
        Expanded(
          child: Text(
            'Ráfaga ↑${raf.burstSubida} ↓${raf.burstBajada} · '
            'Umbral ↑${raf.umbralSubida} ↓${raf.umbralBajada} · ${raf.tiempo}s',
            style: GoogleFonts.spaceGrotesk(color: _C.warning, fontSize: 10.5, fontWeight: FontWeight.w600),
          ),
        ),
      ]);
    }
    if (perfil != null && perfil.isNotEmpty) {
      // Hay ráfaga guardada pero no sirve para esta velocidad (ej: se editó la
      // velocidad y el burst quedó menor que el max-limit): el VPS la ignora.
      return Row(children: [
        const Icon(Icons.error_outline_rounded, size: 11, color: _C.danger),
        const SizedBox(width: 3),
        Expanded(
          child: Text(
            'Ráfaga guardada no sirve para esta velocidad · se aplica sólo la velocidad',
            style: GoogleFonts.spaceGrotesk(color: _C.danger, fontSize: 10.5),
          ),
        ),
      ]);
    }
    return Row(children: [
      const Icon(Icons.bolt_rounded, size: 11, color: _C.textSec),
      const SizedBox(width: 3),
      Expanded(
        child: Text(
          'Sin ráfaga · la cola se crea sólo con la velocidad',
          style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 10.5),
        ),
      ),
    ]);
  }

  Future<void> _abrirEditarVelocidad(int index) async {
    final actual = _velocidades[index];
    final p = actual.split('/');
    final cSub = TextEditingController(text: p.isNotEmpty ? p[0].trim() : '');
    final cBaj = TextEditingController(text: p.length > 1 ? p[1].trim() : '');
    final fk = GlobalKey<FormState>();
    // ⚡ Ráfaga OPCIONAL guardada para ESTA velocidad (si tenía).
    final perfil = _perfiles[actual];
    // Sin perfil, los campos arrancan VACÍOS: al encender el switch se
    // sugieren con la velocidad que esté escrita en ese momento (aunque se
    // haya editado la velocidad en este mismo diálogo).
    final burst = _BurstCampos(velocidad: perfil == null ? '' : actual, perfil: perfil);
    bool burstOn = perfil != null && perfil.isNotEmpty;
    void disposeC() {
      cSub.dispose();
      cBaj.dispose();
      burst.dispose();
    }

    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setSt) => AlertDialog(
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
          title: Text('Editar velocidad', style: GoogleFonts.spaceGrotesk(fontSize: 16, fontWeight: FontWeight.w700)),
          content: SingleChildScrollView(
            child: Form(
              key: fk,
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                Row(children: [
                  Expanded(
                      child: _velocityField(
                          controller: cSub, label: 'SUBIDA', hint: '2M', icon: Icons.arrow_upward_rounded, color: _C.primary)),
                  const SizedBox(width: 10),
                  Expanded(
                      child: _velocityField(
                          controller: cBaj, label: 'BAJADA', hint: '6M', icon: Icons.arrow_downward_rounded, color: _C.accent)),
                ]),
                const SizedBox(height: 14),
                // ── ⚡ Ráfaga (burst) OPCIONAL ───────────────
                _buildBurstToggle(
                  activo: burstOn,
                  titulo: 'Ráfaga (burst) de esta velocidad',
                  subtitulo: burstOn
                      ? 'Se aplica a los clientes que usen esta velocidad'
                      : 'Opcional · apagada la cola usa sólo max-limit',
                  onChanged: (v) => setSt(() {
                    burstOn = v;
                    if (v) {
                      burst.sugerirSiVacio(
                          '${cSub.text.trim().toUpperCase()}/${cBaj.text.trim().toUpperCase()}');
                    }
                  }),
                ),
                if (burstOn) ...[
                  const SizedBox(height: 10),
                  _buildBurstFields(burst),
                ],
              ]),
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text('Cancelar')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _C.primary, elevation: 0),
              onPressed: () {
                if (fk.currentState!.validate()) Navigator.pop(ctx, true);
              },
              child: const Text('Guardar'),
            ),
          ],
        ),
      ),
    );
    if (ok != true) {
      disposeC();
      return;
    }

    final nS = cSub.text.trim().toUpperCase();
    final nB = cBaj.text.trim().toUpperCase();
    final nueva = '$nS/$nB';
    if (nS.isEmpty || nB.isEmpty) {
      _snack('Completa SUBIDA y BAJADA', _C.warning);
      disposeC();
      return;
    }
    if (nueva != actual && _velocidades.contains(nueva)) {
      _snack('Esa velocidad ya existe', _C.warning);
      disposeC();
      return;
    }

    // ⚡ Ráfaga OPCIONAL: se valida contra la velocidad NUEVA (mismos límites
    // que RouterOS). Si no cuadra, no se guarda nada y el operador corrige.
    Map<String, String>? perfilNuevo;
    if (burstOn) {
      final raf = parseRafaga(burst.toMap(), subida: nS, bajada: nB);
      if (raf == null) {
        _snack('Ráfaga inválida: burst-limit ≥ $nueva y umbral < burst-limit', _C.warning);
        disposeC();
        return;
      }
      perfilNuevo = raf.toMap();
    }

    setState(() {
      _velocidades[index] = nueva;
      // El perfil de ráfaga sigue a la velocidad: si cambió de nombre, se
      // mueve; si se apagó la ráfaga, se borra.
      _perfiles.remove(actual);
      _perfiles.remove(nueva);
      if (perfilNuevo != null) _perfiles[nueva] = perfilNuevo;
    });
    disposeC();
    _snack('Velocidad actualizada', _C.success);
  }

  void _confirmarEliminar(int index, String velocidad) {
    showDialog(
      context: context,
      builder: (_) => AlertDialog(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
        title: Text('Eliminar velocidad', style: GoogleFonts.spaceGrotesk(fontWeight: FontWeight.w700)),
        content: RichText(
          text: TextSpan(
            style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 14),
            children: [
              const TextSpan(text: '¿Eliminar '),
              TextSpan(text: velocidad, style: const TextStyle(color: _C.danger, fontWeight: FontWeight.w700)),
              const TextSpan(text: '?\n\nLos clientes con esta velocidad asignada no se verán afectados.'),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: Text('Cancelar', style: GoogleFonts.spaceGrotesk(color: _C.textSec)),
          ),
          ElevatedButton(
            style: ElevatedButton.styleFrom(
              backgroundColor: _C.danger,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              elevation: 0,
            ),
            onPressed: () {
              Navigator.pop(context);
              _eliminar(index);
            },
            child: Text('Eliminar', style: GoogleFonts.spaceGrotesk(color: Colors.white, fontWeight: FontWeight.w600)),
          ),
        ],
      ),
    );
  }

  Widget _buildEmptyState() {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(vertical: 32),
      decoration: BoxDecoration(
        color: _C.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: _C.warning.withOpacity(0.4), width: 1.5),
      ),
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: _C.warning.withOpacity(0.1),
            shape: BoxShape.circle,
          ),
          child: const Icon(Icons.speed_rounded, color: _C.warning, size: 32),
        ),
        const SizedBox(height: 14),
        Text('Sin velocidades configuradas', style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 15, fontWeight: FontWeight.w700)),
        const SizedBox(height: 6),
        Text(
          'Agrega las velocidades que usas en MikroTik\n'
          'para que aparezcan al crear o editar un cliente.',
          style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 12, height: 1.5),
          textAlign: TextAlign.center,
        ),
      ]),
    );
  }
}

// ─────────────────────────────────────────────
//  CAMPOS DE RÁFAGA (burst)
//  5 TextEditingController con el MISMO formato que se guarda en
//  `velocidades/{uid}.perfiles[velocidad]`:
//    { burstSubida, burstBajada, umbralSubida, umbralBajada, tiempo }
// ─────────────────────────────────────────────
class _BurstCampos {
  /// Si [perfil] trae valores, se usan; lo que falte se rellena con la
  /// ráfaga sugerida para [velocidad] (burst = 2× y umbral = velocidad).
  _BurstCampos({String velocidad = '', Map<String, dynamic>? perfil}) {
    final def = rafagaPorDefecto(velocidad);
    String val(String k, String? fallback) {
      final v = (perfil?[k] ?? '').toString().trim();
      return v.isNotEmpty ? v : (fallback ?? '');
    }

    cSub.text = val('burstSubida', def?.burstSubida);
    cBaj.text = val('burstBajada', def?.burstBajada);
    uSub.text = val('umbralSubida', def?.umbralSubida);
    uBaj.text = val('umbralBajada', def?.umbralBajada);
    tiempo.text = val('tiempo', def?.tiempo ?? '8');
  }

  final cSub = TextEditingController();
  final cBaj = TextEditingController();
  final uSub = TextEditingController();
  final uBaj = TextEditingController();
  final tiempo = TextEditingController();

  /// Mapa con los mismos nombres de campo que espera `functions/cola.js`.
  Map<String, String> toMap() => {
        'burstSubida': cSub.text.trim().toUpperCase(),
        'burstBajada': cBaj.text.trim().toUpperCase(),
        'umbralSubida': uSub.text.trim().toUpperCase(),
        'umbralBajada': uBaj.text.trim().toUpperCase(),
        'tiempo': tiempo.text.trim(),
      };

  /// Rellena los campos VACÍOS con la ráfaga sugerida para [velocidad]
  /// (se llama al encender el switch, si el operador ya escribió la velocidad).
  void sugerirSiVacio(String velocidad) {
    final def = rafagaPorDefecto(velocidad);
    if (def == null) return;
    if (cSub.text.trim().isEmpty) cSub.text = def.burstSubida;
    if (cBaj.text.trim().isEmpty) cBaj.text = def.burstBajada;
    if (uSub.text.trim().isEmpty) uSub.text = def.umbralSubida;
    if (uBaj.text.trim().isEmpty) uBaj.text = def.umbralBajada;
    if (tiempo.text.trim().isEmpty) tiempo.text = def.tiempo;
  }

  /// Deja los 5 campos en blanco (para la siguiente velocidad del formulario).
  void limpiar() {
    cSub.clear();
    cBaj.clear();
    uSub.clear();
    uBaj.clear();
    tiempo.clear();
  }

  void dispose() {
    cSub.dispose();
    cBaj.dispose();
    uSub.dispose();
    uBaj.dispose();
    tiempo.dispose();
  }
}
