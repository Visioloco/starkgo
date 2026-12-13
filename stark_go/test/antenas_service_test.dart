import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/antenas_service.dart';

void main() {
  group('AntenasService.ipEnSubred', () {
    test('acepta IPs dentro de la subred', () {
      expect(AntenasService.ipEnSubred('10.10.15.10', '10.10.15.0/24'), isTrue);
      expect(AntenasService.ipEnSubred('10.10.15.1', '10.10.15.0/24'), isTrue);
      expect(
          AntenasService.ipEnSubred('10.10.15.254', '10.10.15.0/24'), isTrue);
      expect(
          AntenasService.ipEnSubred('10.10.16.200', '10.10.16.0/24'), isTrue);
    });

    test('rechaza IPs fuera de la subred', () {
      expect(
          AntenasService.ipEnSubred('10.10.16.10', '10.10.15.0/24'), isFalse);
      expect(
          AntenasService.ipEnSubred('10.10.14.10', '10.10.15.0/24'), isFalse);
      expect(
          AntenasService.ipEnSubred('10.11.15.10', '10.10.15.0/24'), isFalse);
      expect(
          AntenasService.ipEnSubred('192.168.1.1', '10.10.15.0/24'), isFalse);
    });

    test('rechaza entradas inválidas', () {
      expect(AntenasService.ipEnSubred('10.10.15.10', '10.10.15.0/24'), isTrue);
      expect(AntenasService.ipEnSubred('10.10.15.10', 'no-es-cidr'), isFalse);
      expect(AntenasService.ipEnSubred('999.1.1.1', '10.10.15.0/24'), isFalse);
      expect(AntenasService.ipEnSubred('10.10.15', '10.10.15.0/24'), isFalse);
    });

    test('cada empresa tiene una subred distinta (no chocan)', () {
      // Empresa A → 10.10.15.0/24, Empresa B → 10.10.16.0/24
      const ipA = '10.10.15.8';
      const ipB = '10.10.16.8';
      expect(AntenasService.ipEnSubred(ipA, '10.10.15.0/24'), isTrue);
      expect(AntenasService.ipEnSubred(ipB, '10.10.16.0/24'), isTrue);
      // La antena de A no pertenece a la subred de B y viceversa.
      expect(AntenasService.ipEnSubred(ipA, '10.10.16.0/24'), isFalse);
      expect(AntenasService.ipEnSubred(ipB, '10.10.15.0/24'), isFalse);
    });
  });

  group('AntenasService.comandoNetmap', () {
    test('usa la RED COMPLETA (.0-.255) y no el rango de hosts', () {
      // RouterOS rechaza el rango de hosts con:
      //   failure: netmap action requires to-address be whole network
      final cmd = AntenasService.comandoNetmap(
        redTunel: '10.10.16.0/24',
        redLocal: '10.10.15.0/24',
      );
      expect(cmd, contains('chain=dstnat'));
      expect(cmd, contains('action=netmap'));
      expect(cmd, contains('in-interface=wg1'));
      expect(cmd, contains('dst-address=10.10.16.0-10.10.16.255'));
      expect(cmd, contains('to-addresses=10.10.15.0-10.10.15.255'));
      expect(cmd, contains('place-before=0'));
      expect(cmd.contains('-10.10.15.254 '), isFalse);
    });

    test('respeta la interfaz y la red local indicadas', () {
      final cmd = AntenasService.comandoNetmap(
        redTunel: '10.10.20.0/24',
        redLocal: '192.168.1.0/24',
        interfaz: 'wg2',
      );
      expect(cmd, contains('in-interface=wg2'));
      expect(cmd, contains('dst-address=10.10.20.0-10.10.20.255'));
      expect(cmd, contains('to-addresses=192.168.1.0-192.168.1.255'));
    });

    test('alPrincipio=false omite place-before (lo usa el script generado)',
        () {
      final cmd = AntenasService.comandoNetmap(
        redTunel: '10.10.16.0/24',
        redLocal: '192.168.1.0/24',
        alPrincipio: false,
      );
      expect(cmd, isNotEmpty);
      expect(cmd.contains('place-before'), isFalse);
      expect(cmd, contains('action=netmap'));
      expect(cmd, endsWith('comment="StarkGo netmap"'));
    });

    test('devuelve vacío si alguna red no es IPv4', () {
      expect(
        AntenasService.comandoNetmap(redTunel: '10.10.16.0/24', redLocal: 'x'),
        isEmpty,
      );
    });
  });
}
