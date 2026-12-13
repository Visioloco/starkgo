import 'package:stark_go/services/antenas_service.dart';

// ══════════════════════════════════════════════════════════════
//  MikrotikTunelScript — script de RouterOS v7 para el túnel wg1
//
//  Todos los datos salen de Firestore (no se inventa ninguno):
//    · vpn_config/{uid}.redAntenas           → red de antenas del túnel
//    · vpn_config/{uid}.allowedIps           → AllowedIPs del peer en el VPS
//    · vpn_config/{uid}.persistentKeepalive  → keepalive del peer (25 s)
//    · vpn_config/{uid}.endpoint             → IP:puerto del VPS
//    · vpn_config/{uid}.peerPublicKey        → Public Key del servidor
//    · config_mikrotik/{uid}.mikrotikTunelIp → IP del MikroTik en el túnel
//    · config_mikrotik/{uid}.mikrotikPrivateKey → private-key de wg1 (opcional)
//    · config_mikrotik/{uid}.subredLocal     → red local (modo netmap)
//
//  Reglas del script:
//    · wg1 se crea una sola vez. Si hay private-key guardada se usa esa
//      (la Public Key registrada en el VPS sigue válida); si no, RouterOS
//      genera el par y hay que registrar la Public Key nueva.
//    · NUNCA agrega `/ip route add` hacia la red local (antenas o
//      hotspot): esa red es LOCAL al MikroTik y mandarla por wg1 corta
//      la LAN. La ruta a la red de antenas la tiene el VPS.
//    · Es idempotente: cada cosa se crea solo si no existe (`:if find`).
//    · El firewall se busca por `comment` (no por sus propiedades) y se
//      sube con `move ... destination=0`: arriba de los drop y sin depender
//      de `place-before`, que puede fallar si la cadena está vacía.
//    · El puerto de entrada es el listen-port de wg1 (13231), no el del
//      VPS (1234).
// ══════════════════════════════════════════════════════════════

/// Datos de entrada del generador (todos provenientes de Firestore).
class MikrotikTunelDatos {
  const MikrotikTunelDatos({
    required this.redAntenas,
    required this.ipTunel,
    required this.publicKeyVps,
    required this.endpoint,
    this.privateKeyWg1 = '',
    this.allowedIps = '',
    this.redLocal = '',
    this.keepalive = MikrotikTunelScript.keepaliveDefecto,
    this.usarNetmap = false,
  });

  /// `vpn_config.redAntenas` — subred de antenas del túnel (ej. 10.10.15.0/24).
  final String redAntenas;

  /// `config_mikrotik.mikrotikTunelIp` — IP del MikroTik en el túnel.
  final String ipTunel;

  /// `vpn_config.peerPublicKey` — Public Key del VPS (servidor).
  final String publicKeyVps;

  /// `vpn_config.endpoint` — IP:puerto del VPS (ej. 5.161.88.42:1234).
  final String endpoint;

  /// `config_mikrotik.mikrotikPrivateKey` — private-key de wg1 (opcional).
  ///
  /// Si está vacía (caso normal: la clave la generó el router en Winbox),
  /// el script crea `wg1` sin private-key y RouterOS genera su propio par;
  /// después hay que copiar esa Public Key y registrarla en el VPS. Si está
  /// cargada, se usa tal cual para que la Public Key registrada siga siendo
  /// válida al reconstruir el router.
  final String privateKeyWg1;

  /// `vpn_config.allowedIps` — AllowedIPs del peer en el VPS.
  final String allowedIps;

  /// `config_mikrotik.subredLocal` — red local real (solo netmap).
  final String redLocal;

  /// `vpn_config.persistentKeepalive` — keepalive del peer, en segundos.
  final int keepalive;

  /// `config_mikrotik.usarNetmap` — traducir red de antenas ⇄ red local.
  final bool usarNetmap;
}

/// Resultado del generador: el script listo para pegar y sus advertencias.
class MikrotikTunelScriptResultado {
  const MikrotikTunelScriptResultado({
    required this.script,
    required this.advertencias,
  });

  final String script;
  final List<String> advertencias;

  bool get tieneAdvertencias => advertencias.isNotEmpty;
}

/// Generador puro (sin Flutter) del script del MikroTik.
class MikrotikTunelScript {
  /// Nombre exacto de la interfaz WireGuard del MikroTik.
  static const String interfaz = 'wg1';

