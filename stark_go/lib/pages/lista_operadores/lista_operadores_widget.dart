import 'dart:async';
import 'dart:convert';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:flutter_animate/flutter_animate.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:http/http.dart' as http;

import '../../plan_model.dart';

class _C {
  static const Color primary = Color(0xFF1A73E8);
  static const Color accent = Color(0xFF00C6AE);
  static const Color success = Color(0xFF22C55E);
  static const Color warning = Color(0xFFF59E0B);
  static const Color danger = Color(0xFFE53935);
  static const Color dark = Color(0xFF0F172A);
  static const Color surface = Color(0xFFFFFFFF);
  static const Color surfaceDim = Color(0xFFF1F5F9);
  static const Color textPri = Color(0xFF0F172A);
  static const Color textSec = Color(0xFF64748B);
  static const Color border = Color(0xFFE2E8F0);
  static const Color purple = Color(0xFF7C3AED);
}

/// URL del VPS: la misma que usan las pantallas de pago y `PreciosService`.
const String _vpsUrl = 'http://5.161.88.42:3000';

class ListaOperadoresWidget extends StatefulWidget {
  const ListaOperadoresWidget({super.key});
  static String routeName = 'ListaOperadores';
  static String routePath = 'listaOperadores';

  @override
  State<ListaOperadoresWidget> createState() => _ListaOperadoresWidgetState();
}

class _ListaOperadoresWidgetState extends State<ListaOperadoresWidget> {
  String _busqueda = '';

  /// Controlador del buscador. Sin él, la "x" del campo limpiaba el filtro
  /// pero el texto se seguía viendo escrito en la caja.
  final TextEditingController _busquedaCtrl = TextEditingController();

  /// Filtro por estado de membresía. `null` = todos (chip "Total").
  /// Se cambia tocando los chips de arriba (Activos / Pronto / Vencidos).
  _EstadoMembresia? _filtro;

  @override
  void dispose() {
    _busquedaCtrl.dispose();
    super.dispose();
  }

  /// Hay una renovación en curso (bloquea los botones de todas las tarjetas).
  bool _renovando = false;

  /// uid del operador que se está renovando (spinner sólo en su tarjeta).
  String? _renovandoUid;

  /// uids de operadores que se están eliminando (spinner en su tarjeta).
  final Set<String> _eliminando = {};

  // ── Estado del operador ──────────────────────────────────
  _EstadoMembresia _estado(Timestamp? fechaTs) {
    if (fechaTs == null) return _EstadoMembresia.vencido;
    final fecha = fechaTs.toDate();
    final diff = fecha.difference(DateTime.now()).inDays;
    if (diff < 0) return _EstadoMembresia.vencido;
    if (diff <= 30) return _EstadoMembresia.proxVencer;
    return _EstadoMembresia.activo;
  }

  Color _colorEstado(_EstadoMembresia e) {
    switch (e) {
      case _EstadoMembresia.activo:
        return _C.success;
      case _EstadoMembresia.proxVencer:
        return _C.warning;
      case _EstadoMembresia.vencido:
        return _C.danger;
    }
  }

  String _labelEstado(_EstadoMembresia e, Timestamp? ts) {
    if (ts == null) return 'Sin fecha';
    final fecha = ts.toDate();
    final diff = fecha.difference(DateTime.now()).inDays;
    switch (e) {
      case _EstadoMembresia.activo:
        return 'Activo · $diff días';
      case _EstadoMembresia.proxVencer:
        return 'Vence pronto · $diff días';
      case _EstadoMembresia.vencido:
        final hace = DateTime.now().difference(fecha).inDays;
        return 'Vencido hace $hace días';
    }
  }

