import 'dart:async';
import 'dart:math' as math;

import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:google_fonts/google_fonts.dart';

import 'package:stark_go/services/antenas_service.dart';
import 'package:stark_go/services/mikrotik_panel_service.dart';

// ══════════════════════════════════════════════════════════════
//  PANEL MIKROTIK — tablero en vivo (servicio · WAN · antenas · clientes)
//
//  Se abre desde VPN · Antenas. Si el túnel está arriba y las
//  credenciales ya están guardadas, se conecta SOLO al router
//  (API 8728 por la IP del túnel) y refresca cada 2 s:
//
//    · Estado del servicio (semáforo): internet, antenas y clientes
//      caídos + lista de clientes sin conexión y desde hace cuánto
//    · RAM / CPU del router (gauges tipo arcade)
//    · Mbps de bajada y subida de la WAN + gráfico de 2 min
//    · Estado de cada antena (en línea / apagada / reiniciada)
//    · Historial de alertas (también las guardadas en Firestore)
// ══════════════════════════════════════════════════════════════

/// Paleta "neón" del panel.
class _P {
  static const bg = Color(0xFF05070F);
  static const bg2 = Color(0xFF0B1226);
  static const card = Color(0xFF101A31);
  static const card2 = Color(0xFF16213D);
  static const borde = Color(0xFF1F2C4D);
  static const cian = Color(0xFF00E5FF);
  static const violeta = Color(0xFF8C5CFF);
  static const verde = Color(0xFF00E676);
  static const ambar = Color(0xFFFFC400);
  static const rojo = Color(0xFFFF4D6D);
  static const txt = Color(0xFFEAF1FF);
  static const txt2 = Color(0xFF8FA3C8);
}

/// Estilo de texto del panel (una sola familia, varios grosores).
TextStyle _t({
  double size = 13,
  FontWeight weight = FontWeight.w600,
  Color color = _P.txt,
  double altura = 1.2,
}) =>
    GoogleFonts.spaceGrotesk(
      fontSize: size,
      fontWeight: weight,
      color: color,
      height: altura,
    );

class PanelMikrotikPage extends StatefulWidget {
  const PanelMikrotikPage({super.key});

  static const String routeName = 'panelMikrotik';

  @override
  State<PanelMikrotikPage> createState() => _PanelMikrotikPageState();
}

class _PanelMikrotikPageState extends State<PanelMikrotikPage> {
  final MikrotikPanelService _svc = MikrotikPanelService.instance;
  final List<StreamSubscription<dynamic>> _subs = [];

  PanelSnapshot? _snap;
  List<AntenaModel> _antenas = const [];
  List<AlertaAntena> _alertas = const [];
  final List<MuestraRed> _hist = [];
  bool _cargando = true;
  bool _verTodas = false;
  double _picoRx = 0;
  double _picoTx = 0;

  /// Último estado que publicó el VPS (`monitor_vps/{uid}`). Es el que manda
  /// cuando el túnel del teléfono está apagado: el servidor sigue vigilando.
  EstadoMonitorVps? _vps;
  bool _pidiendoVps = false;

  @override
  void initState() {
    super.initState();
    _arrancar();
  }

  @override
  void dispose() {
    for (final s in _subs) {
      s.cancel();
    }
    _svc.detener(quien: this);
    super.dispose();
  }

  Future<void> _arrancar() async {
    // 0) Historial que ya venía juntando el vigía de VPN · Antenas.
    _hist.addAll(_svc.historial);
    for (final m in _hist) {
      if (m.rxMbps > _picoRx) _picoRx = m.rxMbps;
      if (m.txMbps > _picoTx) _picoTx = m.txMbps;
    }

    // 1) Alertas guardadas (para no arrancar con la lista vacía).
    _svc.cargarAlertasGuardadas().then((guardadas) {
      if (!mounted || guardadas.isEmpty) return;
      setState(() => _alertas = guardadas.take(30).toList());
    });

    // 2) Catálogo de antenas del usuario (clientes + sectoriales).
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid != null) {
      _subs.add(AntenasService.antenasStream(uid: uid).listen((lista) {
        if (!mounted) return;
        _svc.actualizarAntenas(lista);
        setState(() => _antenas = lista);
      }));
    }

    // 3) Ciclos del panel (cada 2 s).
    _subs.add(_svc
        .iniciar(quien: this, intervalo: const Duration(seconds: 2))
        .listen(_alLlegar));