  /// Puerto donde ESCUCHA wg1 en el MikroTik (distinto del 1234 del VPS).
  static const int listenPort = 13231;

  /// Keepalive por defecto si Firestore no tiene un valor válido.
  static const int keepaliveDefecto = 25;

  /// Único AllowedIPs del peer hacia el VPS: el pool del túnel.
  static const String allowedAddressVps = '10.50.50.0/24';

  static const String _comentarioNetmap = 'StarkGo netmap';

  /// Puerto y nombre de los servicios del panel que hay que dejar abiertos.
  ///
  /// `www` es WebFig (80), `www-ssl` el mismo panel por HTTPS (443), `api`
  /// la API que usa *Panel en vivo* (8728) y `api-ssl` la variante TLS (8729).
  static const Map<String, int> serviciosPanel = {
    'www': 80,
    'www-ssl': 443,
    'api': 8728,
    'api-ssl': 8729,
  };

  /// Comandos que **abren el panel del router** (WebFig 80/443 y API 8728/8729)
  /// permitiendo el origen del túnel y, si es un CIDR válido, [redLocal].
  ///
  /// Son comandos completos de una sola línea y cortos a propósito: RouterOS
  /// los puede pegar sin que el terminal los corte al medio. `/ip service set`
  /// es idempotente, así que se puede pegar el bloque las veces que haga falta.
  ///
  /// Sin esto el túnel anda (el ping contesta) pero la app no abre el panel:
  /// la conexión se rechaza porque el servicio está en `disabled=yes`.
  static List<String> comandosServicios({String redLocal = ''}) {
    final local = redLocal.trim();
    final origenes = AntenasService.cidrValido(local)
        ? '$allowedAddressVps,$local'
        : allowedAddressVps;
    final comandos = <String>[];
    for (final servicio in serviciosPanel.entries) {
      comandos.add('/ip service set ${servicio.key} disabled=no '
          'port=${servicio.value}');
      comandos.add('/ip service set ${servicio.key} address=$origenes');
    }
    return comandos;
  }

  // ── Generador ────────────────────────────────────────────────

