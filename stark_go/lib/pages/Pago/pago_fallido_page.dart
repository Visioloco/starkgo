import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_animate/flutter_animate.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:http/http.dart' as http;

import '../../plan_model.dart';
import '../../services/notificaciones_service.dart';
import '../../services/soporte_service.dart';
import '../renovar_membresia/renovar_membresia_widget.dart';
import 'pago_exitoso_page.dart';

class PagoFallidoPage extends StatefulWidget {
  final Plan plan;
  final bool esPendiente;

  /// Pasarela con la que se pagó: `'epayco'`, `'rapid'`, `'mercadoPago'`,
  /// `'paypal'` (o vacío en builds viejos). Decide a qué endpoint se le pide
  /// la verificación del cobro.
  final String metodo;

  /// Factura/orden que devolvió el VPS (ePayco: `ordenId`). Se manda a
  /// `/epayco/verificar` para revisar ESA orden.
  final String? ordenId;

  const PagoFallidoPage({
    super.key,
    required this.plan,
    this.esPendiente = false,
    this.metodo = '',
    this.ordenId,
  });

  @override
  State<PagoFallidoPage> createState() => _PagoFallidoPageState();
}

class _PagoFallidoPageState extends State<PagoFallidoPage> with TickerProviderStateMixin {
  late AnimationController _bgController;
  late AnimationController _shakeController;

  /// URL del VPS (mismo que usan los botones de pago).
  static const String _vpsUrl = 'http://5.161.88.42:3000';

  /// true mientras se consulta al VPS si el pago ya se acreditó.
  bool _verificando = false;

  /// Auto-chequeo (sólo cuando el pago está PENDIENTE): cada [_intervaloAuto]
  /// segundos le preguntamos al VPS si la pasarela ya acreditó el pago. En
  /// cuanto lo acredita, la pantalla de éxito aparece **sola**.
  Timer? _autoTimer;
  static const int _maxIntentos = 20;
  static const Duration _intervaloAuto = Duration(seconds: 12);

  /// Intentos hechos (manuales + automáticos).
  int _intentos = 0;

  /// ¿Sigue activo el auto-chequeo?
  bool get _autoActivo => _autoTimer != null;

