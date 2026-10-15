import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/velocidad_utils.dart';

void main() {
  group('parseVelocidad', () {
    test('parte la velocidad en subida/bajada (orden de RouterOS)', () {
      final v = parseVelocidad('5M/10M');
      expect(v, isNotNull);
      expect(v!.subida, '5M');
      expect(v.bajada, '10M');
      expect(v.toString(), '5M/10M');
    });

    test('acepta k y decimales', () {
      expect(parseVelocidad('768k/2M'), const VelocidadCola('768k', '2M'));
      expect(parseVelocidad('1.5M/6M'), const VelocidadCola('1.5M', '6M'));
    });

    test('sin bajada usa la misma subida', () {
      expect(parseVelocidad('5M'), const VelocidadCola('5M', '5M'));
    });

    test('ignora lo que sobra después de la bajada', () {
      expect(parseVelocidad('5M/10M/2M'), const VelocidadCola('5M', '10M'));
    });

    test('limpia espacios alrededor', () {
      expect(parseVelocidad(' 5M / 10M '), const VelocidadCola('5M', '10M'));
    });

    test('devuelve null si no es una velocidad de RouterOS', () {
      // Esto es lo que hacía que los megas "no se aplicaran": el VPS recibía
      // "10 Megas", no lo podía parsear y la cola quedaba en 1M.
      expect(parseVelocidad('10 Megas'), isNull);
      expect(parseVelocidad('10'), isNotNull, reason: '10 = 10 bps, válido para RouterOS');
      expect(parseVelocidad(''), isNull);
      expect(parseVelocidad('   '), isNull);
      expect(parseVelocidad(null), isNull);
      expect(parseVelocidad('M5'), isNull);
      expect(parseVelocidad('5M/   '), const VelocidadCola('5M', '5M'));
      expect(parseVelocidad('5M/aa'), const VelocidadCola('5M', '5M'));
    });
  });

  group('rateValido', () {
    test('acepta el formato de RouterOS', () {
      for (final v in ['5M', '10M', '1.5M', '768k', '768K', '1G']) {
        expect(rateValido(v), v, reason: v);
      }
    });

    test('rechaza texto y valores vacíos', () {
      for (final v in ['', '  ', '10 Megas', 'M5', '5M/10M', '5 M', null]) {
        expect(rateValido(v), isNull, reason: '$v');
      }
    });
  });

  group('ipValida', () {
    test('acepta IPv4 y le quita la máscara', () {
      expect(ipValida('192.168.1.50'), '192.168.1.50');
      expect(ipValida(' 192.168.1.50 '), '192.168.1.50');
      expect(ipValida('10.10.15.20/32'), '10.10.15.20');
    });

    test('rechaza lo que no sirve para el target= de la Simple Queue', () {
      expect(ipValida(''), isNull);
      expect(ipValida(null), isNull);
      expect(ipValida('sin-ip'), isNull);
      expect(ipValida('192.168.1'), isNull);
      expect(ipValida('192.168.1.50 '), '192.168.1.50');
      expect(ipValida('http://192.168.1.50'), isNull);
    });
  });

  group('nombreCola', () {
    test('usa nombre + apellido en una sola línea', () {
      expect(nombreCola('Juan', 'Perez'), 'Juan Perez');
    });

    test('sin apellido no deja espacios colgando', () {
      // BUG que se corrigió: al CREAR el cliente el nombre salía "Juan "
      // (con espacio al final) y al EDITARLO salía "Juan": el router
      // encontraba dos colas distintas del mismo cliente.
      expect(nombreCola('Juan', ''), 'Juan');
      expect(nombreCola('Juan', null), 'Juan');
      expect(nombreCola(' Juan ', ''), 'Juan');
      expect(nombreCola('Juan', '  '), 'Juan');
    });

    test('colapsa los espacios dobles y los saltos de línea', () {
      expect(nombreCola('Juan  Carlos', 'Perez'), 'Juan Carlos Perez');
      expect(nombreCola('Juan\nPerez', ''), 'Juan Perez');
    });

    test('el nombre al crear y al editar da EXACTAMENTE lo mismo', () {
      // Mismo cliente, dos pantallas distintas de la app:
      const nombre = 'Ana';
      const apellido = 'Gomez';
      final alCrear = nombreCola('$nombre ', ' $apellido ');
      final alEditar = '${nombre.trim()} ${apellido.trim()}'.trim();
      expect(alCrear, alEditar);
    });
  });
}