  static MikrotikTunelScriptResultado generar(MikrotikTunelDatos d) {
    final advertencias = <String>[];

    final red = d.redAntenas.trim();
    final redValida = AntenasService.cidrValido(red);
    final ip = d.ipTunel.trim();
    final ipValida = _ipValida(ip);
    final pubVps = d.publicKeyVps.trim();
    final priv = d.privateKeyWg1.trim();
    final privValida = _claveValida(priv);
    final endpoint = _partirEndpoint(d.endpoint);
    final keepalive = d.keepalive > 0 ? d.keepalive : keepaliveDefecto;

    // ── Advertencias (se muestran arriba del script en la app) ──
    if (!redValida) {
      advertencias.add(
        '⚠️ Falta la red de antenas (vpn_config.redAntenas). Registrá el '
        'MikroTik en el VPS para que te asigne una (ej. 10.10.15.0/24).',
      );
    }
    if (!ipValida) {
      advertencias.add(
        '⚠️ Falta la IP del túnel del MikroTik '
        '(config_mikrotik.mikrotikTunelIp): tocá "Generar IP del túnel".',
      );
    }
    if (pubVps.isEmpty) {
      advertencias.add(
        '⚠️ Falta la Public Key del VPS (vpn_config.peerPublicKey): tocá '
        '"Registrar en el VPS" y volvé a generar el script.',
      );
    }
    if (endpoint == null) {
      advertencias.add(
        '⚠️ El endpoint del VPS (vpn_config.endpoint) no es válido. '
        'Formato esperado: 5.161.88.42:1234',
      );
    }
    if (!privValida) {
      advertencias.add(
        priv.isEmpty
            ? 'ℹ️ No hay Private Key de wg1 guardada '
                '(config_mikrotik.mikrotikPrivateKey). El script crea wg1 sin '
                'clave: RouterOS genera una nueva, así que después copiá su '
                'Public Key y registrala en el VPS (tarjeta MikroTik).'
            : '⚠️ La Private Key de wg1 guardada no es válida (base64 de 32 '
                'bytes). El script crea wg1 sin clave: RouterOS genera otra y '
                'tenés que registrar su Public Key nueva en el VPS.',
      );
    }
    if (d.keepalive <= 0) {
      advertencias.add(
        '⚠️ persistentKeepalive inválido en Firestore: el script usa '
        '$keepaliveDefecto s.',
      );
    }
    if (redValida && !redContenidaEnAllowedIps(red, d.allowedIps)) {
      advertencias.add(
        '⚠️ El AllowedIPs del VPS (vpn_config.allowedIps) no incluye la red '
        'de antenas ($red). El peer del MikroTik debe quedar con '
        'AllowedIPs = ${ipValida ? '$ip/32' : '<IP_TUNEL>/32'}, $red — '
        'volvé a tocar "Registrar peer del MikroTik en el VPS".',
      );
    }
    if (d.usarNetmap && !AntenasService.cidrValido(d.redLocal)) {
      advertencias.add(
        '⚠️ Modo netmap activo pero falta tu red local '
        '(config_mikrotik.subredLocal): el script no agrega la regla netmap.',
      );
    }

    // ── Script ──────────────────────────────────────────────────
    final s = StringBuffer();
    void ln([String texto = '']) => s.writeln(texto);

    ln('# ══════════════════════════════════════════════════════════════');
    ln('#  StarkGo · MikroTik wg1 → VPS (RouterOS v7+)');
    ln('#  Generado con los datos guardados en Firestore:');
    ln('#   · red de antenas (vpn_config.redAntenas): '
        '${redValida ? red : '(sin asignar)'}');
    ln('#   · IP del túnel (config_mikrotik.mikrotikTunelIp): '
        '${ipValida ? ip : '(sin generar)'}');
    ln('#   · keepalive del peer (vpn_config.persistentKeepalive): '
        '${keepalive}s');
    ln('#   · listen-port de wg1: $listenPort');
    ln('#  Es idempotente: podés volver a pegarlo sin duplicar nada.');
    ln('#  NO agrega /ip route hacia tu red local (antenas ni hotspot):');
    ln('#  esa red es LOCAL y el MikroTik ya la tiene conectada. La ruta');
    ln('#  hacia la red de antenas la tiene el VPS.');
    ln('# ══════════════════════════════════════════════════════════════');
    ln();

    // 1) Interfaz wg1 (con la private-key guardada si existe).
    ln('# 1) wg1: se crea SOLO si no existe.');
    ln('#    Si guardaste su Private Key, se usa esa: la Public Key que');
    ln('#    registraste en el VPS sigue válida. Si no, RouterOS genera el');
    ln('#    par: copiá la Public Key nueva y registrala en el VPS.');
    ln(':if ([:len [/interface wireguard find name=$interfaz]] = 0) do={');
    if (privValida) {
      ln('  /interface wireguard add name=$interfaz '
          'listen-port=$listenPort private-key="$priv"');
    } else {
      ln('  /interface wireguard add name=$interfaz '
          'listen-port=$listenPort');
    }
    ln('}');
    ln();

    // 2) IP del MikroTik en el túnel (deja la ruta conectada del pool).
    ln('# 2) IP del MikroTik dentro del túnel (la misma de Configurar VPN).');
    ln('#    Con /24 queda creada la ruta CONECTADA 10.50.50.0/24 en wg1:');
    ln('#    el hub y los teléfonos ya son alcanzables, sin rutas extra.');
    if (ipValida) {
      ln(':if ([:len [/ip address find interface=$interfaz '
          'address="$ip/24"]] = 0) do={');
      ln('  /ip address add address=$ip/24 interface=$interfaz');
      ln('}');
    } else {
      ln('# ⚠️ Falta la IP del túnel: generala en Configurar VPN.');
      ln('# :if ([:len [/ip address find interface=$interfaz '
          'address="<IP_TUNEL>/24"]] = 0) do={');
      ln('#   /ip address add address=<IP_TUNEL>/24 interface=$interfaz');
      ln('# }');
    }
    ln();

    // 3) Peer hacia el VPS.
    ln('# 3) Peer hacia el VPS (hub). AllowedIPs = SOLO el pool del túnel:');
    ln('#    tu red local NO va acá (es local al router y cortaría la LAN).');
    if (pubVps.isNotEmpty && endpoint != null) {
      ln(':if ([:len [/interface wireguard peers find interface=$interfaz '
          'public-key="$pubVps"]] = 0) do={');
      ln('  /interface wireguard peers add interface=$interfaz \\');
      ln('    public-key="$pubVps" \\');
      ln('    endpoint-address=${endpoint.host} '
          'endpoint-port=${endpoint.port} \\');
      ln('    allowed-address=$allowedAddressVps '
          'persistent-keepalive=${keepalive}s');
      ln('}');
    } else {
      ln('# ⚠️ Faltan datos del VPS (Public Key y/o endpoint): registrá el');
      ln('#    MikroTik y volvé a generar el script.');
      ln('# :if ([:len [/interface wireguard peers find interface=$interfaz '
          'public-key="<PUBLIC_KEY_DEL_VPS>"]] = 0) do={');
      ln('#   /interface wireguard peers add interface=$interfaz \\');
      ln('#     public-key="<PUBLIC_KEY_DEL_VPS>" \\');
      ln('#     endpoint-address=<IP_VPS> endpoint-port=1234 \\');
      ln('#     allowed-address=$allowedAddressVps '
          'persistent-keepalive=${keepalive}s');
      ln('# }');
    }
    ln();

    // 4) Firewall: arriba de los drop y puerto de wg1.
    //
    //    Cada regla se reconoce por su `comment` y no por sus propiedades:
    //    `find connection-state=established` NO encuentra una regla que dice
    //    `established,related`, y se duplicaría en cada pasada.
    //    Se agrega y después se sube con `move ... destination=0`, porque
    //    `place-before` puede fallar cuando la cadena no tiene reglas
    //    todavía (router recién reseteado).
    ln('# 4) Firewall: aceptar el túnel ARRIBA de las reglas drop.');
    ln('#    El puerto es el listen-port de wg1 ($listenPort), no el del VPS.');
    ln('#    Cada regla se crea una sola vez (se busca por comment) y se sube');
    ln('#    al principio de la cadena input con move destination=0.');
    ln(':if ([:len [/ip firewall filter find comment="StarkGo wg1"]] = 0) do={');
    ln('  /ip firewall filter add chain=input in-interface=$interfaz \\');
    ln('    action=accept comment="StarkGo wg1"');
    ln('  /ip firewall filter move \\');
    ln('    [/ip firewall filter find comment="StarkGo wg1"] destination=0');
    ln('}');
    ln(':if ([:len [/ip firewall filter find '
        'comment="StarkGo wg1 $listenPort/udp"]] = 0) do={');
    ln('  /ip firewall filter add chain=input protocol=udp '
        'dst-port=$listenPort \\');
    ln('    action=accept comment="StarkGo wg1 $listenPort/udp"');
    ln('  /ip firewall filter move \\');
    ln('    [/ip firewall filter find comment="StarkGo wg1 $listenPort/udp"] '
        'destination=0');
    ln('}');
    ln(':if ([:len [/ip firewall filter find '
        'comment="StarkGo establecido"]] = 0) do={');
    ln('  /ip firewall filter add chain=input \\');
    ln('    connection-state=established,related action=accept \\');
    ln('    comment="StarkGo establecido"');
    ln('  /ip firewall filter move \\');
    ln('    [/ip firewall filter find comment="StarkGo establecido"] '
        'destination=0');
    ln('}');
    ln();

    // 5) Servicios del panel: WebFig (www/www-ssl) + API (api/api-ssl).
    //    Sin esto el túnel anda (el ping contesta) pero la app NO abre el
    //    panel: la conexión se rechaza porque el servicio está en disabled.
    ln('# 5) Panel del router: WebFig (www 80 / www-ssl 443) y API');
    ln('#    (api 8728 / api-ssl 8729) abiertos al túnel. Si el ping');
    ln('#    contesta pero el panel no abre, es porque el servicio está');
    ln('#    en disabled=yes. Es idempotente: no duplica nada.');
    if (!AntenasService.cidrValido(d.redLocal)) {
      ln('#    ¿Querés entrar también desde tu LAN? Agregala al address:');
      ln('#    /ip service set www address=10.50.50.0/24,192.168.1.0/24');
    }
    for (final comando in comandosServicios(redLocal: d.redLocal)) {
      ln(comando);
    }
    ln();

    // 6) netmap (opcional): red de antenas del túnel ⇄ red local real.
    if (d.usarNetmap) {
      final redLocal = d.redLocal.trim();
      if (redValida && AntenasService.cidrValido(redLocal)) {
        final comando = AntenasService.comandoNetmap(
          redTunel: red,
          redLocal: redLocal,
          alPrincipio: false,
        );
        ln('# 6) netmap: $red (túnel) ⇄ $redLocal (tu red local real).');
        ln('#    Traduce 1:1 (misma última octeta) y se sube al principio de');
        ln('#    la cadena dstnat (move destination=0).');
        ln(':if ([:len [/ip firewall nat find chain=dstnat '
            'comment="$_comentarioNetmap"]] = 0) do={');
        ln('  $comando');
        ln('  /ip firewall nat move \\');
        ln('    [/ip firewall nat find comment="$_comentarioNetmap"] '
            'destination=0');
        ln('}');
      } else {
        ln('# 6) netmap: falta la red local en Configurar VPN → no se');
        ln('#    agrega la regla.');
      }
      ln();
    }

    ln('# 7) Comprobar (opcional):');
    ln('# /ip service print where name~"www|api"');
    ln('# /interface wireguard peers print detail where '
        'interface=$interfaz');
    ln('# /ip firewall filter print where comment~"StarkGo"');
    if (redValida) {
      ln('# /ip route print where dst-address~"$red"');
    }

    return MikrotikTunelScriptResultado(
      script: s.toString(),
      advertencias: advertencias,
    );
  }