  // ── Renovar membresía ────────────────────────────────────
  Future<void> _renovar(
    BuildContext context,
    String docId,
    String nombre,
    Timestamp? fechaActual,
    Plan plan,
  ) async {
    final esVouchers = plan.tipo == TipoPlan.vouchers;

    // Fecha base: si todavía tiene membresía se ACUMULA sobre el vencimiento
    // actual; si ya venció (o nunca tuvo) arranca desde HOY. Se suman MESES
    // (igual que la activación por pago del VPS) y no una cantidad fija de
    // días, así "1 Año" son 12 meses reales.
    final base = (fechaActual != null && fechaActual.toDate().isAfter(DateTime.now())) ? fechaActual.toDate() : DateTime.now();
    final nuevaFecha = DateTime(base.year, base.month + plan.meses, base.day, base.hour, base.minute);

    final confirmar = await showDialog<bool>(
          context: context,
          builder: (_) => AlertDialog(
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
            title: Text('Confirmar renovación', style: GoogleFonts.spaceGrotesk(fontWeight: FontWeight.w700, fontSize: 15)),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                RichText(
                  text: TextSpan(
                    style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 14),
                    children: [
                      const TextSpan(text: 'Agregar '),
                      TextSpan(
                        text: '${plan.duracion} (${plan.meses} ${plan.meses == 1 ? 'mes' : 'meses'})',
                        style: const TextStyle(color: _C.primary, fontWeight: FontWeight.w700),
                      ),
                      const TextSpan(text: ' a la membresía de '),
                      TextSpan(
                        text: nombre,
                        style: const TextStyle(fontWeight: FontWeight.w700),
                      ),
                      const TextSpan(text: '.'),
                    ],
                  ),
                ),
                const SizedBox(height: 12),
                _cajaResumen([
                  ['Plan', esVouchers ? 'Solo Vouchers' : 'App completa'],
                  ['Tiempo nuevo', '${plan.meses} ${plan.meses == 1 ? 'mes' : 'meses'}'],
                  ['Desde', _formatFecha(base)],
                  ['Nuevo vencimiento', _formatFecha(nuevaFecha)],
                  ['Cobro', 'Manual · no se cobra'],
                ]),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context, false),
                child: Text('Cancelar', style: GoogleFonts.spaceGrotesk(color: _C.textSec)),
              ),
              ElevatedButton(
                style: ElevatedButton.styleFrom(
                  backgroundColor: _C.primary,
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  elevation: 0,
                ),
                onPressed: () => Navigator.pop(context, true),
                child: Text('Confirmar', style: GoogleFonts.spaceGrotesk(color: Colors.white, fontWeight: FontWeight.w600)),
              ),
            ],
          ),
        ) ??
        false;

    if (!confirmar) return;

    setState(() {
      _renovando = true;
      _renovandoUid = docId;
    });
    try {
      // Se escriben LOS MISMOS campos que la activación por pago del VPS
      // (`activarMembresia` en functions/index.js): así el Home, el tipo de
      // plan (App completa / Solo Vouchers) y la fecha quedan consistentes
      // sin importar por dónde se renovó.
      await FirebaseFirestore.instance.collection('user').doc(docId).set({
        'fechaVencimiento': Timestamp.fromDate(nuevaFecha),
        'planMembresia': plan.id,
        'mesesMembresia': plan.meses,
        'activo': true,
        'ultimaRenovacion': FieldValue.serverTimestamp(),
        'plan': {
          'tipo': plan.tipo.name, // 'completo' | 'vouchers'
          'id': plan.id,
          'nombre': plan.duracion,
          'meses': plan.meses,
          'precio': plan.precio,
          'actualizado': FieldValue.serverTimestamp(),
          'renovadoPorAdmin': true,
        },
      }, SetOptions(merge: true));

      _snack('${esVouchers ? 'Solo Vouchers' : 'App completa'} renovado hasta ${_formatFecha(nuevaFecha)}');
    } catch (e) {
      _snack('No se pudo renovar: $e', color: _C.danger, icon: Icons.error_outline_rounded);
    } finally {
      if (mounted) {
        setState(() {
          _renovando = false;
          _renovandoUid = null;
        });
      }
    }
  }

  // ── Aviso flotante (éxito / error) ────────────────────────
  void _snack(String msg, {Color color = _C.success, IconData icon = Icons.check_circle_rounded}) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Row(children: [
        Icon(icon, color: Colors.white, size: 18),
        const SizedBox(width: 8),
        Expanded(child: Text(msg, style: GoogleFonts.spaceGrotesk(color: Colors.white))),
      ]),
      backgroundColor: color,
      behavior: SnackBarBehavior.floating,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    ));
  }

  // ── Tipo de membresía del operador ────────────────────────
  /// 'completo' | 'vouchers' | '' (desconocido).
  /// Misma lógica que el Home y `completar_perfil`: primero el campo
  /// `plan.tipo` y, si falta, el id de `planMembresia`.
  String _tipoDe(Map<String, dynamic> d) {
    final planMap = d['plan'];
    if (planMap is Map) {
      final t = (planMap['tipo'] ?? '').toString().toLowerCase();
      if (t == 'vouchers' || t == 'completo') return t;
    }
    final id = (d['planMembresia'] ?? '').toString();
    for (final p in kPlanesVouchers) {
      if (p.id == id) return TipoPlan.vouchers.name;
    }
    for (final p in kPlanes) {
      if (p.id == id) return TipoPlan.completo.name;
    }
    return '';
  }

  /// Nombre lindo del plan según su id ('3m' → '3 Meses'); null si no existe.
  String? _nombrePlan(String id) {
    for (final p in kPlanes) {
      if (p.id == id) return p.duracion;
    }
    for (final p in kPlanesVouchers) {
      if (p.id == id) return p.duracion;
    }
    return null;
  }

  /// Texto de la membresía para la tarjeta: 'Plan 3 Meses · App completa'.
  String _planTexto(String planId, String tipo) {
    final t = tipo == TipoPlan.vouchers.name
        ? 'Solo Vouchers'
        : tipo == TipoPlan.completo.name
            ? 'App completa'
            : '';
    if (planId.isEmpty) return t.isEmpty ? 'Sin plan' : t;
    final nombre = _nombrePlan(planId) ?? planId;
    return t.isEmpty ? 'Plan $nombre' : 'Plan $nombre · $t';
  }

  // ── Botón de acción de una tarjeta ────────────────────────
  Widget _botonAccion({
    required String label,
    required IconData icon,
    required Color color,
    required bool cargando,
    VoidCallback? onTap,
    bool relleno = false,
  }) {
    final activo = onTap != null && !cargando;
    return GestureDetector(
      onTap: activo ? onTap : null,
      child: AnimatedOpacity(
        duration: const Duration(milliseconds: 150),
        opacity: activo ? 1 : 0.55,
        child: Container(
          padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 6),
          decoration: BoxDecoration(
            color: relleno ? color : color.withOpacity(0.08),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: relleno ? color : color.withOpacity(0.35), width: 1),
          ),
          child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
            if (cargando)
              SizedBox(
                width: 14,
                height: 14,
                child: CircularProgressIndicator(color: relleno ? Colors.white : color, strokeWidth: 2),
              )
            else
              Icon(icon, color: relleno ? Colors.white : color, size: 16),
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                label,
                style: GoogleFonts.spaceGrotesk(
                  color: relleno ? Colors.white : color,
                  fontSize: 11.5,
                  fontWeight: FontWeight.w700,
                ),
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ]),
        ),
      ),
    );
  }

  // ── Elegir plan y renovar ─────────────────────────────────
  /// Abre el selector de plan (App completa / Solo Vouchers, los mismos
  /// planes de la pantalla de activación) y, con el plan elegido, pide
  /// confirmación y aplica la renovación.
  Future<void> _abrirSelectorPlan(
    BuildContext context,
    String docId,
    String nombre,
    Timestamp? fechaActual,
    String tipoActual,
  ) async {
    if (_renovando || _eliminando.contains(docId)) return;
    final plan = await showModalBottomSheet<Plan>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (_) => _SelectorPlanSheet(tipoActual: tipoActual),
    );
    if (plan == null || !mounted) return;
    await _renovar(context, docId, nombre, fechaActual, plan);
  }

  // ── Eliminar operador por completo ────────────────────────
  /// Borra la cuenta del operador Y todos sus datos (Firestore + Firebase
  /// Authentication) con `POST /admin/eliminar-operador` del VPS. Es
  /// irreversible; el endpoint valida del lado del servidor que quien llama
  /// sea el dueño de la app (`user/{uid}.admin == true`).
  Future<void> _eliminarOperador(
    BuildContext context,
    String docId,
    String nombre,
    String correo,
  ) async {
    if (_renovando || _eliminando.contains(docId)) return;

    final confirmado = await showDialog<bool>(
          context: context,
          barrierDismissible: false,
          builder: (_) => _DialogoEliminar(nombre: nombre, correo: correo),
        ) ??
        false;
    if (!confirmado || !mounted) return;

    setState(() => _eliminando.add(docId));
    try {
      final user = FirebaseAuth.instance.currentUser;
      if (user == null) {
        _snack('Sesión vencida: volvé a iniciar sesión', color: _C.danger, icon: Icons.error_outline_rounded);
        return;
      }
      final token = await user.getIdToken(true);

      final resp = await http
          .post(
            Uri.parse('$_vpsUrl/admin/eliminar-operador'),
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer $token',
            },
            body: jsonEncode({'uid': docId, 'confirmar': true}),
          )
          .timeout(const Duration(seconds: 180));

      Map<String, dynamic> data = {};
      try {
        data = (jsonDecode(resp.body) as Map).cast<String, dynamic>();
      } catch (_) {
        // El VPS devolvió algo que no es JSON (ej. el 404 de un index.js viejo).
      }

      if (resp.statusCode == 200 && data['ok'] == true) {
        final resumen = data['resumen'];
        final docs = resumen is Map ? resumen.values.fold<int>(0, (a, b) => a + (b is num ? b.toInt() : 0)) : 0;
        _snack('$nombre eliminado · $docs documentos borrados');
        final errores = data['errores'];
        if (errores is List && errores.isNotEmpty) {
          debugPrint('[ADMIN-DEL] quedaron avisos: $errores');
        }
      } else if (resp.statusCode == 404) {
        _snack(
          'El servidor no tiene el endpoint: subí functions/index.js al VPS y reiniciá.',
          color: _C.danger,
          icon: Icons.error_outline_rounded,
        );
      } else {
        _snack(
          (data['error'] ?? 'No se pudo eliminar (HTTP ${resp.statusCode})').toString(),
          color: _C.danger,
          icon: Icons.error_outline_rounded,
        );
      }
    } on TimeoutException {
      _snack(
        'El servidor tardó demasiado. Revisá la lista: si quedó a medias, volver a intentar no hace daño.',
        color: _C.warning,
        icon: Icons.hourglass_bottom_rounded,
      );
    } catch (e) {
      _snack('No se pudo eliminar: $e', color: _C.danger, icon: Icons.error_outline_rounded);
    } finally {
      if (mounted) setState(() => _eliminando.remove(docId));
    }
  }

  String _formatFecha(DateTime d) => '${d.day.toString().padLeft(2, '0')}/${d.month.toString().padLeft(2, '0')}/${d.year}';

  String _iniciales(String nombre, String apellido) {
    final n = nombre.trim().isNotEmpty ? nombre.trim()[0].toUpperCase() : '';
    final a = apellido.trim().isNotEmpty ? apellido.trim()[0].toUpperCase() : '';
    return '$n$a';
  }

  // ════════════════════════════════════════════════════════
  //  BUILD
  // ════════════════════════════════════════════════════════
  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: _C.surfaceDim,
      body: SafeArea(
        child: Column(children: [
          _buildTopBar(context),
          Expanded(
            child: StreamBuilder<QuerySnapshot>(
              stream: FirebaseFirestore.instance.collection('user').where('rol', isEqualTo: 'operador').snapshots(),
              builder: (context, snap) {
                if (!snap.hasData) {
                  return Center(
                    child: CircularProgressIndicator(color: _C.primary, strokeWidth: 2.5),
                  );
                }

                final todos = snap.data!.docs;

                // ── Filtros: chip de estado (arriba) + buscador ──
                final q = _busqueda.trim().toLowerCase();
                final filtrados = todos.where((doc) {
                  final d = doc.data() as Map<String, dynamic>;
                  if (_filtro != null && _estado(d['fechaVencimiento'] as Timestamp?) != _filtro) {
                    return false;
                  }
                  if (q.isEmpty) return true;
                  final nombre = '${d['nombre'] ?? ''} ${d['apellido'] ?? ''}'.toLowerCase();
                  final correo = (d['email'] ?? '').toString().toLowerCase();
                  return nombre.contains(q) || correo.contains(q);
                }).toList();

                // ── Stats ──
                final activos = todos.where((doc) {
                  final d = doc.data() as Map<String, dynamic>;
                  final ts = d['fechaVencimiento'] as Timestamp?;
                  return _estado(ts) == _EstadoMembresia.activo;
                }).length;
                final proxVencer = todos.where((doc) {
                  final d = doc.data() as Map<String, dynamic>;
                  final ts = d['fechaVencimiento'] as Timestamp?;
                  return _estado(ts) == _EstadoMembresia.proxVencer;
                }).length;
                final vencidos = todos.where((doc) {
                  final d = doc.data() as Map<String, dynamic>;
                  final ts = d['fechaVencimiento'] as Timestamp?;
                  return _estado(ts) == _EstadoMembresia.vencido;
                }).length;

                return SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 30),
                  child: Column(children: [
                    // ── Stats ──
                    _buildStats(todos.length, activos, proxVencer, vencidos).animate().fadeIn(duration: 300.ms),

                    if (_filtro == null && _busqueda.trim().isEmpty) ...[
                      const SizedBox(height: 6),
                      Text(
                        'Tocá un contador para ver sólo esos operadores',
                        style: GoogleFonts.spaceGrotesk(color: _C.textSec.withOpacity(0.8), fontSize: 10.5),
                      ),
                    ],

                    const SizedBox(height: 14),

                    // ── Buscador ──
                    _buildBuscador(),

                    if (_filtro != null || _busqueda.trim().isNotEmpty) ...[
                      const SizedBox(height: 8),
                      _buildResumenFiltro(filtrados.length, todos.length),
                    ],

                    const SizedBox(height: 10),

                    if (filtrados.isEmpty)
                      _buildVacio()
                    else
                      ...filtrados.asMap().entries.map((e) {
                        final doc = e.value;
                        final d = doc.data() as Map<String, dynamic>;
                        return _buildCard(doc.id, d).animate().fadeIn(duration: 300.ms, delay: (e.key * 60).ms).slideY(begin: 0.04, end: 0);
                      }),
                  ]),
                );
              },
            ),
          ),
        ]),
      ),
    );
  }

  // ── Top bar ──────────────────────────────────────────────
  Widget _buildTopBar(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
      child: Row(children: [
        GestureDetector(
          onTap: () => Navigator.pop(context),
          child: Container(
            width: 44,
            height: 44,
            decoration: BoxDecoration(
              color: _C.surface,
              borderRadius: BorderRadius.circular(12),
              boxShadow: [BoxShadow(color: Colors.black.withOpacity(0.06), blurRadius: 8, offset: const Offset(0, 2))],
            ),
            child: const Icon(Icons.arrow_back_ios_new_rounded, color: _C.textPri, size: 18),
          ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('Operadores', style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 20, fontWeight: FontWeight.w800)),
            Text('Gestión de membresías', style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 12)),
          ]),
        ),
      ]),
    );
  }

  // ── Stats (tocables: filtran la lista) ───────────────────
  Widget _buildStats(int total, int activos, int proxVencer, int vencidos) {
    return Row(children: [
      _statChip(
        Icons.people_rounded,
        total.toString(),
        'Total',
        _C.primary,
        seleccionado: _filtro == null,
        onTap: () => _aplicarFiltro(null),
      ),
      const SizedBox(width: 8),
      _statChip(
        Icons.wifi_rounded,
        activos.toString(),
        'Activos',
        _C.success,
        seleccionado: _filtro == _EstadoMembresia.activo,
        onTap: () => _aplicarFiltro(_EstadoMembresia.activo),
      ),
      const SizedBox(width: 8),
      _statChip(
        Icons.warning_amber_rounded,
        proxVencer.toString(),
        'Pronto',
        _C.warning,
        seleccionado: _filtro == _EstadoMembresia.proxVencer,
        onTap: () => _aplicarFiltro(_EstadoMembresia.proxVencer),
      ),
      const SizedBox(width: 8),
      _statChip(
        Icons.block_rounded,
        vencidos.toString(),
        'Vencidos',
        _C.danger,
        seleccionado: _filtro == _EstadoMembresia.vencido,
        onTap: () => _aplicarFiltro(_EstadoMembresia.vencido),
      ),
    ]);
  }

  Widget _statChip(
    IconData icon,
    String valor,
    String label,
    Color color, {
    bool seleccionado = false,
    VoidCallback? onTap,
  }) {
    return Expanded(
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 180),
          padding: const EdgeInsets.symmetric(vertical: 10),
          decoration: BoxDecoration(
            color: color.withOpacity(seleccionado ? 0.18 : 0.08),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: color.withOpacity(seleccionado ? 0.85 : 0.25),
              width: seleccionado ? 1.6 : 1,
            ),
          ),
          child: Column(children: [
            Icon(icon, color: color, size: 16),
            const SizedBox(height: 4),
            Text(valor, style: GoogleFonts.spaceGrotesk(color: color, fontSize: 16, fontWeight: FontWeight.w800)),
            Text(
              label,
              style: GoogleFonts.spaceGrotesk(
                color: seleccionado ? color : _C.textSec,
                fontSize: 9,
                fontWeight: seleccionado ? FontWeight.w700 : FontWeight.w500,
              ),
            ),
          ]),
        ),
      ),
    );
  }

  /// Cambia el filtro de estado. Tocar el chip ya activo (o "Total") lo quita,
  /// así se vuelve a ver la lista completa.
  void _aplicarFiltro(_EstadoMembresia? estado) {
    setState(() => _filtro = (_filtro == estado) ? null : estado);
  }

  /// Borra el filtro de estado y el texto del buscador.
  void _limpiarFiltros() {
    _busquedaCtrl.clear();
    setState(() {
      _filtro = null;
      _busqueda = '';
    });
  }

  String _labelFiltro(_EstadoMembresia e) {
    switch (e) {
      case _EstadoMembresia.activo:
        return 'Activos';
      case _EstadoMembresia.proxVencer:
        return 'Pronto a vencer';
      case _EstadoMembresia.vencido:
        return 'Vencidos';
    }
  }

  /// Línea que avisa qué filtro está puesto: "Mostrando 3 de 12 · Vencidos [Limpiar]".
  Widget _buildResumenFiltro(int mostrando, int total) {
    final partes = <String>[];
    if (_filtro != null) partes.add(_labelFiltro(_filtro!));
    final texto = _busqueda.trim();
    if (texto.isNotEmpty) partes.add('buscando "$texto"');

    return Row(children: [
      Expanded(
        child: Text(
          'Mostrando $mostrando de $total${partes.isEmpty ? '' : ' · ${partes.join(' · ')}'}',
          style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11, fontWeight: FontWeight.w600),
          overflow: TextOverflow.ellipsis,
        ),
      ),
      TextButton(
        onPressed: _limpiarFiltros,
        style: TextButton.styleFrom(
          padding: const EdgeInsets.symmetric(horizontal: 8),
          minimumSize: Size.zero,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
        child: Text(
          'Limpiar',
          style: GoogleFonts.spaceGrotesk(color: _C.primary, fontSize: 11.5, fontWeight: FontWeight.w700),
        ),
      ),
    ]);
  }

  // ── Buscador ─────────────────────────────────────────────
  Widget _buildBuscador() {
    return TextField(
      controller: _busquedaCtrl,
      onChanged: (v) => setState(() => _busqueda = v),
      textInputAction: TextInputAction.search,
      style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 14),
      decoration: InputDecoration(
        hintText: 'Buscar por nombre o correo...',
        hintStyle: GoogleFonts.spaceGrotesk(color: _C.textSec.withOpacity(0.5), fontSize: 13),
        prefixIcon: const Icon(Icons.search_rounded, color: _C.textSec, size: 20),
        suffixIcon: _busqueda.isNotEmpty
            ? IconButton(
                tooltip: 'Borrar búsqueda',
                onPressed: () => setState(() {
                  _busquedaCtrl.clear();
                  _busqueda = '';
                }),
                icon: const Icon(Icons.close_rounded, color: _C.textSec, size: 18),
              )
            : null,
        filled: true,
        fillColor: _C.surface,
        contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13),
        enabledBorder: OutlineInputBorder(borderSide: BorderSide(color: _C.border, width: 1.2), borderRadius: BorderRadius.circular(14)),
        focusedBorder: OutlineInputBorder(borderSide: BorderSide(color: _C.primary, width: 1.8), borderRadius: BorderRadius.circular(14)),
      ),
    );
  }

  // ── Card operador ────────────────────────────────────────
  Widget _buildCard(String docId, Map<String, dynamic> d) {
    final nombre = (d['nombre'] ?? '').toString();
    final apellido = (d['apellido'] ?? '').toString();
    final correo = (d['email'] ?? '').toString();
    final ts = d['fechaVencimiento'] as Timestamp?;
    final plan = (d['planMembresia'] ?? '').toString();
    final tipo = _tipoDe(d);
    final estado = _estado(ts);
    final color = _colorEstado(estado);
    final labelEstado = _labelEstado(estado, ts);
    final fechaStr = ts != null ? _formatFecha(ts.toDate()) : '—';

    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      decoration: BoxDecoration(
        color: _C.surface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(
          color: estado == _EstadoMembresia.vencido ? _C.danger.withOpacity(0.4) : _C.border,
          width: 1,
        ),
        boxShadow: [BoxShadow(color: Colors.black.withOpacity(0.03), blurRadius: 10, offset: const Offset(0, 3))],
      ),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          // ── Header ──
          Row(children: [
            Container(
              width: 46,
              height: 46,
              decoration: BoxDecoration(
                color: color.withOpacity(0.12),
                shape: BoxShape.circle,
              ),
              child: Center(
                child: Text(
                  _iniciales(nombre, apellido),
                  style: GoogleFonts.spaceGrotesk(color: color, fontSize: 15, fontWeight: FontWeight.w800),
                ),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Row(children: [
                  Flexible(
                    child: Text(
                      '$nombre $apellido',
                      style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 14, fontWeight: FontWeight.w700),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                    decoration: BoxDecoration(
                      color: color.withOpacity(0.1),
                      borderRadius: BorderRadius.circular(20),
                      border: Border.all(color: color.withOpacity(0.3), width: 1),
                    ),
                    child: Text(
                      estado == _EstadoMembresia.activo
                          ? 'Activo'
                          : estado == _EstadoMembresia.proxVencer
                              ? 'Pronto'
                              : 'Vencido',
                      style: GoogleFonts.spaceGrotesk(color: color, fontSize: 10, fontWeight: FontWeight.w700),
                    ),
                  ),
                ]),
                Text(correo, style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11), overflow: TextOverflow.ellipsis),
              ]),
            ),
          ]),

          const SizedBox(height: 10),

          // ── Info membresía ──
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            decoration: BoxDecoration(
              color: _C.surfaceDim,
              borderRadius: BorderRadius.circular(10),
            ),
            child: Row(children: [
              Icon(Icons.workspace_premium_rounded, color: color, size: 14),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  '${_planTexto(plan, tipo)}  ·  Vence $fechaStr',
                  style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 11, fontWeight: FontWeight.w600),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              const SizedBox(width: 8),
              Text(
                labelEstado,
                style: GoogleFonts.spaceGrotesk(color: color, fontSize: 10, fontWeight: FontWeight.w600),
              ),
            ]),
          ),

          const SizedBox(height: 10),

          // ── Acciones ──
          Text(
            'Renovación manual · no se le cobra nada al operador',
            style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 10.5, fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 6),
          Row(children: [
            Expanded(
              flex: 3,
              child: _botonAccion(
                label: 'Renovar membresía',
                icon: Icons.autorenew_rounded,
                color: _C.primary,
                relleno: true,
                cargando: _renovandoUid == docId,
                onTap: (_renovando || _eliminando.contains(docId))
                    ? null
                    : () => _abrirSelectorPlan(context, docId, '$nombre $apellido', ts, tipo),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              flex: 2,
              child: _botonAccion(
                label: 'Eliminar',
                icon: Icons.delete_outline_rounded,
                color: _C.danger,
                cargando: _eliminando.contains(docId),
                onTap: (_renovando || _eliminando.contains(docId))
                    ? null
                    : () => _eliminarOperador(context, docId, '$nombre $apellido', correo),
              ),
            ),
          ]),
        ]),
      ),
    );
  }

  // ── Vacío ────────────────────────────────────────────────
  Widget _buildVacio() {
    final texto = _busqueda.trim();
    final hayFiltro = _filtro != null || texto.isNotEmpty;

    final IconData icon;
    final String titulo;
    switch (_filtro) {
      case _EstadoMembresia.activo:
        icon = Icons.wifi_rounded;
        titulo = 'No hay operadores activos';
      case _EstadoMembresia.proxVencer:
        icon = Icons.warning_amber_rounded;
        titulo = 'Ningún operador está por vencer';
      case _EstadoMembresia.vencido:
        icon = Icons.block_rounded;
        titulo = 'No hay operadores vencidos';
      case null:
        icon = Icons.people_outline_rounded;
        titulo = 'No se encontraron operadores';
    }

    return Container(
      margin: const EdgeInsets.only(top: 40),
      child: Column(children: [
        Icon(icon, color: _C.textSec.withOpacity(0.4), size: 48),
        const SizedBox(height: 12),
        Text(titulo, style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 14)),
        if (texto.isNotEmpty) ...[
          const SizedBox(height: 4),
          Text(
            'Ningún nombre o correo coincide con "$texto"',
            textAlign: TextAlign.center,
            style: GoogleFonts.spaceGrotesk(color: _C.textSec.withOpacity(0.8), fontSize: 12),
          ),
        ],
        if (hayFiltro) ...[
          const SizedBox(height: 10),
          TextButton.icon(
            onPressed: _limpiarFiltros,
            icon: const Icon(Icons.filter_alt_off_rounded, color: _C.primary, size: 16),
            label: Text(
              'Quitar filtros',
              style: GoogleFonts.spaceGrotesk(color: _C.primary, fontSize: 12.5, fontWeight: FontWeight.w700),
            ),
          ),
        ],
      ]),
    );
  }
}