    // 4) Estado del monitor del VPS (lo escribe el cron del servidor cada
    //    minuto): sirve para ver el servicio aunque el túnel esté apagado.
    //    Si las reglas de Firestore todavía no permiten leer `monitor_vps`
    //    (paso §4 de MONITOR_24_7_VPS.md), la tarjeta no aparece y acá queda
    //    el motivo en el log — nunca se rompe el panel.
    _subs.add(_svc.monitorVpsStream().listen(
          _alLlegarVps,
          onError: (e) => debugPrint('[Panel] monitor_vps no disponible: $e'),
        ));
  }

  void _alLlegarVps(EstadoMonitorVps? v) {
    if (!mounted) return;
    setState(() {
      _vps = v;
      // Si la app no tiene historial propio, el del VPS es mejor que nada.
      if (v != null && _alertas.isEmpty && v.alertas.isNotEmpty) {
        _alertas = v.alertas.take(30).toList();
      }
    });
  }

  /// Pide al VPS un ciclo inmediato (el servidor llega al router por su túnel,
  /// no hace falta el del teléfono).
  Future<void> _pedirCicloVps() async {
    if (_pidiendoVps) return;
    setState(() => _pidiendoVps = true);
    final ok = await _svc.pedirCicloAlVps();
    if (!mounted) return;
    setState(() => _pidiendoVps = false);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          ok
              ? 'El servidor leyó el router · el panel se actualiza solo'
              : 'No pude pedir el ciclo al servidor',
          style: _t(size: 13, weight: FontWeight.w700),
        ),
        backgroundColor: ok ? _P.card2 : _P.rojo,
        duration: const Duration(seconds: 3),
      ),
    );
  }

  void _alLlegar(PanelSnapshot s) {
    if (!mounted) return;
    setState(() {
      _snap = s;
      _cargando = false;
      final m = s.muestra;
      if (m != null) {
        _hist.add(m);
        if (_hist.length > 60) _hist.removeAt(0);
        if (m.rxMbps > _picoRx) _picoRx = m.rxMbps;
        if (m.txMbps > _picoTx) _picoTx = m.txMbps;
      }
      if (s.alertas.isNotEmpty) _alertas = s.alertas;
    });
  }

  Future<void> _reintentar() async {
    setState(() {
      _cargando = true;
      _hist.clear();
      _picoRx = 0;
      _picoTx = 0;
    });
    try {
      await _svc.conectar(forzar: true);
    } catch (e) {
      debugPrint('[Panel] Reintento falló: $e');
    }
    if (mounted) setState(() => _cargando = false);
  }

  @override
  Widget build(BuildContext context) {
    final snap = _snap;
    return Scaffold(
      backgroundColor: _P.bg,
      body: Container(
        decoration: const BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: [_P.bg, _P.bg2, _P.bg],
            stops: [0, 0.55, 1],
          ),
        ),
        child: SafeArea(
          child: Column(
            children: [
              _header(snap),
              Expanded(
                child: snap == null
                    ? _conectando()
                    : RefreshIndicator(
                        onRefresh: _reintentar,
                        color: _P.cian,
                        backgroundColor: _P.card,
                        child: ListView(
                          physics: const AlwaysScrollableScrollPhysics(),
                          padding: const EdgeInsets.fromLTRB(14, 4, 14, 24),
                          children: [
                            if (snap.error != null) ...[
                              _tarjetaError(snap),
                              const SizedBox(height: 12),
                            ],
                            if (_vps != null) ...[
                              _tarjetaVps(_vps!),
                              const SizedBox(height: 12),
                            ],
                            _tarjetaEstado(snap),
                            const SizedBox(height: 12),
                            _filaGauges(snap),
                            const SizedBox(height: 12),
                            _tarjetaWan(snap),
                            const SizedBox(height: 12),
                            _tarjetaPuertos(snap),
                            const SizedBox(height: 12),
                            _tarjetaAntenas(snap),
                            const SizedBox(height: 12),
                            _tarjetaAlertas(),
                            const SizedBox(height: 14),
                            Center(
                              child: Text(
                                '${_hora(snap.cuando)} · leyendo cada 2 s',
                                style: _t(size: 11, color: _P.txt2),
                              ),
                            ),
                          ],
                        ),
                      ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  // ── Encabezado ───────────────────────────────────────────

  Widget _header(PanelSnapshot? snap) {
    final online = snap?.conectado == true && snap?.error == null;
    final host = (snap?.host ?? '').isEmpty ? 'conectando…' : 'router ${snap!.host}:8728';
    return Container(
      padding: const EdgeInsets.fromLTRB(8, 8, 12, 10),
      decoration: const BoxDecoration(
        border: Border(bottom: BorderSide(color: _P.borde)),
      ),
      child: Row(
        children: [
          IconButton(
            onPressed: () => Navigator.of(context).maybePop(),
            icon: const Icon(Icons.arrow_back_rounded, color: _P.txt),
          ),
          Container(
            width: 38,
            height: 38,
            decoration: BoxDecoration(
              gradient: const LinearGradient(colors: [_P.cian, _P.violeta]),
              borderRadius: BorderRadius.circular(12),
              boxShadow: [
                BoxShadow(
                  color: _P.cian.withOpacity(0.30),
                  blurRadius: 16,
                  spreadRadius: 1,
                ),
              ],
            ),
            child: const Icon(Icons.monitor_heart_rounded,
                color: Colors.black, size: 21),
          ),
          const SizedBox(width: 11),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('PANEL MIKROTIK',
                    style: _t(size: 16, weight: FontWeight.w800)),
                Text(host, style: _t(size: 11, color: _P.txt2)),
              ],
            ),
          ),
          _pastilla(
            texto: online ? 'EN VIVO' : 'SIN CONEXIÓN',
            color: online ? _P.verde : _P.rojo,
          ),
          _cargando
              ? const Padding(
                  padding: EdgeInsets.all(12),
                  child: SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      valueColor: AlwaysStoppedAnimation(_P.cian),
                    ),
                  ),
                )
              : IconButton(
                  onPressed: _reintentar,
                  tooltip: 'Reconectar',
                  icon: const Icon(Icons.refresh_rounded, color: _P.txt2),
                ),
        ],
      ),
    );
  }

  Widget _pastilla({required String texto, required Color color}) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
      decoration: BoxDecoration(
        color: color.withOpacity(0.12),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color.withOpacity(0.55)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 7,
            height: 7,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
          const SizedBox(width: 6),
          Text(texto,
              style: _t(size: 10, weight: FontWeight.w800, color: color)),
        ],
      ),
    );
  }

  Widget _conectando() {
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const SizedBox(
            width: 56,
            height: 56,
            child: CircularProgressIndicator(
              strokeWidth: 3,
              valueColor: AlwaysStoppedAnimation(_P.cian),
            ),
          ),
          const SizedBox(height: 18),
          Text('Entrando al MikroTik…',
              style: _t(size: 15, weight: FontWeight.w700)),
          const SizedBox(height: 6),
          Text('por la API 8728 a través del túnel',
              style: _t(size: 12, color: _P.txt2)),
          const SizedBox(height: 14),
          TextButton.icon(
            onPressed: _reintentar,
            icon: const Icon(Icons.refresh_rounded, color: _P.cian, size: 18),
            label: Text('Reintentar', style: _t(size: 13, color: _P.cian)),
          ),
        ],
      ),
    );
  }

  // ── Tarjetas ─────────────────────────────────────────────

  Widget _tarjeta({
    required Widget hijo,
    EdgeInsets padding = const EdgeInsets.all(14),
    Color color = _P.card,
    Color borde = _P.borde,
    Gradient? gradiente,
  }) {
    return Container(
      padding: padding,
      decoration: BoxDecoration(
        color: gradiente == null ? color : null,
        gradient: gradiente,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: borde),
      ),
      child: hijo,
    );
  }

  Widget _tituloSeccion(String texto, {Widget? derecha}) {
    return Row(
      children: [
        Container(
          width: 3,
          height: 14,
          decoration: BoxDecoration(
            color: _P.cian,
            borderRadius: BorderRadius.circular(2),
          ),
        ),
        const SizedBox(width: 8),
        Text(texto.toUpperCase(),
            style: _t(size: 11.5, weight: FontWeight.w800, color: _P.txt2)),
        const Spacer(),
        if (derecha != null) derecha,
      ],
    );
  }

  Widget _filaGauges(PanelSnapshot s) {
    final r = s.recursos;
    final colorRam = r.ramPct >= 0.85
        ? _P.rojo
        : (r.ramPct >= 0.65 ? _P.ambar : _P.cian);
    final colorCpu =
        r.cpuPct >= 0.85 ? _P.rojo : (r.cpuPct >= 0.65 ? _P.ambar : _P.verde);

    return Row(
      children: [
        Expanded(
          child: _tarjeta(
            hijo: _Gauge(
              valor: r.ramPct,
              color: colorRam,
              titulo: 'RAM',
              centro: '${(r.ramPct * 100).round()}%',
              pie: r.ramTotal > 0
                  ? '${textoDeBytes(r.ramUsada)} / ${textoDeBytes(r.ramTotal)}'
                  : 'sin datos',
            ),
          ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: _tarjeta(
            hijo: _Gauge(
              valor: r.cpuPct,
              color: colorCpu,
              titulo: 'CPU',
              centro: '${r.cpuLoad}%',
              pie: r.cpuCuenta > 0
                  ? '${r.cpuCuenta} núcleos'
                  : 'RouterOS ${r.version}'.trim(),
            ),
          ),
        ),
      ],
    );
  }

  String _hora(DateTime d) {
    final l = d.toLocal();
    String dos(int v) => v.toString().padLeft(2, '0');
    return '${dos(l.hour)}:${dos(l.minute)}:${dos(l.second)}';
  }

  // ── WAN ──────────────────────────────────────────────────

  Widget _tarjetaWan(PanelSnapshot s) {
    final m = s.red;
    final hayHistorial = _hist.length > 1;
    return _tarjeta(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      gradiente: const LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [_P.card2, _P.card],
      ),
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _tituloSeccion(
            s.wan.isEmpty ? 'WAN' : 'WAN · ${s.wan}',
            derecha: Text('pico ↓ ${textoDeMbps(_picoRx)} Mbps',
                style: _t(size: 10.5, color: _P.txt2)),
          ),
          const SizedBox(height: 10),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              _numeroRed(
                icono: Icons.south_rounded,
                valor: m.rxMbps,
                etiqueta: 'BAJADA',
                color: _P.cian,
              ),
              const SizedBox(width: 18),
              _numeroRed(
                icono: Icons.north_rounded,
                valor: m.txMbps,
                etiqueta: 'SUBIDA',
                color: _P.violeta,
              ),
              const Spacer(),
              Column(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  Text('pico ↑ ${textoDeMbps(_picoTx)}',
                      style: _t(size: 10.5, color: _P.txt2)),
                  const SizedBox(height: 3),
                  Text('Mbps', style: _t(size: 10.5, color: _P.txt2)),
                ],
              ),
            ],
          ),
          const SizedBox(height: 10),
          SizedBox(
            height: 78,
            child: hayHistorial
                ? CustomPaint(
                    painter: _SparkPainter(
                      muestras: _hist.map((e) => e.rxMbps).toList(),
                      subida: _hist.map((e) => e.txMbps).toList(),
                    ),
                    size: Size.infinite,
                  )
                : Center(
                    child: Text('midiendo tráfico…',
                        style: _t(size: 12, color: _P.txt2)),
                  ),
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Text('recibido ${textoDeBytes(m.rxBytes)}',
                  style: _t(size: 10.5, color: _P.txt2)),
              const SizedBox(width: 14),
              Text('enviado ${textoDeBytes(m.txBytes)}',
                  style: _t(size: 10.5, color: _P.txt2)),
              const Spacer(),
              Text('${_hist.length * 2}s',
                  style: _t(size: 10.5, color: _P.txt2)),
            ],
          ),
        ],
      ),
    );
  }

  Widget _numeroRed({
    required IconData icono,
    required double valor,
    required String etiqueta,
    required Color color,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Icon(icono, size: 13, color: color),
            const SizedBox(width: 4),
            Text(etiqueta,
                style: _t(size: 10, weight: FontWeight.w800, color: color)),
          ],
        ),
        Row(
          crossAxisAlignment: CrossAxisAlignment.baseline,
          textBaseline: TextBaseline.alphabetic,
          children: [
            Text(textoDeMbps(valor),
                style: _t(size: 30, weight: FontWeight.w800, color: _P.txt)),
            const SizedBox(width: 3),
            Text('Mbps', style: _t(size: 10.5, color: _P.txt2)),
          ],
        ),
      ],
    );
  }

  // ── Vigilancia 24/7 del VPS ──────────────────────────────

  /// Tarjeta del monitor que corre en el VPS: el servidor es el hub WireGuard,
  /// así que vigila el router aunque el teléfono esté apagado o sin túnel.
  Widget _tarjetaVps(EstadoMonitorVps v) {
    final color = !v.alcanzable
        ? _P.txt2
        : (v.caducado
            ? _P.ambar
            : (v.wanCaida || v.salud == 'critico'
                ? _P.rojo
                : (v.salud == 'degradado' ||
                        v.antenasApagadas > 0 ||
                        v.clientesDesconectados > 0
                    ? _P.ambar
                    : _P.verde)));
    final enlace = v.enlace;
    final internetOk = enlace?.tipo == EstadoEnlaceTipo.enLinea;

    return _tarjeta(
      borde: color.withOpacity(0.55),
      gradiente: LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [color.withOpacity(0.12), _P.card],
      ),
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _tituloSeccion('Servidor 24/7 · VPS',
              derecha: _pastilla(texto: v.estadoTexto, color: color)),
          const SizedBox(height: 4),
          Text(
            'El servidor vigila el router por el túnel, con la app cerrada.',
            style: _t(size: 10.5, color: _P.txt2),
          ),
          const SizedBox(height: 11),
          _filaEstado(
            icono: Icons.dns_rounded,
            titulo: 'MikroTik',
            detalle: v.host.isEmpty ? 'por el túnel WireGuard' : v.host,
            color: v.alcanzable ? _P.verde : _P.txt2,
            valor: v.alcanzable ? 'ALCANZABLE' : 'SIN CONTACTO',
          ),
          const SizedBox(height: 9),
          _filaEstado(
            icono: Icons.public_rounded,
            titulo: 'Internet',
            detalle:
                enlace == null ? 'el VPS no informó la WAN' : enlace.resumen,
            color: v.wanCaida ? _P.rojo : (internetOk ? _P.verde : _P.txt2),
            valor:
                v.wanCaida ? 'CAÍDO' : (enlace?.tipo.etiqueta ?? 'SIN DATOS'),
          ),
          const SizedBox(height: 9),
          _filaEstado(
            icono: Icons.wifi_tethering_rounded,
            titulo: 'Antenas',
            detalle: v.antenasTotal == 0
                ? 'sin antenas vigiladas'
                : '${v.antenasEnLinea} en línea · ${v.antenasApagadas} caídas',
            color: v.antenasApagadas > 0 ? _P.rojo : _P.verde,
            valor: '${v.antenasEnLinea}/${v.antenasTotal}',
          ),
          const SizedBox(height: 9),
          _filaEstado(
            icono: Icons.people_alt_rounded,
            titulo: 'Clientes',
            detalle: v.clientesTotal == 0
                ? 'sin clientes vigilados'
                : '${v.clientesConectados} conectados · '
                    '${v.clientesDesconectados} sin conexión',
            color: v.clientesDesconectados > 0 ? _P.rojo : _P.verde,
            valor: '${v.clientesConectados}/${v.clientesTotal}',
          ),
          ..._caidosVps(v),
          if (v.resumen.isNotEmpty) ...[
            const SizedBox(height: 10),
            Text(v.resumen, style: _t(size: 11.5, color: _P.txt2)),
          ],
          if (!v.alcanzable && v.motivo.isNotEmpty) ...[
            const SizedBox(height: 6),
            Text('sin juzgar caídas: ${v.motivo}',
                style: _t(size: 10.5, color: _P.txt2)),
          ],
          const SizedBox(height: 8),
          _pieVps(v),
        ],
      ),
    );
  }

  /// Lista corta de clientes sin conexión según el VPS.
  List<Widget> _caidosVps(EstadoMonitorVps v) {
    final caidos = v.clientesCaidos;
    if (caidos.isEmpty) return const [];
    return [
      const SizedBox(height: 11),
      Divider(color: _P.borde.withOpacity(0.6), height: 1),
      const SizedBox(height: 9),
      Text('CLIENTES SIN CONEXIÓN (VPS)',
          style: _t(size: 9.5, weight: FontWeight.w800, color: _P.txt2)),
      const SizedBox(height: 7),
      ...caidos.take(5).map((c) => Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Row(
              children: [
                const Icon(Icons.wifi_off_rounded, size: 12, color: _P.rojo),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(c.nombre,
                      style: _t(size: 11.5, weight: FontWeight.w700),
                      overflow: TextOverflow.ellipsis),
                ),
                Text(_desdeHace(c.desde), style: _t(size: 10, color: _P.txt2)),
              ],
            ),
          )),
      if (caidos.length > 5)
        Padding(
          padding: const EdgeInsets.only(top: 2),
          child: Text('y ${caidos.length - 5} más',
              style: _t(size: 10.5, color: _P.txt2)),
        ),
    ];
  }

  /// Pie de la tarjeta del VPS: cuándo corrió el último ciclo + "Probar ahora".
  Widget _pieVps(EstadoMonitorVps v) {
    return Row(
      children: [
        const Icon(Icons.schedule_rounded, size: 13, color: _P.txt2),
        const SizedBox(width: 6),
        Expanded(
          child: Text(
            v.caducado
                ? 'el servidor no publica ${_desdeHace(v.actualizadoEn)}'
                : 'último ciclo del servidor ${_desdeHace(v.actualizadoEn)}',
            style: _t(size: 10.5, color: _P.txt2),
          ),
        ),
        if (_pidiendoVps)
          const Padding(
            padding: EdgeInsets.symmetric(horizontal: 10),
            child: SizedBox(
              width: 15,
              height: 15,
              child: CircularProgressIndicator(
                strokeWidth: 2,
                valueColor: AlwaysStoppedAnimation(_P.cian),
              ),
            ),
          )
        else
          TextButton.icon(
            onPressed: _pedirCicloVps,
            icon: const Icon(Icons.bolt_rounded, size: 16, color: _P.cian),
            label: Text('Probar ahora',
                style: _t(size: 11, weight: FontWeight.w800, color: _P.cian)),
            style: TextButton.styleFrom(
              padding: const EdgeInsets.symmetric(horizontal: 8),
              minimumSize: Size.zero,
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
          ),
      ],
    );
  }

  // ── Estado del servicio (semáforo) ───────────────────────

  /// Lo primero que se ve al abrir el panel: ¿hay internet?, ¿cuántas
  /// antenas y clientes están caídos? Es el resumen que se mira de un vistazo
  /// cuando suena el teléfono por una queja.
  Widget _tarjetaEstado(PanelSnapshot s) {
    final salud = s.salud;
    final color = switch (salud) {
      'critico' => _P.rojo,
      'degradado' => _P.ambar,
      _ => _P.verde,
    };
    final titulo = switch (salud) {
      'critico' => 'CRÍTICO',
      'degradado' => 'CON FALLAS',
      _ => 'TODO OK',
    };

    final enlace = s.enlace;
    final internetOk = enlace?.tipo == EstadoEnlaceTipo.enLinea;
    final colorInternet =
        s.wanCaida ? _P.rojo : (internetOk ? _P.verde : _P.txt2);
    final colorAntenas = s.antenasApagadas > 0 ? _P.rojo : _P.verde;
    final colorClientes = s.clientesDesconectados > 0 ? _P.rojo : _P.verde;
    final caidos = s.clientesCaidos;

    return _tarjeta(
      borde: color.withOpacity(0.55),
      gradiente: LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [color.withOpacity(0.14), _P.card],
      ),
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _tituloSeccion('Estado del servicio',
              derecha: _pastilla(texto: titulo, color: color)),
          const SizedBox(height: 12),
          _filaEstado(
            icono: Icons.public_rounded,
            titulo: 'Internet',
            detalle: enlace == null ? 'el router no informó la WAN' : enlace.resumen,
            color: colorInternet,
            valor: s.wanCaida
                ? 'CAÍDO'
                : (enlace?.tipo.etiqueta ?? 'SIN DATOS'),
          ),
          const SizedBox(height: 9),
          _filaEstado(
            icono: Icons.wifi_tethering_rounded,
            titulo: 'Antenas',
            detalle: s.antenas.isEmpty
                ? 'sin antenas vigiladas'
                : '${s.antenasEnLinea} en línea · ${s.antenasApagadas} caídas',
            color: colorAntenas,
            valor: '${s.antenasEnLinea}/${s.antenas.length}',
          ),
          const SizedBox(height: 9),
          _filaEstado(
            icono: Icons.people_alt_rounded,
            titulo: 'Clientes',
            detalle: s.clientes.isEmpty
                ? 'sin clientes activos que vigilar'
                : '${s.clientesConectados} conectados · '
                    '${s.clientesDesconectados} sin conexión',
            color: colorClientes,
            valor: '${s.clientesConectados}/${s.clientes.length}',
          ),
          if (caidos.isNotEmpty) ...[
            const SizedBox(height: 11),
            Divider(color: _P.borde.withOpacity(0.6), height: 1),
            const SizedBox(height: 9),
            Text('CLIENTES SIN CONEXIÓN',
                style: _t(size: 9.5, weight: FontWeight.w800, color: _P.txt2)),
            const SizedBox(height: 7),
            ...caidos.take(5).map((c) => Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Row(
                    children: [
                      const Icon(Icons.wifi_off_rounded,
                          size: 12, color: _P.rojo),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(c.nombre,
                            style: _t(size: 11.5, weight: FontWeight.w700),
                            overflow: TextOverflow.ellipsis),
                      ),
                      Text(_desdeHace(c.desde),
                          style: _t(size: 10, color: _P.txt2)),
                    ],
                  ),
                )),
            if (caidos.length > 5)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text('y ${caidos.length - 5} más',
                    style: _t(size: 10.5, color: _P.txt2)),
              ),
          ],
          const SizedBox(height: 10),
          Text(s.resumenServicio, style: _t(size: 11.5, color: _P.txt2)),
        ],
      ),
    );
  }

  Widget _filaEstado({
    required IconData icono,
    required String titulo,
    required String detalle,
    required Color color,
    required String valor,
  }) {
    return Row(
      children: [
        Icon(icono, size: 15, color: color),
        const SizedBox(width: 9),
        SizedBox(
          width: 66,
          child: Text(titulo, style: _t(size: 12, weight: FontWeight.w800)),
        ),
        Expanded(
          child: Text(detalle,
              style: _t(size: 11, color: _P.txt2),
              overflow: TextOverflow.ellipsis),
        ),
        const SizedBox(width: 8),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
          decoration: BoxDecoration(
            color: color.withOpacity(0.12),
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: color.withOpacity(0.45)),
          ),
          child: Text(valor,
              style: _t(size: 9.5, weight: FontWeight.w800, color: color)),
        ),
      ],
    );
  }

  /// `"hace 4m"` / `"hace 2h"` (o `"hace 8s"` si es recién).
  String _desdeHace(DateTime d) {
    final delta = DateTime.now().difference(d);
    if (delta.inSeconds < 60) return 'hace ${delta.inSeconds}s';
    return 'hace ${textoDeDuracion(delta)}';
  }

  // ── Puertos ──────────────────────────────────────────────

  Widget _tarjetaPuertos(PanelSnapshot s) {
    final puertos = s.interfaces
        .where((i) =>
            i.tipo.toLowerCase().contains('ether') ||
            i.tipo.toLowerCase().contains('wifi') ||
            i.esWan)
        .toList();
    final maximo = puertos.fold<int>(1, (m, i) => math.max(m, i.rxBytes));

    return _tarjeta(
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _tituloSeccion(
            'Puertos',
            derecha: Text('${s.interfaces.length} interfaces',
                style: _t(size: 10.5, color: _P.txt2)),
          ),
          const SizedBox(height: 10),
          if (puertos.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 6),
              child: Text('El router no devolvió interfaces ether',
                  style: _t(size: 12, color: _P.txt2)),
            )
          else
            ...puertos.take(8).map((i) => _filaPuerto(i, maximo)),
        ],
      ),
    );
  }

  Widget _filaPuerto(InterfazTrafico i, int maximo) {
    final activo = i.activa;
    final color = i.esWan
        ? _P.cian
        : (activo ? _P.verde : _P.txt2.withOpacity(0.6));
    final proporcion =
        maximo <= 0 ? 0.0 : (i.rxBytes / maximo).clamp(0.02, 1.0).toDouble();

    return Padding(
      padding: const EdgeInsets.only(bottom: 9),
      child: Row(
        children: [
          Container(
            width: 8,
            height: 8,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
          const SizedBox(width: 8),
          SizedBox(
            width: 78,
            child: Text(
              i.nombre.length > 11 ? '${i.nombre.substring(0, 11)}…' : i.nombre,
              style: _t(size: 12, weight: FontWeight.w700),
              overflow: TextOverflow.ellipsis,
            ),
          ),
          Expanded(
            child: ClipRRect(
              borderRadius: BorderRadius.circular(4),
              child: LinearProgressIndicator(
                value: proporcion,
                minHeight: 6,
                backgroundColor: _P.borde.withOpacity(0.5),
                valueColor: AlwaysStoppedAnimation(color),
              ),
            ),
          ),
          const SizedBox(width: 10),
          Text('↓ ${textoDeBytes(i.rxBytes)}',
              style: _t(size: 10, color: _P.txt2)),
          const SizedBox(width: 8),
          Text('↑ ${textoDeBytes(i.txBytes)}',
              style: _t(size: 10, color: _P.txt2)),
          if (i.esWan) ...[
            const SizedBox(width: 6),
            Text('WAN',
                style: _t(size: 9, weight: FontWeight.w800, color: _P.cian)),
          ],
        ],
      ),
    );
  }

  // ── Antenas ──────────────────────────────────────────────

  Widget _tarjetaAntenas(PanelSnapshot s) {
    final lista = s.antenas;
    final visibles = _verTodas ? lista : lista.take(6).toList();
    final total = math.max(_antenas.length, lista.length);

    return _tarjeta(
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _tituloSeccion(
            'Antenas',
            derecha: Row(
              children: [
                _contador('${s.antenasEnLinea}', 'en línea', _P.verde),
                const SizedBox(width: 6),
                _contador('${s.antenasApagadas}', 'caídas', _P.rojo),
              ],
            ),
          ),
          const SizedBox(height: 10),
          if (lista.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Text(
                total == 0
                    ? 'No hay antenas cargadas: agregalas en VPN · Antenas '
                        '(IP de la antena en cada cliente).'
                    : 'El router no devolvió leases ni registros '
                        'inalámbricos: no puedo saber si están conectadas.',
                style: _t(size: 12, color: _P.txt2),
              ),
            )
          else ...[
            ...visibles.map(_filaAntena),
            if (lista.length > 6)
              Center(
                child: TextButton(
                  onPressed: () => setState(() => _verTodas = !_verTodas),
                  child: Text(
                    _verTodas
                        ? 'Mostrar menos'
                        : 'Ver las ${lista.length} antenas',
                    style: _t(size: 12, color: _P.cian),
                  ),
                ),
              ),
          ],
        ],
      ),
    );
  }

  Widget _contador(String valor, String etiqueta, Color color) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
      decoration: BoxDecoration(
        color: color.withOpacity(0.10),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color.withOpacity(0.35)),
      ),
      child: Text('$valor $etiqueta',
          style: _t(size: 9.5, weight: FontWeight.w800, color: color)),
    );
  }

  Widget _filaAntena(EstadoAntena a) {
    final color = switch (a.tipo) {
      EstadoAntenaTipo.enLinea => _P.verde,
      EstadoAntenaTipo.apagada => _P.rojo,
      EstadoAntenaTipo.reiniciada => _P.ambar,
      EstadoAntenaTipo.sinDatos => _P.txt2,
    };
    final senal = a.senalDbm;

    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(10, 9, 10, 9),
      decoration: BoxDecoration(
        color: _P.card2.withOpacity(0.55),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: a.tipo.esAlarma ? color.withOpacity(0.45) : _P.borde,
        ),
      ),
      child: Row(
        children: [
          Container(
            width: 9,
            height: 9,
            decoration: BoxDecoration(
              color: color,
              shape: BoxShape.circle,
              boxShadow: a.tipo.esAlarma
                  ? [BoxShadow(color: color.withOpacity(0.6), blurRadius: 8)]
                  : null,
            ),
          ),
          const SizedBox(width: 9),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(a.nombre,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: _t(size: 12.5, weight: FontWeight.w700)),
                Text(
                  '${a.ip} · ${a.detalle.isEmpty ? a.tipo.etiqueta : a.detalle}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _t(size: 10.5, color: _P.txt2),
                ),
              ],
            ),
          ),
          if (senal != null) ...[
            Icon(
              senal >= -60
                  ? Icons.signal_cellular_alt_rounded
                  : (senal >= -72
                      ? Icons.signal_cellular_alt_2_bar_rounded
                      : Icons.signal_cellular_alt_1_bar_rounded),
              size: 15,
              color: _P.txt2,
            ),
            const SizedBox(width: 3),
            Text('$senal dBm', style: _t(size: 10, color: _P.txt2)),
            const SizedBox(width: 8),
          ],
          Text(
            _hace(a.desde),
            style: _t(size: 10, color: color),
          ),
        ],
      ),
    );
  }

  String _hace(DateTime desde) {
    final d = DateTime.now().difference(desde);
    if (d.inSeconds < 60) return 'hace ${d.inSeconds}s';
    if (d.inMinutes < 60) return 'hace ${d.inMinutes}m';
    if (d.inHours < 24) return 'hace ${d.inHours}h';
    return 'hace ${d.inDays}d';
  }

  // ── Alertas ──────────────────────────────────────────────

  Widget _tarjetaAlertas() {
    final lista = _alertas.take(8).toList();
    return _tarjeta(
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _tituloSeccion(
            'Avisos',
            derecha: Text('${_alertas.length}',
                style: _t(size: 10.5, color: _P.txt2)),
          ),
          const SizedBox(height: 10),
          if (lista.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 6),
              child: Text('Sin novedades: todas las antenas responden.',
                  style: _t(size: 12, color: _P.txt2)),
            )
          else
            ...lista.map((a) => Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(a.emoji, style: const TextStyle(fontSize: 14)),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(a.texto,
                                style: _t(
                                  size: 11.5,
                                  weight: FontWeight.w600,
                                  color: a.esProblema ? _P.txt : _P.txt2,
                                )),
                            Text(_hora(a.cuando),
                                style: _t(size: 9.5, color: _P.txt2)),
                          ],
                        ),
                      ),
                    ],
                  ),
                )),
        ],
      ),
    );
  }

  // ── Error de conexión ────────────────────────────────────

  Widget _tarjetaError(PanelSnapshot s) {
    return _tarjeta(
      color: _P.rojo.withOpacity(0.08),
      borde: _P.rojo.withOpacity(0.45),
      hijo: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.wifi_tethering_error_rounded,
                  color: _P.rojo, size: 18),
              const SizedBox(width: 8),
              Expanded(
                child: Text(s.error ?? 'Error de conexión',
                    style: _t(
                        size: 12.5,
                        weight: FontWeight.w700,
                        color: _P.rojo)),
              ),
            ],
          ),
          if ((s.pista ?? '').isNotEmpty) ...[
            const SizedBox(height: 8),
            Text(s.pista!,
                style: _t(size: 11.5, color: _P.txt2, altura: 1.35)),
          ],
          const SizedBox(height: 6),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton.icon(
              onPressed: _reintentar,
              icon: const Icon(Icons.refresh_rounded, size: 16, color: _P.cian),
              label: Text('Reintentar', style: _t(size: 12, color: _P.cian)),
            ),
          ),
        ],
      ),
    );
  }
}