  // ── Helpers públicos (testeados) ─────────────────────────────

  /// true si alguno de los CIDR/IP de [allowedIps] cubre [redAntenas].
  ///
  /// Sirve para validar que el peer del MikroTik en el VPS tenga
  /// `AllowedIPs = 10.50.50.X/32, <redAntenas>`: si falta la red de antenas,
  /// el VPS no la enruta hacia el router.
  static bool redContenidaEnAllowedIps(String redAntenas, String allowedIps) {
    final objetivo = _parseCidr(redAntenas, ipSueltaComo32: false);
    if (objetivo == null) return false;
    for (final parte in allowedIps.split(RegExp(r'[,\s]+'))) {
      final entrada = _parseCidr(parte, ipSueltaComo32: true);
      if (entrada == null) continue;
      if (entrada.prefijo <= objetivo.prefijo &&
          (objetivo.red & entrada.mascara) == entrada.red) {
        return true;
      }
    }
    return false;
  }

  /// true si `s` es una private/public key WireGuard (base64 de 32 bytes).
  static bool _claveValida(String s) =>
      RegExp(r'^[A-Za-z0-9+/]{43}=$').hasMatch(s.trim());

  static bool _ipValida(String ip) => _ipAInt(ip) != null;

  static int? _ipAInt(String ip) {
    final partes = ip.trim().split('.');
    if (partes.length != 4) return null;
    var v = 0;
    for (final p in partes) {
      final o = int.tryParse(p);
      if (o == null || o < 0 || o > 255) return null;
      v = (v << 8) | o;
    }
    return v;
  }

