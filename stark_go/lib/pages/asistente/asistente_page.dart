import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:google_fonts/google_fonts.dart';

import 'package:stark_go/services/asistente_service.dart';
import 'package:stark_go/services/soporte_service.dart';

// ══════════════════════════════════════════════════════════════
//  AsistentePage — chat de ayuda DENTRO de la app (rediseño).
//
//  El asistente conoce todas las pantallas de StarkGo (el "cerebro"
//  está en el VPS: functions/asistente.js) y recibe los datos reales
//  de la cuenta (plan, IP fija del túnel, si ya tiene API Key).
//
//  Se abre desde el menú (☰) → "Asistente IA" del Home.
// ══════════════════════════════════════════════════════════════

class _C {
  static const Color bg = Color(0xFF0B0F1A);
  static const Color surface = Color(0xFF121A2B);
  static const Color surface2 = Color(0xFF1A2438);
  static const Color border = Color(0xFF26324A);
  static const Color primary = Color(0xFF1A73E8);
  static const Color accent = Color(0xFF00C6AE);
  static const Color success = Color(0xFF22C55E);
  static const Color danger = Color(0xFFEF4444);
  static const Color textPri = Color(0xFFE6EDF7);
  static const Color textSec = Color(0xFF8A97AD);

  static const LinearGradient brand = LinearGradient(
    colors: [primary, accent],
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
  );
}

/// Un mensaje del chat (del usuario o del asistente).
class _Mensaje {
  _Mensaje({required this.texto, required this.esUsuario, this.error = false}) : hora = DateTime.now();

  final String texto;
  final bool esUsuario;
  final bool error;
  final DateTime hora;
}

String _formatoHora(DateTime d) => '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';

class AsistentePage extends StatefulWidget {
  const AsistentePage({super.key});

  @override
  State<AsistentePage> createState() => _AsistentePageState();
}

class _AsistentePageState extends State<AsistentePage> {
  final List<_Mensaje> _mensajes = [];
  final TextEditingController _input = TextEditingController();
  final ScrollController _scroll = ScrollController();
  final FocusNode _foco = FocusNode();

  bool _enviando = false;

  /// Datos reales de la cuenta (se leen una sola vez al abrir).
  Map<String, dynamic> _contexto = const {};