// ─────────────────────────────────────────────────────────────
//  Gauge circular (RAM / CPU)
// ─────────────────────────────────────────────────────────────

class _Gauge extends StatelessWidget {
  const _Gauge({
    required this.valor,
    required this.color,
    required this.titulo,
    required this.centro,
    this.pie = '',
  });

  /// 0.0 … 1.0
  final double valor;
  final Color color;
  final String titulo;
  final String centro;
  final String pie;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(titulo, style: _t(size: 11, weight: FontWeight.w800, color: _P.txt2)),
        const SizedBox(height: 4),
        SizedBox(
          height: 108,
          child: CustomPaint(
            painter: _GaugePainter(valor: valor, color: color),
            child: Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(centro,
                      style: _t(size: 22, weight: FontWeight.w800, color: _P.txt)),
                  Text('USADO',
                      style: _t(size: 8.5, weight: FontWeight.w800, color: _P.txt2)),
                ],
              ),
            ),
          ),
        ),
        if (pie.isNotEmpty) ...[
          const SizedBox(height: 2),
          Center(
            child: Text(pie,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: _t(size: 10, color: _P.txt2)),
          ),
        ],
      ],
    );
  }
}

class _GaugePainter extends CustomPainter {
  _GaugePainter({required this.valor, required this.color});

