import 'dart:async';

import 'package:flutter/material.dart';
import 'package:google_fonts/google_fonts.dart';

import '/flutter_flow/flutter_flow_util.dart';
import '/services/mensaje_masivo_service.dart';
import 'mensaje_masivo_model.dart';

export 'mensaje_masivo_model.dart';

// ══════════════════════════════════════════════════════════════════════════════
//  MENSAJE MASIVO · WhatsApp (Evolution API)
// ══════════════════════════════════════════════════════════════════════════════
// El operador escribe un texto y se lo envía a TODOS sus clientes ACTIVOS,
// uno cada 3 segundos (el tiempo real por cliente = respuesta de Evolution +
// los 3 s de pausa). Reglas de a quién le llega un WhatsApp:
//   · MASIVO manual (esta pantalla)      → sólo 'activo'.
//   · RECORDATORIOS automáticos (el VPS) → 'activo' y 'mora' (el recordatorio
//     es justamente lo que lo pasa a rojo/'mora' para que pague).
//   · 'inactivo'                         → NUNCA: ni masivo ni recordatorios
//     (está totalmente suspendido: sin servicio, sin portal y sin avisos).
//
// El envío corre en `MensajeMasivoService` (singleton) para que no se
// interrumpa si se sale de la pantalla; acá sólo se dibuja el progreso.
// ══════════════════════════════════════════════════════════════════════════════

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
  static const Color border = Color(0xFFE2E8F0);
  static const Color whatsapp = Color(0xFF25D366);
}

class MensajeMasivoWidget extends StatefulWidget {
  const MensajeMasivoWidget({super.key});

  static String routeName = 'MensajeMasivo';
  static String routePath = 'mensajeMasivo';

  @override
  State<MensajeMasivoWidget> createState() => _MensajeMasivoWidgetState();
}

class _MensajeMasivoWidgetState extends State<MensajeMasivoWidget> {
  late MensajeMasivoModel _model;
  final _svc = MensajeMasivoService.instance;

  // Datos de la instancia Evolution del operador.
  ConfigEvolution? _config;
  bool _cargandoConfig = true;

  // Resumen de destinatarios (sólo clientes activos).
  bool _cargandoDestinos = true;
  int _activos = 0;
  int _conNumero = 0;
  int _sinNumero = 0;
  String? _errorDestinos;

  @override
  void initState() {
    super.initState();
    _model = createModel(context, () => MensajeMasivoModel());
    // Habilita/deshabilita el botón según lo que se escriba.
    _model.mensajeController?.addListener(_alCambiarTexto);
    _cargarTodo();
  }

  @override
  void dispose() {
    _model.mensajeController?.removeListener(_alCambiarTexto);
    _model.dispose();
    super.dispose();
  }

  void _alCambiarTexto() {
    if (mounted) setState(() {});
  }

