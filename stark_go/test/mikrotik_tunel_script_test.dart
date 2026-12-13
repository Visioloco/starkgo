import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/mikrotik_tunel_script.dart';

const _clavePrivada = 'yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=';
const _clavePublica = 'xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dg=';

MikrotikTunelDatos _datos({
  String redAntenas = '10.10.15.0/24',
  String ipTunel = '10.50.50.7',
  String publicKeyVps = _clavePublica,
  String endpoint = '5.161.88.42:1234',
  String privateKeyWg1 = _clavePrivada,
  String allowedIps = '10.50.50.0/24, 10.10.15.0/24',
  String redLocal = '',
  int keepalive = 25,
  bool usarNetmap = false,
}) {
  return MikrotikTunelDatos(
    redAntenas: redAntenas,
    ipTunel: ipTunel,
    publicKeyVps: publicKeyVps,
    endpoint: endpoint,
    privateKeyWg1: privateKeyWg1,
    allowedIps: allowedIps,
    redLocal: redLocal,
    keepalive: keepalive,
    usarNetmap: usarNetmap,
  );
}

void main() {
  group('MikrotikTunelScript.generar', () {
    test('NO agrega /ip route hacia la red local ni el hotspot', () {
      final r = MikrotikTunelScript.generar(_datos());
      expect(r.script.contains('/ip route add'), isFalse);
      expect(r.script.contains('gateway=wg1'), isFalse);
    });

    test('usa redAntenas (Firestore) y nunca una subred fija', () {
      final r = MikrotikTunelScript.generar(_datos(
        redAntenas: '10.10.16.0/24',
        allowedIps: '10.50.50.0/24, 10.10.16.0/24',
      ));
      expect(r.script, contains('10.10.16.0/24'));
      expect(r.script.contains('10.5.48.0/24'), isFalse);
      expect(r.script.contains('10.10.15.0/24'), isFalse);
    });

    test('wg1 se crea con la private-key guardada y listen-port 13231', () {
      final r = MikrotikTunelScript.generar(_datos());
      expect(
          r.script,
          contains(
              ':if ([:len [/interface wireguard find name=wg1]] = 0) do={'));
      expect(r.script, contains('listen-port=13231'));
      expect(r.script, contains('private-key="$_clavePrivada"'));
    });

    test('la IP del túnel se agrega una sola vez (guardada con :if)', () {
      final r = MikrotikTunelScript.generar(_datos());
      expect(
          r.script,
          contains(':if ([:len [/ip address find interface=wg1 '
              'address="10.50.50.7/24"]] = 0) do={'));
      expect(r.script,
          contains('/ip address add address=10.50.50.7/24 interface=wg1'));
    });

    test('el peer usa keepalive de Firestore y endpoint del VPS', () {
      final r = MikrotikTunelScript.generar(_datos(keepalive: 25));
      expect(r.script, contains('endpoint-address=5.161.88.42'));
      expect(r.script, contains('endpoint-port=1234'));
      expect(r.script, contains('allowed-address=10.50.50.0/24'));
      expect(r.script, contains('persistent-keepalive=25s'));
      expect(r.script, contains('public-key="$_clavePublica"'));
      // La red de antenas es LOCAL: no puede ir en el AllowedIPs del peer.
      expect(r.script.contains('allowed-address=10.10.15.0/24'), isFalse);
    });

    test(
        'el firewall usa el puerto 13231 y se sube con move (sin place-before)',
        () {
      final r = MikrotikTunelScript.generar(_datos());
      expect(r.script, contains('dst-port=13231'));
      expect(r.script.contains('dst-port=1234'), isFalse);
      expect(r.script, contains('in-interface=wg1 \\'));
      expect(r.script, contains('action=accept comment="StarkGo wg1"'));
      // `place-before` puede fallar si la cadena está vacía (router reseteado).
      expect(r.script.contains('place-before'), isFalse);
      expect(RegExp(r'/ip firewall filter move').allMatches(r.script).length,
          greaterThanOrEqualTo(3));
      // Cada regla se busca por comment: `find connection-state=established`
      // NO encuentra la regla `established,related` y la duplicaría.
      expect(r.script,
          contains('/ip firewall filter find comment="StarkGo establecido"'));
      expect(r.script, contains('comment="StarkGo wg1 13231/udp"'));
      expect(r.script.contains('find chain=input connection-state'), isFalse);
    });

    test('abre el panel: www/www-ssl (80/443) y api/api-ssl (8728/8729)', () {
      final r = MikrotikTunelScript.generar(_datos());
      expect(r.script, contains('/ip service set www disabled=no port=80'));
      expect(
          r.script, contains('/ip service set www-ssl disabled=no port=443'));
      expect(r.script, contains('/ip service set api disabled=no port=8728'));
      expect(
          r.script, contains('/ip service set api-ssl disabled=no port=8729'));
      // El origen permitido es el túnel (nunca una subred de antenas).
      expect(r.script, contains('/ip service set www address=10.50.50.0/24'));
      expect(r.script.contains('ip service set www address=10.10'), isFalse);
    });

    test('sin red local declarada, el panel se abre sólo al túnel', () {
      final r = MikrotikTunelScript.generar(_datos(redLocal: ''));
      expect(r.script, contains('/ip service set api address=10.50.50.0/24\n'));
      // Deja el ejemplo comentado para que el operador agregue su LAN.
      expect(r.script, contains('#    /ip service set www address='));
    });

    test('con red local declarada, el panel también abre desde la LAN', () {
      final r =
          MikrotikTunelScript.generar(_datos(redLocal: '192.168.30.0/24'));
      expect(
          r.script,
          contains('/ip service set www-ssl address='
              '10.50.50.0/24,192.168.30.0/24'));
      expect(r.script.contains('#    /ip service set www address='), isFalse);
    });

    test('sin netmap no genera reglas NAT', () {
      final r = MikrotikTunelScript.generar(_datos());
      expect(r.script.contains('action=netmap'), isFalse);
    });

    test('con netmap usa redAntenas ⇄ redLocal y es idempotente', () {
      final r = MikrotikTunelScript.generar(_datos(
        redAntenas: '10.10.16.0/24',
        allowedIps: '10.50.50.0/24, 10.10.16.0/24',
        redLocal: '192.168.1.0/24',
        usarNetmap: true,
      ));
      expect(r.script, contains('chain=dstnat'));
      expect(r.script, contains('dst-address=10.10.16.0-10.10.16.255'));
      expect(r.script, contains('to-addresses=192.168.1.0-192.168.1.255'));
      // La regla se sube con move (place-before puede fallar con tabla vacía).
      expect(r.script.contains('place-before'), isFalse);
      expect(r.script, contains('/ip firewall nat move \\'));
      expect(
          r.script,
          contains('[/ip firewall nat find comment="StarkGo netmap"] '
              'destination=0'));
      expect(
          r.script,
          contains(':if ([:len [/ip firewall nat find chain=dstnat '
              'comment="StarkGo netmap"]] = 0) do={'));
    });

    test('sin private key guardada: wg1 se crea sin clave y avisa', () {
      final r = MikrotikTunelScript.generar(_datos(privateKeyWg1: ''));
      expect(r.tieneAdvertencias, isTrue);
      expect(r.advertencias.join(' '), contains('Private Key de wg1'));
      // RouterOS genera el par; nunca se inyecta una clave vacía.
      expect(r.script,
          contains('  /interface wireguard add name=wg1 listen-port=13231'));
      expect(r.script.contains('private-key=""'), isFalse);
    });

    test('private key inválida: no se usa y avisa', () {
      final r = MikrotikTunelScript.generar(_datos(privateKeyWg1: 'no-es-key'));
      expect(r.advertencias.join(' '), contains('no es válida'));
      expect(r.script.contains('private-key="no-es-key"'), isFalse);
      expect(r.script,
          contains('  /interface wireguard add name=wg1 listen-port=13231'));
    });

    test('advertencias: falta redAntenas / IP del túnel / servidor', () {
      final r = MikrotikTunelScript.generar(_datos(
        redAntenas: '',
        ipTunel: '',
        publicKeyVps: '',
        endpoint: '',
      ));
      final avisos = r.advertencias.join(' ');
      expect(avisos, contains('red de antenas'));
      expect(avisos, contains('IP del túnel'));
      expect(avisos, contains('Public Key del VPS'));
      expect(avisos, contains('endpoint'));
    });

    test('advertencias: allowedIps del VPS no cubre redAntenas', () {
      final r = MikrotikTunelScript.generar(_datos(
        redAntenas: '10.10.15.0/24',
        allowedIps: '10.50.50.0/24, 10.10.16.0/24',
      ));
      expect(r.advertencias.join(' '), contains('AllowedIPs del VPS'));
    });

    test('sin advertencia si allowedIps cubre redAntenas (o un supernet)', () {
      final exacto = MikrotikTunelScript.generar(_datos());
      expect(exacto.advertencias.join(' ').contains('AllowedIPs del VPS'),
          isFalse);
      final supernet = MikrotikTunelScript.generar(_datos(
        allowedIps: '10.50.50.0/24, 10.10.0.0/16',
      ));
      expect(supernet.advertencias.join(' ').contains('AllowedIPs del VPS'),
          isFalse);
    });

    test('keepalive inválido usa 25 s y avisa', () {
      final r = MikrotikTunelScript.generar(_datos(keepalive: 0));
      expect(r.script, contains('persistent-keepalive=25s'));
      expect(r.advertencias.join(' '), contains('persistentKeepalive'));
    });

    test('netmap sin red local no agrega la regla y avisa', () {
      final r = MikrotikTunelScript.generar(_datos(usarNetmap: true));
      expect(r.script.contains('action=netmap'), isFalse);
      expect(r.advertencias.join(' '), contains('netmap'));
    });
  });

  group('MikrotikTunelScript.comandosServicios', () {
    test('8 comandos: 4 servicios x (disabled=no, address)', () {
      final comandos = MikrotikTunelScript.comandosServicios();
      expect(comandos, hasLength(8));
      expect(comandos.first, '/ip service set www disabled=no port=80');
      expect(comandos[1], '/ip service set www address=10.50.50.0/24');
      expect(comandos.last, '/ip service set api-ssl address=10.50.50.0/24');
    });

    test('todos los comandos son cortos (el terminal no los corta)', () {
      final comandos =
          MikrotikTunelScript.comandosServicios(redLocal: '192.168.30.0/24');
      expect(comandos, hasLength(8));
      for (final c in comandos) {
        expect(c.length, lessThanOrEqualTo(70), reason: 'muy largo: $c');
      }
      expect(
          comandos,
          contains('/ip service set api-ssl address='
              '10.50.50.0/24,192.168.30.0/24'));
    });

    test('ignora una red local que no es CIDR', () {
      final comandos =
          MikrotikTunelScript.comandosServicios(redLocal: 'mi-lan');
      expect(comandos.where((c) => c.contains('mi-lan')), isEmpty);
      expect(comandos.where((c) => c.contains('192.168')), isEmpty);
    });
  });

  group('MikrotikTunelScript.redContenidaEnAllowedIps', () {
    test('acepta la red exacta', () {
      expect(
          MikrotikTunelScript.redContenidaEnAllowedIps(
              '10.10.15.0/24', '10.50.50.0/24, 10.10.15.0/24'),
          isTrue);
    });

    test('acepta un supernet que la contiene', () {
      expect(
          MikrotikTunelScript.redContenidaEnAllowedIps(
              '10.10.15.0/24', '10.10.0.0/16'),
          isTrue);
      expect(
          MikrotikTunelScript.redContenidaEnAllowedIps(
              '10.10.15.0/24', '0.0.0.0/0'),
          isTrue);
    });

    test('rechaza si falta la red o hay una distinta', () {
      expect(
          MikrotikTunelScript.redContenidaEnAllowedIps(
              '10.10.15.0/24', '10.50.50.0/24'),
          isFalse);
      expect(
          MikrotikTunelScript.redContenidaEnAllowedIps(
              '10.10.15.0/24', '10.10.16.0/24'),
          isFalse);
      // Una IP suelta no cubre la red.
      expect(
          MikrotikTunelScript.redContenidaEnAllowedIps(
              '10.10.15.0/24', '10.10.15.10'),
          isFalse);
    });

    test('rechaza entradas inválidas', () {
      expect(MikrotikTunelScript.redContenidaEnAllowedIps('x', '10.10.15.0/24'),
          isFalse);
      expect(
          MikrotikTunelScript.redContenidaEnAllowedIps(
              '10.10.15.0/24', 'no-es-cidr'),
          isFalse);
    });
  });
}