// ════════════════════════════════════════════════════════════
//  WIDGETS DE APOYO
// ════════════════════════════════════════════════════════════

/// Caja gris con filas "etiqueta / valor" (resumen de la renovación).
Widget _cajaResumen(List<List<String>> filas) {
  return Container(
    width: double.infinity,
    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
    decoration: BoxDecoration(
      color: _C.surfaceDim,
      borderRadius: BorderRadius.circular(12),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: filas
          .map((f) => Padding(
                padding: const EdgeInsets.symmetric(vertical: 1.5),
                child: Row(children: [
                  Expanded(
                    child: Text(f[0], style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11.5)),
                  ),
                  const SizedBox(width: 8),
                  Text(
                    f[1],
                    style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 11.5, fontWeight: FontWeight.w700),
                  ),
                ]),
              ))
          .toList(),
    ),
  );
}

/// Renglón de "esto se va a borrar" del diálogo de eliminación.
Widget _filaPeligro(String texto) {
  return Padding(
    padding: const EdgeInsets.only(bottom: 6),
    child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
      const Padding(
        padding: EdgeInsets.only(top: 1.5),
        child: Icon(Icons.remove_circle_outline_rounded, color: _C.danger, size: 14),
      ),
      const SizedBox(width: 8),
      Expanded(
        child: Text(
          texto,
          style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 12, height: 1.35),
        ),
      ),
    ]),
  );
}