  /// Lee la instancia Evolution y cuántos clientes activos hay con número.
  Future<void> _cargarTodo() async {
    if (mounted) {
      setState(() {
        _cargandoConfig = true;
        _cargandoDestinos = true;
        _errorDestinos = null;
      });
    }

    ConfigEvolution? cfg;
    try {
      cfg = await _svc.configEvolution();
    } catch (_) {
      cfg = null;
    }

    var activos = 0;
    var conNumero = 0;
    var sinNumero = 0;
    String? error;

    try {
      final lista = await _svc.destinatarios();
      activos = lista.length;
      conNumero = lista.where((d) => d.valido).length;
      sinNumero = activos - conNumero;
    } catch (e) {
      error = 'No se pudieron leer los clientes: $e';
    }

    if (!mounted) return;
    setState(() {
      _config = cfg;
      _cargandoConfig = false;
      _activos = activos;
      _conNumero = conNumero;
      _sinNumero = sinNumero;
      _errorDestinos = error;
      _cargandoDestinos = false;
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BUILD
  // ══════════════════════════════════════════════════════════════════════════
  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: _C.surfaceDim,
      body: SafeArea(
        child: ValueListenableBuilder<EstadoMasivo>(
          valueListenable: _svc.estado,
          builder: (context, est, _) {
            return Column(
              children: [
                _construirEncabezado(est),
                Expanded(
                  child: RefreshIndicator(
                    color: _C.whatsapp,
                    onRefresh: _cargarTodo,
                    child: SingleChildScrollView(
                      physics: const AlwaysScrollableScrollPhysics(),
                      padding: const EdgeInsets.fromLTRB(16, 14, 16, 28),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          _construirConexionCard(),
                          const SizedBox(height: 14),
                          _construirDestinosCard(),
                          const SizedBox(height: 14),
                          _construirMensajeCard(est),
                          const SizedBox(height: 14),
                          _construirProgresoCard(est),
                        ],
                      ),
                    ),
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }

  // ── ENCABEZADO ───────────────────────────────────────────────────────────
  Widget _construirEncabezado(EstadoMasivo est) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(8, 10, 16, 12),
      color: _C.surface,
      child: Row(
        children: [
          IconButton(
            tooltip: 'Volver',
            icon: const Icon(Icons.arrow_back_rounded, color: _C.textPri),
            onPressed: () {
              if (est.enCurso) {
                _snack('El envío sigue en curso de fondo. Puedes salir sin problema.',
                    _C.warning, Icons.info_outline_rounded);
              }
              Navigator.of(context).maybePop();
            },
          ),
          const SizedBox(width: 2),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    const Icon(Icons.campaign_rounded, color: _C.whatsapp, size: 22),
                    const SizedBox(width: 8),
                    Text(
                      'Mensaje masivo',
                      style: GoogleFonts.poppins(
                        fontSize: 18,
                        fontWeight: FontWeight.w700,
                        color: _C.textPri,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  'Difunde un mensaje a todos tus clientes activos',
                  style: GoogleFonts.poppins(fontSize: 11.5, color: _C.textSec),
                ),
              ],
            ),
          ),
          if (est.enCurso)
            TextButton.icon(
              onPressed: () {
                _svc.cancelar();
                _snack('Deteniendo el envío…', _C.warning, Icons.stop_circle_outlined);
              },
              icon: const Icon(Icons.stop_circle_outlined, size: 18, color: _C.danger),
              label: Text(
                'Detener',
                style: GoogleFonts.poppins(
                  fontSize: 12,
                  fontWeight: FontWeight.w600,
                  color: _C.danger,
                ),
              ),
            ),
        ],
      ),
    );
  }

  // ── CARD 1 · ESTADO DEL WHATSAPP (Evolution) ─────────────────────────────
  Widget _construirConexionCard() {
    final cfg = _config;
    final conectado = cfg != null && cfg.pareceConectada;

    final Color colorEstado;
    final IconData iconoEstado;
    final String textoEstado;
    final String detalle;

    if (_cargandoConfig) {
      colorEstado = _C.textSec;
      iconoEstado = Icons.sync_rounded;
      textoEstado = 'Verificando…';
      detalle = 'Consultando tu instancia de WhatsApp.';
    } else if (cfg == null) {
      colorEstado = _C.danger;
      iconoEstado = Icons.link_off_rounded;
      textoEstado = 'Sin configurar';
      detalle = 'No tienes una instancia de Evolution API. Configúrala en '
          '"WhatsApp · Evolution" antes de enviar.';
    } else if (conectado) {
      colorEstado = _C.success;
      iconoEstado = Icons.check_circle_rounded;
      textoEstado = 'Conectado';
      detalle = 'Instancia: ${cfg.instanceName}';
    } else {
      colorEstado = _C.warning;
      iconoEstado = Icons.warning_amber_rounded;
      textoEstado = 'Desconectado';
      detalle = 'La instancia "${cfg.instanceName}" no está abierta '
          '(estado: ${cfg.status.isEmpty ? 'sin conexión' : cfg.status}). '
          'Reconéctala en "WhatsApp · Evolution".';
    }

    return _tarjeta(
      titulo: 'Tu WhatsApp',
      icono: Icons.smartphone_rounded,
      colorIcono: _C.whatsapp,
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(iconoEstado, size: 18, color: colorEstado),
              const SizedBox(width: 8),
              Text(
                textoEstado,
                style: GoogleFonts.poppins(
                  fontSize: 14,
                  fontWeight: FontWeight.w700,
                  color: colorEstado,
                ),
              ),
              const Spacer(),
              _botonRefrescar(),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            detalle,
            style: GoogleFonts.poppins(fontSize: 11.5, color: _C.textSec, height: 1.4),
          ),
        ],
      ),
    );
  }