  static _Cidr? _parseCidr(String texto, {required bool ipSueltaComo32}) {
    final t = texto.trim();
    if (t.isEmpty) return null;
    final slash = t.indexOf('/');
    final base = slash < 0 ? t : t.substring(0, slash).trim();
    final ip = _ipAInt(base);
    if (ip == null) return null;
    final int? prefijo;
    if (slash < 0) {
      if (!ipSueltaComo32) return null;
      prefijo = 32;
    } else {
      prefijo = int.tryParse(t.substring(slash + 1).trim());
    }
    if (prefijo == null || prefijo < 0 || prefijo > 32) return null;
    return _Cidr(ip & _mascara(prefijo), prefijo);
  }

  static int _mascara(int prefijo) =>
      prefijo == 0 ? 0 : (0xFFFFFFFF << (32 - prefijo)) & 0xFFFFFFFF;

  static _Endpoint? _partirEndpoint(String raw) {
    final t = raw.trim();
    if (t.isEmpty) return null;
    final i = t.lastIndexOf(':');
    final host = i < 0 ? t : t.substring(0, i).trim();
    final puerto = i < 0 ? 1234 : int.tryParse(t.substring(i + 1).trim());
    if (host.isEmpty) return null;
    if (puerto == null || puerto <= 0 || puerto > 65535) return null;
    if (!_ipValida(host) && !RegExp(r'^[A-Za-z0-9.-]+$').hasMatch(host)) {
      return null;
    }
    return _Endpoint(host, puerto);
  }
}

class _Cidr {
  const _Cidr(this.red, this.prefijo);

  final int red;
  final int prefijo;

  int get mascara => MikrotikTunelScript._mascara(prefijo);
}

class _Endpoint {
  const _Endpoint(this.host, this.port);

  final String host;
  final int port;
}