// ════════════════════════════════════════════════════════════
//  SELECTOR DE PLAN A RENOVAR
//
//  Usa los MISMOS planes que la pantalla de activación
//  (`kPlanes` / `kPlanesVouchers` de `plan_model.dart`) y devuelve el
//  [Plan] elegido con `Navigator.pop`, para no duplicar precios.
// ════════════════════════════════════════════════════════════
class _SelectorPlanSheet extends StatefulWidget {
  const _SelectorPlanSheet({required this.tipoActual});

  /// 'completo' | 'vouchers' | '' → en qué pestaña abre.
  final String tipoActual;

  @override
  State<_SelectorPlanSheet> createState() => _SelectorPlanSheetState();
}

class _SelectorPlanSheetState extends State<_SelectorPlanSheet> {
  late bool _vouchers = widget.tipoActual == TipoPlan.vouchers.name;

  @override
  Widget build(BuildContext context) {
    final planes = _vouchers ? kPlanesVouchers : kPlanes;
    final color = _vouchers ? _C.accent : _C.primary;

    return SafeArea(
      top: false,
      child: Container(
        constraints: BoxConstraints(maxHeight: MediaQuery.of(context).size.height * 0.85),
        decoration: const BoxDecoration(
          color: _C.surface,
          borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
        ),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          // Manija
          Container(
            width: 42,
            height: 4,
            margin: const EdgeInsets.only(top: 10, bottom: 14),
            decoration: BoxDecoration(color: _C.border, borderRadius: BorderRadius.circular(4)),
          ),
          // Encabezado
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 18),
            child: Row(children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(color: color.withOpacity(0.1), borderRadius: BorderRadius.circular(12)),
                child: Icon(Icons.autorenew_rounded, color: color, size: 20),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('Renovar membresía', style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 16, fontWeight: FontWeight.w800)),
                  Text('Elegí el plan y el tiempo', style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11.5)),
                ]),
              ),
              // "x" para cerrar: con área de toque grande (antes eran 22 px sin
              // padding y costaba acertarle).
              InkWell(
                onTap: () => Navigator.pop(context),
                borderRadius: BorderRadius.circular(20),
                child: Container(
                  width: 38,
                  height: 38,
                  alignment: Alignment.center,
                  child: const Icon(Icons.close_rounded, color: _C.textSec, size: 22),
                ),
              ),
            ]),
          ),
          const SizedBox(height: 14),
          // Pestañas: App completa / Solo Vouchers
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 18),
            child: Row(children: [
              _tab('App completa', Icons.dashboard_customize_rounded, !_vouchers, _C.primary, () => setState(() => _vouchers = false)),
              const SizedBox(width: 8),
              _tab('Solo Vouchers', Icons.vpn_key_rounded, _vouchers, _C.accent, () => setState(() => _vouchers = true)),
            ]),
          ),
          const SizedBox(height: 10),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 18),
            child: Text(
              'Renovación manual: el operador no paga nada desde la app.',
              textAlign: TextAlign.center,
              style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 10.5),
            ),
          ),
          const SizedBox(height: 8),
          // Planes
          Flexible(
            child: ListView.separated(
              shrinkWrap: true,
              padding: const EdgeInsets.fromLTRB(18, 4, 18, 12),
              itemCount: planes.length,
              separatorBuilder: (_, __) => const SizedBox(height: 10),
              itemBuilder: (_, i) => _tarjeta(planes[i]),
            ),
          ),
          // Salir sin renovar (además de la "x" de arriba y de deslizar abajo)
          Padding(
            padding: const EdgeInsets.fromLTRB(18, 0, 18, 14),
            child: SizedBox(
              width: double.infinity,
              child: TextButton(
                onPressed: () => Navigator.pop(context),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(12),
                    side: const BorderSide(color: _C.border, width: 1.2),
                  ),
                ),
                child: Text(
                  'Cancelar',
                  style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 13, fontWeight: FontWeight.w700),
                ),
              ),
            ),
          ),
        ]),
      ),
    );
  }

  // ── Pestaña App completa / Solo Vouchers ──
  Widget _tab(String label, IconData icon, bool activo, Color color, VoidCallback onTap) {
    return Expanded(
      child: GestureDetector(
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(vertical: 10),
          decoration: BoxDecoration(
            color: activo ? color : _C.surfaceDim,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: activo ? color : _C.border, width: 1.2),
          ),
          child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
            Icon(icon, color: activo ? Colors.white : _C.textSec, size: 15),
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                label,
                style: GoogleFonts.spaceGrotesk(
                  color: activo ? Colors.white : _C.textSec,
                  fontSize: 12,
                  fontWeight: FontWeight.w700,
                ),
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ]),
        ),
      ),
    );
  }

  // ── Tarjeta de un plan (tocar = elegirlo) ──
  Widget _tarjeta(Plan p) {
    return GestureDetector(
      onTap: () => Navigator.pop(context, p),
      child: Container(
        padding: const EdgeInsets.all(13),
        decoration: BoxDecoration(
          color: p.destacado ? p.color.withOpacity(0.06) : _C.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: p.destacado ? p.color : _C.border, width: p.destacado ? 1.5 : 1.2),
        ),
        child: Row(children: [
          Container(
            width: 42,
            height: 42,
            decoration: BoxDecoration(color: p.color.withOpacity(0.12), borderRadius: BorderRadius.circular(12)),
            child: Icon(p.icon, color: p.color, size: 20),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Flexible(
                  child: Text(
                    p.duracion,
                    style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 14, fontWeight: FontWeight.w800),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                const SizedBox(width: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(color: p.color.withOpacity(0.12), borderRadius: BorderRadius.circular(20)),
                  child: Text(
                    p.badge,
                    style: GoogleFonts.spaceGrotesk(color: p.color, fontSize: 8.5, fontWeight: FontWeight.w800),
                  ),
                ),
              ]),
              const SizedBox(height: 2),
              Text(
                '${p.sublabel} · ${p.meses} ${p.meses == 1 ? 'mes' : 'meses'}',
                style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 10.5),
              ),
              const SizedBox(height: 1),
              Text(
                'US\$${p.precio} · ${p.precioCopTexto}',
                style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 10),
              ),
            ]),
          ),
          const Icon(Icons.chevron_right_rounded, color: _C.textSec, size: 20),
        ]),
      ),
    );
  }
}