  @override
  void initState() {
    super.initState();
    HapticFeedback.vibrate();

    // 🔔 Notificación local del resultado del pago.
    if (widget.esPendiente) {
      NotificacionesService.instance.notificarPagoPendiente(
        titulo: '⏳ Pago en revisión · ${widget.plan.duracion}',
        detalle: 'El pago de ${widget.plan.precioCopTexto} quedó en revisión '
            '(banco/pasarela). Lo revisamos automáticamente: se activa solo '
            'cuando se apruebe.',
      );
    } else {
      NotificacionesService.instance.notificarPagoFallido(
        titulo: '❌ Pago rechazado · ${widget.plan.duracion}',
        detalle: 'No se pudo procesar el pago de '
            '${widget.plan.precioCopTexto}. Probá con otra tarjeta '
            'o con Mercado Pago.',
      );
    }
    _bgController = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 4),
    )..repeat();
    _shakeController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 600),
    )..forward();

    // 🔄 Auto-chequeo del pago pendiente: revisamos solos cada [_intervaloAuto]
    //    segundos. En cuanto la pasarela acredita el pago, se muestra la
    //    pantalla de éxito sin que el cliente toque nada (el botón manual
    //    sigue estando).
    if (widget.esPendiente) {
      Future.delayed(const Duration(seconds: 4), () {
        if (mounted) _verificarPago(silencioso: true);
      });
      _autoTimer = Timer.periodic(_intervaloAuto, (_) {
        if (!mounted || _verificando) return;
        if (_intentos >= _maxIntentos) {
          _autoTimer?.cancel();
          _autoTimer = null;
          if (mounted) setState(() {}); // refresca el texto de ayuda
          return;
        }
        _verificarPago(silencioso: true);
      });
    }

    SystemChrome.setSystemUIOverlayStyle(const SystemUiOverlayStyle(
      statusBarColor: Colors.transparent,
      statusBarIconBrightness: Brightness.light,
    ));
  }

  @override
  void dispose() {
    _autoTimer?.cancel();
    _bgController.dispose();
    _shakeController.dispose();
    super.dispose();
  }

  Color get _color => widget.esPendiente ? const Color(0xFFF59E0B) : const Color(0xFFE53935);

  IconData get _icono => widget.esPendiente ? Icons.hourglass_empty_rounded : Icons.cancel_rounded;

  String get _titulo => widget.esPendiente ? 'Pago pendiente' : 'Pago rechazado';

  String get _subtitulo => widget.esPendiente
      ? 'Tu pago está siendo procesado.\nLo revisamos automáticamente: si se acredita, se activa solo.'
      : 'No pudimos procesar tu pago.\nPor favor intenta con otro método.';

  // ══════════════════════════════════════════════════════════
  //  Verificar el pago contra el VPS
  //  El VPS revisa los pagos ACREDITADOS del usuario en la pasarela con la que
  //  pagó (Rapid / ePayco / Mercado Pago) y en las demás como respaldo; si
  //  encuentra uno, activa la membresía y acá mostramos el éxito.
  //
  //  ⚠️ Antes esto pedía SIEMPRE `/rapid/verificar`: un pago con ePayco o con
  //     Mercado Pago que quedaba "pendiente" no se podía verificar nunca.
  //
  //  `silencioso` = lo llama el auto-chequeo (cada [_intervaloAuto] segundos):
  //  en ese caso no mostramos avisos cuando todavía no figura el pago.
  // ══════════════════════════════════════════════════════════
  Future<void> _verificarPago({bool silencioso = false}) async {
    if (_verificando) return;
    final user = FirebaseAuth.instance.currentUser;
    if (user == null) {
      _autoTimer?.cancel();
      _autoTimer = null;
      if (!silencioso) {
        _snack('Sesión expirada. Volvé a iniciar sesión.', const Color(0xFFE53935));
      }
      return;
    }
    _intentos++;
    setState(() => _verificando = true);
    try {
      final token = await user.getIdToken(true);
      // Endpoint según la pasarela con la que se pagó (el segundo es respaldo:
      // en el VPS todos revisan las tres pasarelas).
      final rutas = switch (widget.metodo) {
        'epayco' => const ['/epayco/verificar', '/rapid/verificar'],
        'mercadoPago' => const ['/mp/verificar', '/rapid/verificar'],
        // PayPal: endpoint propio (revisa las órdenes guardadas contra la API
        // de PayPal) y `/rapid/verificar` como respaldo, que ahora también
        // incluye PayPal. Antes 'paypal' caía en el `_` y sólo se probaba
        // `/rapid/verificar`, donde PayPal no existía.
        'paypal' => const ['/paypal/verificar', '/rapid/verificar'],
        _ => const ['/rapid/verificar'],
      };

      var pagado = false;
      for (final ruta in rutas) {
        final resp = await http
            .post(
              Uri.parse('$_vpsUrl$ruta'),
              headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer $token',
              },
              body: jsonEncode({
                'planId': widget.plan.id,
                if (widget.ordenId != null && widget.ordenId!.isNotEmpty)
                  'factura': widget.ordenId,
              }),
            )
            .timeout(const Duration(seconds: 25));

        if (resp.statusCode != 200) continue;
        Map<String, dynamic> data = const {};
        try {
          final dec = jsonDecode(resp.body);
          if (dec is Map<String, dynamic>) data = dec;
        } catch (_) {}
        if (data['pagado'] == true) {
          pagado = true;
          break;
        }
      }

      if (!mounted) return;
      if (pagado) {
        _autoTimer?.cancel();
        _autoTimer = null;
        Navigator.of(context).pushReplacement(
          MaterialPageRoute(builder: (_) => PagoExitosoPage(plan: widget.plan)),
        );
        return;
      }
      if (silencioso) return;
      _snack(
        'Todavía no figura el pago acreditado.\n'
        'Si ya pagaste, esperá un minuto y tocá de nuevo.',
        const Color(0xFFF59E0B),
      );
    } catch (e) {
      if (mounted) {
        _snack('No se pudo verificar el pago: $e', const Color(0xFFE53935));
      }
    } finally {
      if (mounted) setState(() => _verificando = false);
    }
  }

  void _snack(String msg, Color color) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(msg, style: GoogleFonts.dmSans(color: Colors.white, fontSize: 13)),
      backgroundColor: color,
      behavior: SnackBarBehavior.floating,
      duration: const Duration(seconds: 5),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    ));
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFF0F172A),
      body: Stack(children: [
        Positioned.fill(
          child: CustomPaint(
            painter: _FallidoPainter(
              animation: _bgController,
              esPendiente: widget.esPendiente,
            ),
          ),
        ),
        SafeArea(
          child: SingleChildScrollView(
            physics: const BouncingScrollPhysics(),
            padding: const EdgeInsets.fromLTRB(20, 20, 20, 40),
            child: Column(children: [
              const SizedBox(height: 30),

              // ── Ícono con shake ──
              AnimatedBuilder(
                animation: _shakeController,
                builder: (_, child) {
                  final shake = math.sin(_shakeController.value * math.pi * 6) * (1 - _shakeController.value) * 8;
                  return Transform.translate(offset: Offset(shake, 0), child: child);
                },
                child: Stack(alignment: Alignment.center, children: [
                  Container(width: 120, height: 120, decoration: BoxDecoration(shape: BoxShape.circle, color: _color.withOpacity(0.06))),
                  Container(
                    width: 96,
                    height: 96,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: _color.withOpacity(0.1),
                      border: Border.all(color: _color.withOpacity(0.3), width: 1.5),
                    ),
                  ),
                  Container(
                    width: 74,
                    height: 74,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      gradient: LinearGradient(colors: [_color, _color.withOpacity(0.7)]),
                      boxShadow: [BoxShadow(color: _color.withOpacity(0.45), blurRadius: 22, offset: const Offset(0, 8))],
                    ),
                    child: Icon(_icono, color: Colors.white, size: 36),
                  ),
                ]),
              ).animate().scaleXY(begin: 0.3, end: 1, duration: 500.ms, curve: Curves.elasticOut).fadeIn(duration: 400.ms),

              const SizedBox(height: 28),

              Text(_titulo, style: GoogleFonts.dmSans(color: Colors.white, fontSize: 28, fontWeight: FontWeight.w800))
                  .animate()
                  .fadeIn(duration: 400.ms, delay: 300.ms)
                  .slideY(begin: 0.2, end: 0, duration: 400.ms, delay: 300.ms),

              const SizedBox(height: 8),

              Text(_subtitulo, textAlign: TextAlign.center, style: GoogleFonts.dmSans(color: Colors.white54, fontSize: 14))
                  .animate()
                  .fadeIn(duration: 400.ms, delay: 400.ms),

              const SizedBox(height: 32),

              // ── Card razones ──
              Container(
                width: double.infinity,
                decoration: BoxDecoration(
                  color: Colors.white.withOpacity(0.05),
                  borderRadius: BorderRadius.circular(22),
                  border: Border.all(color: _color.withOpacity(0.25), width: 1.2),
                ),
                child: Column(children: [
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 14),
                    decoration: BoxDecoration(
                      color: _color.withOpacity(0.08),
                      borderRadius: const BorderRadius.vertical(top: Radius.circular(22)),
                      border: Border(bottom: BorderSide(color: _color.withOpacity(0.12))),
                    ),
                    child: Row(children: [
                      Icon(Icons.info_outline_rounded, color: _color, size: 16),
                      const SizedBox(width: 8),
                      Text(widget.esPendiente ? '¿Qué significa esto?' : 'Posibles motivos',
                          style: GoogleFonts.dmSans(color: Colors.white70, fontSize: 13, fontWeight: FontWeight.w600)),
                    ]),
                  ),
                  Padding(
                    padding: const EdgeInsets.all(18),
                    child: Column(
                        children: widget.esPendiente
                            ? [
                                _razon(Icons.schedule_rounded, 'El banco está verificando tu pago', _color),
                                _razon(Icons.notifications_rounded, 'Recibirás notificación cuando se apruebe', _color),
                                _razon(Icons.support_agent_rounded, 'Si tienes dudas, contacta soporte', _color),
                              ]
                            : [
                                _razon(Icons.credit_card_off_rounded, 'Fondos insuficientes en la tarjeta', _color),
                                _razon(Icons.lock_rounded, 'Tarjeta bloqueada o datos incorrectos', _color),
                                _razon(Icons.wifi_off_rounded, 'Problema de conexión durante el pago', _color),
                              ]),
                  ),
                ]),
              ).animate().fadeIn(duration: 400.ms, delay: 500.ms).slideY(begin: 0.06, end: 0, duration: 400.ms, delay: 500.ms),

              const SizedBox(height: 24),

              // ── Plan recordatorio ──
              Container(
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(
                  color: Colors.white.withOpacity(0.04),
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(color: Colors.white.withOpacity(0.08)),
                ),
                child: Row(children: [
                  Container(
                    width: 40,
                    height: 40,
                    decoration: BoxDecoration(
                      color: widget.plan.color.withOpacity(0.15),
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Icon(widget.plan.icon, color: widget.plan.color, size: 18),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text('Plan seleccionado', style: GoogleFonts.dmSans(color: Colors.white38, fontSize: 11)),
                      Text('${widget.plan.duracion} · \$${widget.plan.precio} USD',
                          style: GoogleFonts.dmSans(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w700)),
                    ]),
                  ),
                  Text('Guardado', style: GoogleFonts.dmSans(color: Colors.white30, fontSize: 11)),
                ]),
              ).animate().fadeIn(duration: 400.ms, delay: 600.ms),

              const SizedBox(height: 28),

              // ── Botón reintentar ──
              SizedBox(
                width: double.infinity,
                height: 56,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    gradient:
                        LinearGradient(colors: [_color, _color.withOpacity(0.7)], begin: Alignment.topLeft, end: Alignment.bottomRight),
                    borderRadius: BorderRadius.circular(16),
                    boxShadow: [BoxShadow(color: _color.withOpacity(0.35), blurRadius: 18, offset: const Offset(0, 6))],
                  ),
                  child: Material(
                    color: Colors.transparent,
                    child: InkWell(
                      borderRadius: BorderRadius.circular(16),
                      onTap: _verificando
                          ? null
                          : () => widget.esPendiente
                              ? _verificarPago()
                              : Navigator.of(context).pushAndRemoveUntil(
                                  MaterialPageRoute(builder: (_) => const RenovarMembresiaWidget()),
                                  (route) => route.isFirst,
                                ),
                      child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                        if (_verificando)
                          const SizedBox(
                            width: 20,
                            height: 20,
                            child: CircularProgressIndicator(strokeWidth: 2, valueColor: AlwaysStoppedAnimation(Colors.white)),
                          )
                        else
                          Icon(widget.esPendiente ? Icons.refresh_rounded : Icons.replay_rounded,
                              color: Colors.white, size: 20),
                        const SizedBox(width: 10),
                        Text(
                            _verificando
                                ? 'Verificando…'
                                : (widget.esPendiente ? 'Verificar estado' : 'Intentar de nuevo'),
                            style: GoogleFonts.dmSans(color: Colors.white, fontSize: 15, fontWeight: FontWeight.w700)),
                      ]),
                    ),
                  ),
                ),
              ).animate().fadeIn(duration: 400.ms, delay: 700.ms),

              // Estado del auto-chequeo (sólo en "pago pendiente").
              if (widget.esPendiente) ...[
                const SizedBox(height: 12),
                Text(
                  _autoActivo
                      ? 'Revisando el pago automáticamente… ($_intentos/$_maxIntentos)'
                      : 'Dejamos de revisar automáticamente. Tocá "Verificar estado" '
                          'o escribinos por soporte.',
                  textAlign: TextAlign.center,
                  style: GoogleFonts.dmSans(color: Colors.white38, fontSize: 11.5),
                ).animate().fadeIn(duration: 300.ms),
              ],

              const SizedBox(height: 18),

              // ── ¿Pagaste y no se acreditó? Escribinos por WhatsApp ──
              //    El cliente que pagó y no se le activó la membresía tiene
              //    acá el camino directo a soporte, con el mensaje ya escrito.
              SizedBox(
                width: double.infinity,
                height: 54,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: SoporteService.whatsapp.withOpacity(0.12),
                    borderRadius: BorderRadius.circular(16),
                    border: Border.all(color: SoporteService.whatsapp.withOpacity(0.45), width: 1.4),
                  ),
                  child: Material(
                    color: Colors.transparent,
                    child: InkWell(
                      borderRadius: BorderRadius.circular(16),
                      onTap: _abrirSoporteWhatsApp,
                      splashColor: Colors.white.withOpacity(0.1),
                      child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                        const Icon(Icons.chat_rounded, color: SoporteService.whatsapp, size: 19),
                        const SizedBox(width: 9),
                        Flexible(
                          child: Text(
                            '¿Pago sin acreditar? Escribir a soporte',
                            textAlign: TextAlign.center,
                            style: GoogleFonts.dmSans(color: Colors.white, fontSize: 13.5, fontWeight: FontWeight.w700),
                          ),
                        ),
                      ]),
                    ),
                  ),
                ),
              ).animate().fadeIn(duration: 400.ms, delay: 750.ms),

              const SizedBox(height: 6),
              Text(
                'WhatsApp de soporte: ${SoporteService.numeroVisible}',
                textAlign: TextAlign.center,
                style: GoogleFonts.dmSans(color: Colors.white30, fontSize: 11),
              ).animate().fadeIn(duration: 300.ms),

              const SizedBox(height: 12),

              TextButton(
                onPressed: () => Navigator.of(context).popUntil((r) => r.isFirst),
                child:
                    Text('Volver al inicio', style: GoogleFonts.dmSans(color: Colors.white38, fontSize: 13, fontWeight: FontWeight.w600)),
              ).animate().fadeIn(duration: 400.ms, delay: 800.ms),
            ]),
          ),
        ),
      ]),
    );
  }

  // ── Soporte por WhatsApp: "pagué y no se me activó" ──
  //    Manda el mensaje ya redactado, con el correo de la cuenta y el plan
  //    que intentó pagar, para que soporte lo ubique sin preguntar nada.
  Future<void> _abrirSoporteWhatsApp() async {
    await SoporteService.abrirWhatsApp(
      context,
      SoporteService.mensajeProblemaPago(
        correo: FirebaseAuth.instance.currentUser?.email,
        plan: widget.plan.duracion,
      ),
    );
  }

  Widget _razon(IconData icon, String texto, Color color) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Row(children: [
        Container(
          width: 30,
          height: 30,
          decoration: BoxDecoration(
            color: color.withOpacity(0.1),
            borderRadius: BorderRadius.circular(8),
          ),
          child: Icon(icon, color: color, size: 14),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Text(texto, style: GoogleFonts.dmSans(color: Colors.white60, fontSize: 12.5)),
        ),
      ]),
    );
  }
}

