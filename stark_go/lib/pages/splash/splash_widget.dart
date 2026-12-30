import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:video_player/video_player.dart';

import '/auth/firebase_auth/firebase_user_provider.dart';
import '/flutter_flow/nav/nav.dart';
import '/index.dart';
import '/pages/renovar_membresia/renovar_membresia_widget.dart';
import '/services/dispositivo_service.dart';

/// Splash de arranque.
///
/// El video (`assets/videos/splash.mp4`) se reproduce a pantalla completa
/// MIENTRAS la app hace el trabajo real de abrir el panel: restaurar la sesión,
/// refrescar el token, verificar el teléfono registrado y revisar la membresía.
/// Cada paso avanza la barra y cambia el texto de estado; cuando el panel ya
/// está listo Y el video cumplió su primera pasada, el splash se desvanece y
/// entra a la pantalla que corresponda (login, panel, renovar o bloqueado).
///
/// Si el video no se puede reproducir (web, pruebas, códec no soportado) queda
/// el fondo de gradiente con el logo: el arranque nunca depende del video.
class SplashWidget extends StatefulWidget {
  const SplashWidget({super.key});
  static String routeName = 'Splash';
  static String routePath = 'splash';

  @override
  State<SplashWidget> createState() => _SplashWidgetState();
}

class _SplashWidgetState extends State<SplashWidget> {
  /// Video del splash (720x1280, ~4.7 s).
  static const _videoAsset = 'assets/videos/splash.mp4';

  /// Mismo tono del ícono adaptable de la app: así el splash nativo de Android
  /// y el primer frame de Flutter no cambian de color.
  static const _fondo = Color(0xFF122340);

  static const _azul = Color(0xFF1A73E8);
  static const _turquesa = Color(0xFF00C6AE);

  // ── Video ──
  VideoPlayerController? _videoCtrl;
  bool _videoListo = false;

  // ── Estado que se pinta ──
  double _progreso = 0.06;
  String _estado = 'Iniciando…';
  String _version = '';
  bool _saliendo = false;
  bool _navegando = false;

  /// Tiempo mínimo en pantalla: una pasada completa del video (con tope de 6 s
  /// por si algún día se reemplaza por uno muy largo). Sin video queda el
  /// respiro corto de siempre.
  Duration get _minimoEnPantalla {
    final d = _videoCtrl?.value.duration ?? Duration.zero;
    if (_videoListo && d > Duration.zero) {
      const tope = Duration(seconds: 6);
      return d > tope ? tope : d;
    }
    return const Duration(milliseconds: 2400);
  }

  @override
  void initState() {
    super.initState();
    SystemChrome.setSystemUIOverlayStyle(const SystemUiOverlayStyle(
      statusBarColor: Colors.transparent,
      statusBarIconBrightness: Brightness.light,
      statusBarBrightness: Brightness.dark,
    ));
    _cargarVersion();
    _iniciarVideo();
    _abrirPanel();
  }

  @override
  void dispose() {
    _videoCtrl?.dispose();
    super.dispose();
  }

  /// Versión instalada (misma idea que el pie del login): se lee del paquete
  /// instalado, nunca se escribe a mano.
  Future<void> _cargarVersion() async {
    try {
      final info = await PackageInfo.fromPlatform();
      final v = info.version.trim();
      final b = info.buildNumber.trim();
      if (!mounted || v.isEmpty) return;
      setState(() => _version = 'v$v${b.isEmpty ? '' : '+$b'}');
    } catch (_) {
      // Sin el plugin (web o pruebas): se omite la versión.
    }
  }

  /// Arranca el video en silencio y en bucle: si el panel tarda más que el
  /// video, la animación sigue en vez de congelarse en el último cuadro.
  Future<void> _iniciarVideo() async {
    try {
      final ctrl = VideoPlayerController.asset(_videoAsset);
      _videoCtrl = ctrl;
      await ctrl.initialize();
      await ctrl.setLooping(true);
      await ctrl.setVolume(0);
      await ctrl.play();
      if (!mounted) return;
      setState(() => _videoListo = true);
    } catch (_) {
      // Sin decodificador (web / pruebas / códec): queda el gradiente.
      if (mounted) setState(() => _videoListo = false);
    }
  }

  /// Mueve la barra y el texto de estado de un paso del arranque.
  void _paso(double progreso, String estado) {
    if (!mounted) return;
    setState(() {
      _progreso = progreso;
      _estado = estado;
    });
  }