  @override
  void initState() {
    super.initState();
    _mensajes.add(_Mensaje(
      texto: '¡Hola! 👋 Soy Zeus, tu asistente de StarkGo.\n'
          'Te guío dentro de la app: clientes, cobros, MikroTik, VPN, '
          'vouchers, facturación y planes.\n\n'
          'Escríbeme tu duda o toca una de las sugerencias.',
      esUsuario: false,
    ));
    _cargarContexto();
  }

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    _foco.dispose();
    super.dispose();
  }

  Future<void> _cargarContexto() async {
    final ctx = await AsistenteService.contextoDeLaCuenta();
    if (mounted) setState(() => _contexto = ctx);
  }

  /// Historial que se le manda al servidor: la conversación anterior a la
  /// última pregunta, sin los avisos de error.
  List<Map<String, String>> _historial() {
    final items = _mensajes
        .where((m) => !m.error)
        .map((m) => {
              'role': m.esUsuario ? 'user' : 'assistant',
              'content': m.texto,
            })
        .toList();
    // El último mensaje es la pregunta que se está enviando: no se repite.
    if (items.isNotEmpty) items.removeLast();
    return items;
  }

  Future<void> _enviar([String? textoFijo]) async {
    final texto = (textoFijo ?? _input.text).trim();
    if (texto.isEmpty || _enviando) return;
    _input.clear();
    setState(() {
      _mensajes.add(_Mensaje(texto: texto, esUsuario: true));
      _enviando = true;
    });
    _bajar();

    final historial = _historial();
    final resp = await AsistenteService.preguntar(
      mensaje: texto,
      historial: historial,
      contexto: _contexto,
    );
    if (!mounted) return;
    setState(() {
      _enviando = false;
      _mensajes.add(_Mensaje(
        texto: resp.ok ? resp.texto : (resp.error ?? 'No se pudo responder.'),
        esUsuario: false,
        error: !resp.ok,
      ));
    });
    _bajar();
  }

  void _bajar() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scroll.hasClients) return;
      _scroll.animateTo(
        _scroll.position.maxScrollExtent,
        duration: const Duration(milliseconds: 250),
        curve: Curves.easeOut,
      );
    });
  }

  /// Borra la conversación (deja el saludo inicial).
  void _reiniciarChat() {
    setState(() {
      _mensajes
        ..clear()
        ..add(_Mensaje(
          texto: 'Conversación nueva. Soy Zeus, ¿en qué te ayudo con StarkGo?',
          esUsuario: false,
        ));
    });
  }

  void _copiar(BuildContext context, String texto) {
    Clipboard.setData(ClipboardData(text: texto));
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text('Respuesta copiada', style: GoogleFonts.dmSans()),
          duration: const Duration(seconds: 1),
          behavior: SnackBarBehavior.floating,
          backgroundColor: _C.surface2,
        ),
      );
  }

  // ──────────────────────────────────────────
  //  UI
  // ──────────────────────────────────────────
  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: _C.bg,
      body: SafeArea(
        child: Column(
          children: [
            _buildHeader(context),
            Expanded(
              child: ListView.builder(
                controller: _scroll,
                padding: const EdgeInsets.fromLTRB(14, 16, 14, 12),
                itemCount: _mensajes.length + (_enviando ? 1 : 0),
                itemBuilder: (context, index) {
                  if (index >= _mensajes.length) return _burbujaPensando();
                  return _burbuja(context, _mensajes[index]);
                },
              ),
            ),
            if (_mensajes.length <= 1) _sugerencias(),
            _buildInput(context),
            _notaAlPie(context),
          ],
        ),
      ),
    );
  }

  // ── Header ───────────────────────────────────────────────────
  Widget _buildHeader(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(4, 8, 8, 10),
      decoration: const BoxDecoration(
        color: _C.surface,
        border: Border(bottom: BorderSide(color: _C.border)),
      ),
      child: Row(
        children: [
          IconButton(
            onPressed: () => Navigator.of(context).maybePop(),
            icon: const Icon(Icons.arrow_back_rounded, color: _C.textPri),
            tooltip: 'Volver',
          ),
          Container(
            width: 38,
            height: 38,
            decoration: BoxDecoration(
              gradient: _C.brand,
              borderRadius: BorderRadius.circular(11),
              boxShadow: [
                BoxShadow(
                  color: _C.accent.withOpacity(0.35),
                  blurRadius: 14,
                  offset: const Offset(0, 4),
                ),
              ],
            ),
            child: const Icon(Icons.auto_awesome_rounded, color: Colors.white, size: 20),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'ZEUS',
                  style: GoogleFonts.spaceGrotesk(
                    color: _C.textPri,
                    fontSize: 15,
                    fontWeight: FontWeight.w800,
                    letterSpacing: 1.1,
                  ),
                ),
                const SizedBox(height: 2),
                Row(
                  children: [
                    Container(
                      width: 6,
                      height: 6,
                      decoration: BoxDecoration(
                        color: _C.success,
                        shape: BoxShape.circle,
                        boxShadow: [
                          BoxShadow(
                            color: _C.success.withOpacity(0.6),
                            blurRadius: 6,
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      'En línea · Asistente de StarkGo',
                      style: GoogleFonts.dmSans(
                        color: _C.textSec,
                        fontSize: 11,
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
          IconButton(
            onPressed: _enviando ? null : _reiniciarChat,
            icon: Icon(
              Icons.refresh_rounded,
              color: _enviando ? _C.textSec : _C.textPri,
              size: 22,
            ),
            tooltip: 'Empezar de nuevo',
          ),
        ],
      ),
    );
  }

  // ── Un mensaje del chat ──────────────────────────────────────
  Widget _burbuja(BuildContext context, _Mensaje m) {
    final esUser = m.esUsuario;

    final contenido = Container(
      constraints: const BoxConstraints(maxWidth: 520),
      padding: const EdgeInsets.fromLTRB(14, 11, 14, 11),
      decoration: BoxDecoration(
        gradient: esUser ? _C.brand : null,
        color: esUser ? null : (m.error ? _C.danger.withOpacity(0.10) : _C.surface2),
        borderRadius: BorderRadius.only(
          topLeft: const Radius.circular(18),
          topRight: const Radius.circular(18),
          bottomLeft: Radius.circular(esUser ? 18 : 4),
          bottomRight: Radius.circular(esUser ? 4 : 18),
        ),
        border: esUser
            ? null
            : Border.all(
                color: m.error ? _C.danger.withOpacity(0.4) : _C.border,
              ),
      ),
      child: SelectableText(
        m.texto,
        style: GoogleFonts.dmSans(
          color: m.error ? _C.danger : _C.textPri,
          fontSize: 14,
          height: 1.45,
          fontWeight: esUser ? FontWeight.w600 : FontWeight.w400,
        ),
      ),
    );

    final columna = Column(
      crossAxisAlignment: esUser ? CrossAxisAlignment.end : CrossAxisAlignment.start,
      children: [
        contenido,
        const SizedBox(height: 4),
        Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              _formatoHora(m.hora),
              style: GoogleFonts.dmSans(color: _C.textSec, fontSize: 10),
            ),
            if (!esUser && !m.error) ...[
              const SizedBox(width: 6),
              InkWell(
                borderRadius: BorderRadius.circular(6),
                onTap: () => _copiar(context, m.texto),
                child: Padding(
                  padding: const EdgeInsets.all(3),
                  child: Icon(Icons.copy_rounded, size: 13, color: _C.textSec),
                ),
              ),
            ],
          ],
        ),
      ],
    );

    final animada = TweenAnimationBuilder<double>(
      tween: Tween(begin: 0, end: 1),
      duration: const Duration(milliseconds: 260),
      curve: Curves.easeOutCubic,
      builder: (context, v, child) => Opacity(
        opacity: v,
        child: Transform.translate(offset: Offset(0, 8 * (1 - v)), child: child),
      ),
      child: esUser
          ? columna
          : Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                _avatarAsistente(error: m.error),
                const SizedBox(width: 8),
                Flexible(child: columna),
              ],
            ),
    );

    return Padding(
      padding: EdgeInsets.only(
        bottom: 14,
        left: esUser ? 44 : 0,
        right: esUser ? 0 : 36,
      ),
      child: Align(
        alignment: esUser ? Alignment.centerRight : Alignment.centerLeft,
        child: animada,
      ),
    );
  }

  Widget _avatarAsistente({bool error = false}) {
    return Container(
      width: 28,
      height: 28,
      margin: const EdgeInsets.only(top: 2),
      decoration: BoxDecoration(
        gradient: error ? LinearGradient(colors: [_C.danger, _C.danger.withOpacity(0.7)]) : _C.brand,
        borderRadius: BorderRadius.circular(9),
      ),
      child: Icon(
        error ? Icons.priority_high_rounded : Icons.auto_awesome_rounded,
        color: Colors.white,
        size: 15,
      ),
    );
  }

  // ── "Escribiendo…" con puntos animados ───────────────────────
  Widget _burbujaPensando() {
    return Padding(
      padding: const EdgeInsets.only(bottom: 14, right: 36),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _avatarAsistente(),
          const SizedBox(width: 8),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13),
            decoration: BoxDecoration(
              color: _C.surface2,
              borderRadius: const BorderRadius.only(
                topLeft: Radius.circular(18),
                topRight: Radius.circular(18),
                bottomLeft: Radius.circular(4),
                bottomRight: Radius.circular(18),
              ),
              border: Border.all(color: _C.border),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                const _Puntos(),
                const SizedBox(width: 10),
                Text(
                  'Pensando…',
                  style: GoogleFonts.dmSans(color: _C.textSec, fontSize: 12.5),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  // ── Sugerencias (solo al inicio) ─────────────────────────────
  Widget _sugerencias() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 0, 14, 10),
      child: Wrap(
        spacing: 8,
        runSpacing: 8,
        children: AsistenteService.sugerencias.map((texto) {
          return InkWell(
            borderRadius: BorderRadius.circular(10),
            onTap: _enviando ? null : () => _enviar(texto),
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: BoxDecoration(
                color: _C.surface,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: _C.primary.withOpacity(0.4)),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(Icons.bolt_rounded, size: 14, color: _C.accent),
                  const SizedBox(width: 6),
                  Text(
                    texto,
                    style: GoogleFonts.dmSans(
                      color: _C.textPri,
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ],
              ),
            ),
          );
        }).toList(),
      ),
    );
  }

  // ── Caja de texto + botón enviar ─────────────────────────────
  Widget _buildInput(BuildContext context) {
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 4, 12, 4),
      padding: const EdgeInsets.fromLTRB(16, 4, 5, 4),
      decoration: BoxDecoration(
        color: _C.surface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: _C.border),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.end,
        children: [
          Expanded(
            child: TextField(
              controller: _input,
              focusNode: _foco,
              minLines: 1,
              maxLines: 5,
              textInputAction: TextInputAction.send,
              onSubmitted: (_) => _enviar(),
              cursorColor: _C.accent,
              style: GoogleFonts.dmSans(fontSize: 14, color: _C.textPri),
              decoration: InputDecoration(
                hintText: 'Pregunta sobre StarkGo…',
                hintStyle: GoogleFonts.dmSans(fontSize: 14, color: _C.textSec),
                border: InputBorder.none,
                isDense: true,
                contentPadding: const EdgeInsets.symmetric(vertical: 12),
              ),
            ),
          ),
          const SizedBox(width: 6),
          Padding(
            padding: const EdgeInsets.only(bottom: 2),
            child: GestureDetector(
              onTap: _enviando ? null : () => _enviar(),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 200),
                width: 42,
                height: 42,
                decoration: BoxDecoration(
                  gradient: _enviando ? LinearGradient(colors: [_C.surface2, _C.surface2]) : _C.brand,
                  borderRadius: BorderRadius.circular(13),
                  boxShadow: _enviando
                      ? null
                      : [
                          BoxShadow(
                            color: _C.accent.withOpacity(0.3),
                            blurRadius: 12,
                            offset: const Offset(0, 4),
                          ),
                        ],
                ),
                child: _enviando
                    ? const Padding(
                        padding: EdgeInsets.all(12),
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: _C.accent,
                        ),
                      )
                    : const Icon(Icons.arrow_upward_rounded, color: Colors.white, size: 22),
              ),
            ),
          ),
        ],
      ),
    );
  }

  // ── Aviso legal + soporte humano ─────────────────────────────
  Widget _notaAlPie(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 4, 14, 6),
      child: Row(
        children: [
          Expanded(
            child: Text(
              'Respuestas generadas por IA · revisa antes de aplicar cambios.',
              style: GoogleFonts.dmSans(color: _C.textSec, fontSize: 10),
            ),
          ),
          InkWell(
            borderRadius: BorderRadius.circular(6),
            onTap: () => SoporteService.abrirWhatsApp(
              context,
              'Hola ${SoporteService.nombre} 👋, tengo una duda sobre StarkGo: ',
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(Icons.support_agent_rounded, size: 14, color: _C.accent),
                  const SizedBox(width: 4),
                  Text(
                    'Soporte humano',
                    style: GoogleFonts.dmSans(
                      color: _C.accent,
                      fontSize: 11,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// ── Puntos animados de "escribiendo" ───────────────────────────
class _Puntos extends StatefulWidget {
  const _Puntos();

  @override
  State<_Puntos> createState() => _PuntosState();
}

class _PuntosState extends State<_Puntos> with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1100),
  )..repeat();

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _c,
      builder: (_, __) {
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: List.generate(3, (i) {
            final t = (_c.value - i * 0.15) % 1.0;
            final opacidad = 0.25 + 0.75 * (1 - (2 * t - 1).abs());
            return Container(
              margin: const EdgeInsets.symmetric(horizontal: 2.5),
              width: 6,
              height: 6,
              decoration: BoxDecoration(
                color: _C.accent.withOpacity(opacidad),
                shape: BoxShape.circle,
              ),
            );
          }),
        );
      },
    );
  }
}