  final double valor;
  final Color color;

  static const double _inicio = 2.356; // 135°
  static const double _barrido = 4.712; // 270°

  @override
  void paint(Canvas canvas, Size size) {
    final centro = Offset(size.width / 2, size.height / 2);
    final radio = math.min(size.width, size.height) / 2 - 9;

    final fondo = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 9
      ..strokeCap = StrokeCap.round
      ..color = _P.borde;

    final rect = Rect.fromCircle(center: centro, radius: radio);
    canvas.drawArc(rect, _inicio, _barrido, false, fondo);

    final v = valor.clamp(0.0, 1.0);
    if (v <= 0) return;

    final arco = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 9
      ..strokeCap = StrokeCap.round
      ..shader = SweepGradient(
        startAngle: _inicio,
        endAngle: _inicio + _barrido,
        colors: [color.withOpacity(0.35), color],
        transform: const GradientRotation(0),
      ).createShader(rect)
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 6);

    canvas.drawArc(rect, _inicio, _barrido * v, false, arco);
    canvas.drawArc(
      rect,
      _inicio,
      _barrido * v,
      false,
      arco..maskFilter = null,
    );
  }

  @override
  bool shouldRepaint(covariant _GaugePainter old) =>
      old.valor != valor || old.color != color;
}

// ─────────────────────────────────────────────────────────────
//  Gráfico de tráfico (sparkline con relleno neón)
// ─────────────────────────────────────────────────────────────