// ════════════════════════════════════════════════════════════
//  CONFIRMACIÓN DE BORRADO TOTAL
//
//  Hay que escribir "ELIMINAR" para habilitar el botón rojo: es la única
//  acción de la app que borra datos sin vuelta atrás.
// ════════════════════════════════════════════════════════════
class _DialogoEliminar extends StatefulWidget {
  const _DialogoEliminar({required this.nombre, required this.correo});

  final String nombre;
  final String correo;

  @override
  State<_DialogoEliminar> createState() => _DialogoEliminarState();
}

class _DialogoEliminarState extends State<_DialogoEliminar> {
  final TextEditingController _ctrl = TextEditingController();
  bool _ok = false;

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
      title: Row(children: [
        Container(
          width: 34,
          height: 34,
          decoration: BoxDecoration(color: _C.danger.withOpacity(0.12), borderRadius: BorderRadius.circular(10)),
          child: const Icon(Icons.delete_forever_rounded, color: _C.danger, size: 18),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            'Eliminar operador',
            style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 15, fontWeight: FontWeight.w800),
          ),
        ),
      ]),
      content: SizedBox(
        width: 340,
        child: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(widget.nombre, style: GoogleFonts.spaceGrotesk(color: _C.textPri, fontSize: 13.5, fontWeight: FontWeight.w700)),
            if (widget.correo.isNotEmpty) Text(widget.correo, style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11)),
            const SizedBox(height: 12),
            _filaPeligro('Se borra su cuenta de acceso: no va a poder volver a entrar con ese correo.'),
            _filaPeligro('Se borran sus clientes, pagos, planes, equipos, vouchers, consumo e informes.'),
            _filaPeligro('Se borra su configuración (MikroTik, VPN, velocidades, WhatsApp y su portal del VPS).'),
            const SizedBox(height: 4),
            Text('Esta acción NO se puede deshacer.',
                style: GoogleFonts.spaceGrotesk(color: _C.danger, fontSize: 12, fontWeight: FontWeight.w800)),
            const SizedBox(height: 14),
            Text('Escribí ELIMINAR para confirmar:',
                style: GoogleFonts.spaceGrotesk(color: _C.textSec, fontSize: 11, fontWeight: FontWeight.w600)),
            const SizedBox(height: 6),
            TextField(
              controller: _ctrl,
              textCapitalization: TextCapitalization.characters,
              onChanged: (v) => setState(() => _ok = v.trim().toUpperCase() == 'ELIMINAR'),
              style: GoogleFonts.spaceGrotesk(
                color: _C.textPri,
                fontSize: 14,
                fontWeight: FontWeight.w700,
                letterSpacing: 1.5,
              ),
              decoration: InputDecoration(
                hintText: 'ELIMINAR',
                hintStyle: GoogleFonts.spaceGrotesk(
                  color: _C.textSec.withOpacity(0.4),
                  fontSize: 13,
                  letterSpacing: 1.5,
                ),
                filled: true,
                fillColor: _C.surfaceDim,
                isDense: true,
                contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
                enabledBorder: OutlineInputBorder(
                  borderSide: BorderSide(color: _C.border, width: 1.2),
                  borderRadius: BorderRadius.circular(12),
                ),
                focusedBorder: OutlineInputBorder(
                  borderSide: const BorderSide(color: _C.danger, width: 1.6),
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
            ),
          ]),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context, false),
          child: Text('Cancelar', style: GoogleFonts.spaceGrotesk(color: _C.textSec)),
        ),
        ElevatedButton(
          style: ElevatedButton.styleFrom(
            backgroundColor: _C.danger,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            elevation: 0,
          ),
          onPressed: _ok ? () => Navigator.pop(context, true) : null,
          child: Text('Eliminar todo', style: GoogleFonts.spaceGrotesk(color: Colors.white, fontWeight: FontWeight.w700)),
        ),
      ],
    );
  }
}

enum _EstadoMembresia { activo, proxVencer, vencido }