  /// Trabajo real del arranque (el mismo del splash anterior y en el mismo
  /// orden), pero reportando el avance a la barra del video:
  /// 1) restaurar la sesión de Firebase Auth,
  /// 2) refrescar el token,
  /// 3) verificar el límite de teléfonos de la cuenta,
  /// 4) revisar la fecha de vencimiento de la membresía.
  Future<void> _abrirPanel() async {
    final inicio = DateTime.now();
    var destino = LoginWidget.routeName;

    try {
      _paso(0.14, 'Restaurando sesión…');
      final user = await _restaurarSesion();

      if (user != null) {
        _paso(0.34, 'Actualizando credenciales…');
        try {
          await user.getIdToken(true);
          await Future<void>.delayed(const Duration(milliseconds: 500));
        } catch (_) {}

        _paso(0.56, 'Verificando dispositivo…');
        final dispositivo = await DispositivoService.verificarYRegistrar();
        destino = dispositivo.permitido
            ? HomeWidget.routeName
            : DispositivoBloqueadoWidget.routeName;

        if (dispositivo.permitido) {
          _paso(0.82, 'Revisando membresía…');
          try {
            final doc = await FirebaseFirestore.instance
                .collection('user')
                .doc(user.uid)
                .get();
            final ts = doc.data()?['fechaVencimiento'] as Timestamp?;
            if (ts != null && DateTime.now().isAfter(ts.toDate())) {
              destino = RenovarMembresiaWidget.routeName;
            }
          } catch (_) {
            // Si Firestore no responde se entra al panel igual, como antes.
          }
        }
      }
    } catch (_) {
      // Sin Firebase (sin red o en pruebas) no se deja colgado el splash:
      // se continúa al login, que es donde se puede reintentar.
      destino = LoginWidget.routeName;
    }

    _paso(1, 'Listo');
    await _esperarMinimo(inicio);
    await _entrarA(destino);
  }

  /// Devuelve la sesión guardada en el teléfono, **ya reflejada en la app**.
  ///
  /// Ojo con el orden: `main.dart` es quien llena `AppStateNotifier` (y la
  /// variable global `currentUser`) escuchando `starkGoFirebaseUserStream()`,
  /// que pasa por un `debounce` de rxdart. Nuestro `authStateChanges().first`
  /// se resuelve unas microtareas **antes** que ese stream, así que si se decide
  /// el destino en ese instante `AppStateNotifier.instance.loggedIn` todavía es
  /// `false` y la app mandaba al login aunque la sesión siguiera guardada (bug
  /// de 2.6.5+41: "no guarda la sesión").
  ///
  /// Por eso, con sesión, se espera a que el notifier la refleje y, si el stream
  /// de `main.dart` no llegó (arranque raro), se sincroniza aquí mismo para que
  /// el router y el resto de la app vean al operador.
  Future<User?> _restaurarSesion() async {
    final auth = FirebaseAuth.instance;

    User? user;
    try {
      // Primera respuesta de Firebase Auth: la sesión persistida en el equipo.
      user = await auth.authStateChanges().first.timeout(const Duration(seconds: 6));
    } catch (_) {
      // Sin respuesta del stream: se usa lo que reporte el SDK.
      user = auth.currentUser;
    }
    // Algunos arranques emiten `null` antes de terminar de restaurar: si el SDK
    // ya tiene al operador, se toma ese (la sesión está guardada en el equipo).
    user ??= auth.currentUser;
    if (user == null) return null;

    final notifier = AppStateNotifier.instance;
    var intentos = 0;
    while (mounted && notifier.user?.uid != user.uid && intentos < 40) {
      await Future<void>.delayed(const Duration(milliseconds: 50));
      intentos++;
    }
    if (notifier.user?.uid != user.uid) {
      // El stream de main.dart no alcanzó a llegar: se sincroniza a mano.
      currentUser = StarkGoFirebaseUser(user);
      notifier.update(currentUser!);
    }
    return user;
  }

  /// Le da un margen corto al video para que alcance a inicializar y deja que
  /// se vea al menos una pasada completa antes de entrar al panel.
  Future<void> _esperarMinimo(DateTime inicio) async {
    var intentos = 0;
    while (mounted && !_videoListo && intentos < 15) {
      await Future<void>.delayed(const Duration(milliseconds: 100));
      intentos++;
    }
    if (!mounted) return;
    final restante = _minimoEnPantalla - DateTime.now().difference(inicio);
    if (restante > Duration.zero) {
      await Future<void>.delayed(restante);
    }
  }

  /// Desvanecido de salida y navegación. `goNamed` saca el splash del
  /// historial: no se puede volver atrás al video.
  Future<void> _entrarA(String route) async {
    if (!mounted || _navegando) return;
    _navegando = true;
    setState(() => _saliendo = true);
    await Future<void>.delayed(const Duration(milliseconds: 340));
    if (!mounted) return;
    try {
      context.goNamed(route);
    } catch (_) {
      // Sin router (pruebas): no hay a dónde navegar.
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: _fondo,
      body: AnimatedOpacity(
        key: const Key('splash_salida'),
        opacity: _saliendo ? 0 : 1,
        duration: const Duration(milliseconds: 300),
        curve: Curves.easeOut,
        child: AnimatedScale(
          scale: _saliendo ? 1.03 : 1,
          duration: const Duration(milliseconds: 380),
          curve: Curves.easeOut,
          child: Stack(
            fit: StackFit.expand,
            children: [
              _buildFondo(),
              _buildVelo(),
              SafeArea(child: _buildOverlay()),
            ],
          ),
        ),
      ),
    );
  }