class _FallidoPainter extends CustomPainter {
  final Animation<double> animation;
  final bool esPendiente;

  _FallidoPainter({required this.animation, required this.esPendiente}) : super(repaint: animation);

  @override
  void paint(Canvas canvas, Size size) {
    final color = esPendiente ? const Color(0xFFF59E0B) : const Color(0xFFE53935);
    final bgPaint = Paint()
      ..shader = LinearGradient(
        colors: [
          const Color(0xFF0F172A),
          esPendiente ? const Color(0xFF1C1400) : const Color(0xFF1A0000),
        ],
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
      ).createShader(Rect.fromLTWH(0, 0, size.width, size.height));
    canvas.drawRect(Rect.fromLTWH(0, 0, size.width, size.height), bgPaint);

    final t = animation.value;
    final paint = Paint()..style = PaintingStyle.fill;

    paint.color = color.withOpacity(0.04);
    canvas.drawCircle(Offset(-30, size.height * 0.15 + math.sin(t * 2 * math.pi) * 15), 160, paint);
    paint.color = color.withOpacity(0.03);
    canvas.drawCircle(Offset(size.width + 30, size.height * 0.7 + math.cos(t * 2 * math.pi) * 10), 120, paint);
  }

  @override
  bool shouldRepaint(_FallidoPainter old) => true;
}