  // ── CARD 2 · DESTINATARIOS (sólo clientes ACTIVOS) ───────────────────────
  Widget _construirDestinosCard() {
    final sinNada = !_cargandoDestinos && _errorDestinos == null && _conNumero == 0;

    return _tarjeta(
      titulo: 'Destinatarios',
      icono: Icons.groups_rounded,
      colorIcono: _C.accent,
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (_cargandoDestinos)
            Row(
              children: [
                const SizedBox(
                  width: 15,
                  height: 15,
                  child: CircularProgressIndicator(strokeWidth: 2, color: _C.accent),
                ),
                const SizedBox(width: 10),
                Text(
                  'Contando clientes activos…',
                  style: GoogleFonts.poppins(fontSize: 12, color: _C.textSec),
                ),
              ],
            )
          else if (_errorDestinos != null)
            Row(
              children: [
                const Icon(Icons.error_outline_rounded, size: 18, color: _C.danger),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    _errorDestinos!,
                    style: GoogleFonts.poppins(fontSize: 11.5, color: _C.danger),
                  ),
                ),
              ],
            )
          else ...[
            Row(
              children: [
                Expanded(
                  child: _metrica('$_conNumero', 'con WhatsApp', _C.whatsapp),
                ),
                const SizedBox(width: 10),
                Expanded(child: _metrica('$_sinNumero', 'sin número', _C.warning)),
                const SizedBox(width: 10),
                Expanded(child: _metrica('$_activos', 'total activos', _C.primary)),
              ],
            ),
            if (_sinNumero > 0) ...[
              const SizedBox(height: 10),
              Text(
                'Los $_sinNumero clientes sin número válido se omiten automáticamente.',
                style: GoogleFonts.poppins(fontSize: 11, color: _C.textSec, height: 1.4),
              ),
            ],
            if (sinNada) ...[
              const SizedBox(height: 10),
              Text(
                'No tienes clientes en estado ACTIVO. Los clientes en mora o '
                'inactivos no reciben mensajes masivos.',
                style: GoogleFonts.poppins(fontSize: 11.5, color: _C.warning, height: 1.4),
              ),
            ],
            const SizedBox(height: 10),
            Row(
              children: [
                const Icon(Icons.schedule_rounded, size: 14, color: _C.textSec),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    'Se envía uno cada 3 segundos'
                    '${_conNumero > 0 ? ' · ~${_duracionEstimada(_conNumero)}' : ''}',
                    style: GoogleFonts.poppins(fontSize: 11, color: _C.textSec),
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  /// Estimación legible de cuánto tarda el envío completo.
  String _duracionEstimada(int cantidad) {
    final seg = (cantidad - 1) * 3;
    if (seg < 60) return '${seg}s';
    final min = seg ~/ 60;
    final resto = seg % 60;
    if (min < 60) return resto == 0 ? '${min}min' : '${min}min ${resto}s';
    final h = min ~/ 60;
    final m = min % 60;
    return m == 0 ? '${h}h' : '${h}h ${m}min';
  }

  // ── CARD 3 · MENSAJE A ENVIAR ────────────────────────────────────────────
  Widget _construirMensajeCard(EstadoMasivo est) {
    final enCurso = est.enCurso;
    final puedeEnviar = !enCurso &&
        !_cargandoDestinos &&
        _conNumero > 0 &&
        _config != null &&
        (_model.mensajeController?.text.trim().isNotEmpty ?? false);

    return _tarjeta(
      titulo: 'Mensaje',
      icono: Icons.edit_note_rounded,
      colorIcono: _C.primary,
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          TextField(
            controller: _model.mensajeController,
            focusNode: _model.mensajeFocusNode,
            enabled: !enCurso,
            maxLines: 6,
            minLines: 4,
            maxLength: 900,
            textInputAction: TextInputAction.newline,
            keyboardType: TextInputType.multiline,
            style: GoogleFonts.poppins(fontSize: 13, color: _C.textPri, height: 1.4),
            decoration: InputDecoration(
              hintText: 'Escribe aquí el mensaje que recibirán tus clientes…',
              hintStyle: GoogleFonts.poppins(fontSize: 12.5, color: _C.textSec),
              filled: true,
              fillColor: _C.surfaceDim,
              counterStyle: GoogleFonts.poppins(fontSize: 10, color: _C.textSec),
              contentPadding: const EdgeInsets.all(14),
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: const BorderSide(color: _C.border),
              ),
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: const BorderSide(color: _C.border),
              ),
              focusedBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: const BorderSide(color: _C.primary, width: 1.6),
              ),
              disabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: const BorderSide(color: _C.border),
              ),
            ),
          ),
          const SizedBox(height: 4),
          Row(
            children: [
              const Icon(Icons.info_outline_rounded, size: 14, color: _C.textSec),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  'El mismo texto se envía a todos. Revisa la ortografía: '
                  'los mensajes enviados no se pueden borrar.',
                  style: GoogleFonts.poppins(fontSize: 10.5, color: _C.textSec, height: 1.35),
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          SizedBox(
            width: double.infinity,
            height: 50,
            child: ElevatedButton(
              onPressed: (puedeEnviar || enCurso)
                  ? () {
                      if (enCurso) {
                        _svc.cancelar();
                        _snack('Deteniendo el envío…', _C.warning, Icons.stop_circle_outlined);
                      } else {
                        _confirmarYEnviar();
                      }
                    }
                  : null,
              style: ElevatedButton.styleFrom(
                backgroundColor: enCurso ? _C.danger : _C.whatsapp,
                disabledBackgroundColor: _C.border,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                elevation: enCurso ? 0 : 2,
              ),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  if (enCurso)
                    const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2.2, color: Colors.white),
                    )
                  else
                    const Icon(Icons.send_rounded, size: 19, color: Colors.white),
                  const SizedBox(width: 10),
                  Text(
                    enCurso
                        ? 'Detener envío'
                        : (_conNumero > 0
                            ? 'Enviar a $_conNumero cliente${_conNumero == 1 ? '' : 's'}'
                            : 'Enviar mensaje masivo'),
                    style: GoogleFonts.poppins(
                      fontSize: 14,
                      fontWeight: FontWeight.w700,
                      color: Colors.white,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (!enCurso && _conNumero > 0 && !puedeEnviar) ...[
            const SizedBox(height: 8),
            Text(
              _config == null
                  ? 'Configura tu WhatsApp para poder enviar.'
                  : 'Escribe el mensaje para habilitar el envío.',
              textAlign: TextAlign.center,
              style: GoogleFonts.poppins(fontSize: 11, color: _C.textSec),
            ),
          ],
        ],
      ),
    );
  }

  // ── CARD 4 · PROGRESO / RESULTADO ────────────────────────────────────────
  Widget _construirProgresoCard(EstadoMasivo est) {
    if (est.fase == FaseMasivo.inactivo) return const SizedBox.shrink();

    final Color color;
    final IconData icono;
    final String titulo;
    final String detalle;

    switch (est.fase) {
      case FaseMasivo.preparando:
        color = _C.primary;
        icono = Icons.sync_rounded;
        titulo = 'Preparando el envío…';
        detalle = 'Verificando tu WhatsApp y leyendo la lista de clientes activos.';
      case FaseMasivo.enviando:
        color = _C.whatsapp;
        icono = Icons.send_rounded;
        titulo = 'Enviando… ${est.enviados}/${est.total}';
        detalle = est.actual == null
            ? 'Enviando a tus clientes activos.'
            : 'Enviando a ${est.actual}…';
      case FaseMasivo.completado:
        color = _C.success;
        icono = Icons.check_circle_rounded;
        titulo = 'Envío completado';
        detalle = 'Se enviaron ${est.enviados} de ${est.total} mensajes.';
      case FaseMasivo.cancelado:
        color = _C.warning;
        icono = Icons.stop_circle_outlined;
        titulo = 'Envío detenido';
        detalle = 'Se alcanzaron a enviar ${est.enviados} de ${est.total} mensajes.';
      case FaseMasivo.error:
        color = _C.danger;
        icono = Icons.error_outline_rounded;
        titulo = 'No se pudo enviar';
        detalle = est.error ?? 'Ocurrió un error inesperado.';
      case FaseMasivo.inactivo:
        return const SizedBox.shrink();
    }

    return _tarjeta(
      titulo: 'Progreso',
      icono: icono,
      colorIcono: color,
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (est.fase == FaseMasivo.preparando)
            const LinearProgressIndicator(
              minHeight: 6,
              backgroundColor: _C.border,
              color: _C.primary,
            )
          else
            ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: LinearProgressIndicator(
                value: est.progreso,
                minHeight: 6,
                backgroundColor: _C.border,
                color: color,
              ),
            ),
          const SizedBox(height: 10),
          Text(
            titulo,
            style: GoogleFonts.poppins(
              fontSize: 14,
              fontWeight: FontWeight.w700,
              color: color,
            ),
          ),
          const SizedBox(height: 3),
          Text(
            detalle,
            style: GoogleFonts.poppins(fontSize: 11.5, color: _C.textSec, height: 1.35),
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: _metrica('${est.enviados}', 'enviados', _C.success),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: _metrica('${est.fallidos}', 'fallidos', _C.danger),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: _metrica('${est.omitidos}', 'omitidos', _C.warning),
              ),
            ],
          ),
          if (est.terminado) ...[
            const SizedBox(height: 14),
            SizedBox(
              width: double.infinity,
              height: 44,
              child: OutlinedButton.icon(
                onPressed: () {
                  _svc.reiniciar();
                  setState(() {});
                },
                icon: const Icon(Icons.refresh_rounded, size: 18, color: _C.primary),
                label: Text(
                  'Listo',
                  style: GoogleFonts.poppins(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: _C.primary,
                  ),
                ),
                style: OutlinedButton.styleFrom(
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
                  side: const BorderSide(color: _C.primary),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  HELPERS DE UI
  // ══════════════════════════════════════════════════════════════════════════
  /// Tarjeta blanca estándar con título e ícono (estilo del resto de la app).
  Widget _tarjeta({
    required String titulo,
    required IconData icono,
    required Color colorIcono,
    required Widget hijo,
  }) {
    return Container(
      decoration: BoxDecoration(
        color: _C.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: _C.border),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.04),
            blurRadius: 10,
            offset: const Offset(0, 3),
          ),
        ],
      ),
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.all(7),
                decoration: BoxDecoration(
                  color: colorIcono.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(9),
                ),
                child: Icon(icono, size: 17, color: colorIcono),
              ),
              const SizedBox(width: 10),
              Text(
                titulo,
                style: GoogleFonts.poppins(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w700,
                  color: _C.textPri,
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          hijo,
        ],
      ),
    );
  }

  /// Caja pequeña con un número grande y su etiqueta.
  Widget _metrica(String valor, String etiqueta, Color color) {
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 6),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: color.withValues(alpha: 0.22)),
      ),
      child: Column(
        children: [
          Text(
            valor,
            style: GoogleFonts.poppins(
              fontSize: 19,
              fontWeight: FontWeight.w700,
              color: color,
            ),
          ),
          const SizedBox(height: 1),
          Text(
            etiqueta,
            textAlign: TextAlign.center,
            style: GoogleFonts.poppins(fontSize: 9.5, color: _C.textSec),
          ),
        ],
      ),
    );
  }

  Widget _botonRefrescar() {
    if (_cargandoConfig || _cargandoDestinos) {
      return const SizedBox(
        width: 16,
        height: 16,
        child: CircularProgressIndicator(strokeWidth: 2, color: _C.primary),
      );
    }
    return InkWell(
      onTap: _cargarTodo,
      borderRadius: BorderRadius.circular(20),
      child: const Padding(
        padding: EdgeInsets.all(4),
        child: Icon(Icons.refresh_rounded, size: 18, color: _C.primary),
      ),
    );
  }

  /// Pide confirmación antes de disparar el envío (la acción es irreversible).
  Future<void> _confirmarYEnviar() async {
    final texto = _model.mensajeController?.text.trim() ?? '';
    if (texto.isEmpty) {
      _snack('Escribe el mensaje antes de enviar.', _C.warning, Icons.edit_rounded);
      return;
    }
    if (_config == null) {
      _snack('Primero configura tu WhatsApp (Evolution API).', _C.danger,
          Icons.link_off_rounded);
      return;
    }
    if (_conNumero == 0) {
      _snack('No hay clientes activos con WhatsApp.', _C.warning, Icons.people_outline);
      return;
    }

    final segundos = (_conNumero - 1) * 3;
    final estimado =
        segundos < 60 ? '${segundos}s' : '${segundos ~/ 60}min ${segundos % 60}s';

    final confirmar = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
        title: Row(
          children: [
            const Icon(Icons.campaign_rounded, color: _C.whatsapp),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                'Confirmar envío',
                style: GoogleFonts.poppins(
                  fontSize: 16,
                  fontWeight: FontWeight.w700,
                  color: _C.textPri,
                ),
              ),
            ),
          ],
        ),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'Se enviará a $_conNumero cliente${_conNumero == 1 ? '' : 's'} activo'
                '${_conNumero == 1 ? '' : 's'}, uno cada 3 segundos '
                '(≈ $estimado en total).',
                style:
                    GoogleFonts.poppins(fontSize: 12.5, color: _C.textPri, height: 1.4),
              ),
              const SizedBox(height: 10),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: _C.surfaceDim,
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: _C.border),
                ),
                child: Text(
                  texto,
                  maxLines: 6,
                  overflow: TextOverflow.ellipsis,
                  style: GoogleFonts.poppins(fontSize: 12, color: _C.textPri, height: 1.35),
                ),
              ),
              const SizedBox(height: 10),
              Text(
                'Los clientes inactivos y en mora NO recibirán este mensaje.',
                style: GoogleFonts.poppins(fontSize: 11, color: _C.textSec, height: 1.35),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: Text(
              'Cancelar',
              style: GoogleFonts.poppins(
                fontSize: 13,
                fontWeight: FontWeight.w600,
                color: _C.textSec,
              ),
            ),
          ),
          ElevatedButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            style: ElevatedButton.styleFrom(
              backgroundColor: _C.whatsapp,
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
            ),
            child: Text(
              'Sí, enviar',
              style: GoogleFonts.poppins(
                fontSize: 13,
                fontWeight: FontWeight.w700,
                color: Colors.white,
              ),
            ),
          ),
        ],
      ),
    );

    if (confirmar != true) return;

    FocusScope.of(context).unfocus();
    // Envío en segundo plano: la pantalla sólo refleja el progreso.
    unawaited(_svc.enviar(texto));
  }

  void _snack(String mensaje, Color color, IconData icono) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Row(
          children: [
            Icon(icono, color: Colors.white, size: 18),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                mensaje,
                style: GoogleFonts.poppins(fontSize: 12.5, color: Colors.white),
              ),
            ),
          ],
        ),
        backgroundColor: color,
        behavior: SnackBarBehavior.floating,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        duration: const Duration(seconds: 3),
      ),
    );
  }
}