class _SparkPainter extends CustomPainter {
  _SparkPainter({required this.muestras, required this.subida});

  /// Mbps de bajada (una por ciclo).
  final List<double> muestras;

  /// Mbps de subida (misma cantidad que [muestras]).
  final List<double> subida;

  @override
  void paint(Canvas canvas, Size size) {
    if (muestras.length < 2 || size.width <= 0 || size.height <= 0) return;

    var maximo = 1.0;
    for (final v in [...muestras, ...subida]) {
      if (v > maximo) maximo = v;
    }
    // Un poco de aire arriba para que la línea no toque el borde.
    maximo = maximo * 1.15;

    // Guías horizontales.
    final guia = Paint()
      ..color = _P.borde.withOpacity(0.5)
      ..strokeWidth = 1;
    for (var i = 1; i <= 3; i++) {
      final y = size.height * i / 4;
      canvas.drawLine(Offset(0, y), Offset(size.width, y), guia);
    }

    Path camino(List<double> valores) {
      final path = Path();
      final paso = size.width / (valores.length - 1);
      for (var i = 0; i < valores.length; i++) {
        final x = paso * i;
        final y = size.height - (valores[i] / maximo) * size.height;
        if (i == 0) {
          path.moveTo(x, y);
        } else {
          path.lineTo(x, y);
        }
      }
      return path;
    }

    // Área de bajada.
    final lineaBajada = camino(muestras);
    final area = Path.from(lineaBajada)
      ..lineTo(size.width, size.height)
      ..lineTo(0, size.height)
      ..close();
    canvas.drawPath(
      area,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [_P.cian.withOpacity(0.30), _P.cian.withOpacity(0.02)],
        ).createShader(Rect.fromLTWH(0, 0, size.width, size.height)),
    );

    // Líneas: bajada (cian) y subida (violeta).
    canvas.drawPath(
      lineaBajada,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.2
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = _P.cian,
    );
    canvas.drawPath(
      camino(subida),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.4
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = _P.violeta.withOpacity(0.8),
    );

    // Punto "vivo" al final de la bajada.
    final ultimoY =
        size.height - (muestras.last / maximo) * size.height;
    canvas.drawCircle(
      Offset(size.width - 2, ultimoY.clamp(0, size.height)),
      3.2,
      Paint()..color = _P.cian,
    );
    canvas.drawCircle(
      Offset(size.width - 2, ultimoY.clamp(0, size.height)),
      6,
      Paint()..color = _P.cian.withOpacity(0.25),
    );
  }

  @override
  bool shouldRepaint(covariant _SparkPainter old) =>
      old.muestras.length != muestras.length ||
      (old.muestras.isNotEmpty &&
          muestras.isNotEmpty &&
          old.muestras.last != muestras.last);
}