  /// Video a pantalla completa (cover). Detrás queda el gradiente con el logo:
  /// se ve mientras el video carga y es el respaldo si no se puede reproducir.
  Widget _buildFondo() {
    final c = _videoCtrl;
    final Widget child;
    if (c != null && _videoListo && c.value.isInitialized) {
      child = SizedBox.expand(
        key: const ValueKey('splash_video'),
        child: FittedBox(
          fit: BoxFit.cover,
          child: SizedBox(
            width: c.value.size.width,
            height: c.value.size.height,
            child: VideoPlayer(c),
          ),
        ),
      );
    } else {
      child = const SizedBox.expand(
        key: ValueKey('splash_gradiente'),
        child: _FondoSplash(),
      );
    }
    return AnimatedSwitcher(
      duration: const Duration(milliseconds: 450),
      child: child,
    );
  }

  /// Velo oscuro: deja el video limpio en el centro y garantiza que la barra y
  /// los textos de abajo siempre se lean.
  Widget _buildVelo() {
    return IgnorePointer(
      child: DecoratedBox(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [
              Colors.black.withValues(alpha: 0.30),
              Colors.black.withValues(alpha: 0.0),
              Colors.black.withValues(alpha: 0.45),
              Colors.black.withValues(alpha: 0.88),
            ],
            stops: const [0.0, 0.24, 0.68, 1.0],
          ),
        ),
      ),
    );
  }

  Widget _buildOverlay() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(26, 0, 26, 34),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.end,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // Marca discreta: el video trae su logo grande, esto lo aterriza.
          const Text(
            'StarkGo',
            style: TextStyle(
              color: Colors.white,
              fontSize: 20,
              fontWeight: FontWeight.w800,
              letterSpacing: 4,
            ),
          ),
          const SizedBox(height: 3),
          Text(
            'PANEL DE GESTIÓN',
            style: TextStyle(
              color: Colors.white.withValues(alpha: 0.55),
              fontSize: 9.5,
              fontWeight: FontWeight.w600,
              letterSpacing: 2.4,
            ),
          ),
          const SizedBox(height: 18),
          _buildProgreso(),
          const SizedBox(height: 11),
          Row(
            children: [
              const SizedBox(
                width: 12,
                height: 12,
                child: CircularProgressIndicator(
                  strokeWidth: 1.8,
                  valueColor: AlwaysStoppedAnimation(Colors.white54),
                ),
              ),
              const SizedBox(width: 9),
              Expanded(
                child: AnimatedSwitcher(
                  duration: const Duration(milliseconds: 220),
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: Text(
                      _estado,
                      key: ValueKey(_estado),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: Colors.white.withValues(alpha: 0.78),
                        fontSize: 12.5,
                        fontWeight: FontWeight.w500,
                        letterSpacing: 0.3,
                      ),
                    ),
                  ),
                ),
              ),
              if (_version.isNotEmpty)
                Text(
                  _version,
                  style: TextStyle(
                    color: Colors.white.withValues(alpha: 0.32),
                    fontSize: 10.5,
                    fontWeight: FontWeight.w500,
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }

  /// Barra de avance del arranque (azul → turquesa, la paleta de la app).
  Widget _buildProgreso() {
    final valor = _progreso.clamp(0.0, 1.0).toDouble();
    return ClipRRect(
      key: const Key('splash_progreso'),
      borderRadius: BorderRadius.circular(4),
      child: SizedBox(
        height: 4,
        child: Stack(
          children: [
            Positioned.fill(
              child: ColoredBox(color: Colors.white.withValues(alpha: 0.14)),
            ),
            Positioned.fill(
              child: TweenAnimationBuilder<double>(
                tween: Tween<double>(end: valor),
                duration: const Duration(milliseconds: 450),
                curve: Curves.easeOutCubic,
                builder: (context, v, _) => Align(
                  alignment: Alignment.centerLeft,
                  child: FractionallySizedBox(
                    widthFactor: v,
                    heightFactor: 1,
                    child: const DecoratedBox(
                      decoration: BoxDecoration(
                        gradient: LinearGradient(
                          colors: [_azul, _turquesa],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Respaldo del splash (sin video): el gradiente y el logo de siempre.
class _FondoSplash extends StatelessWidget {
  const _FondoSplash();

  @override
  Widget build(BuildContext context) {
    return const DecoratedBox(
      decoration: BoxDecoration(
        gradient: LinearGradient(
          colors: [
            Color(0xFF1A3A5C),
            Color(0xFF1A73E8),
            Color(0xFF00C6AE),
          ],
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
        ),
      ),
      child: Center(
        child: Image(
          image: AssetImage('assets/icon.png'),
          width: 168,
          height: 168,
          fit: BoxFit.contain,
        ),
      ),
    );
  }
}
