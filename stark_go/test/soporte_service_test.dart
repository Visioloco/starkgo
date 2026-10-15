import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/soporte_service.dart';

void main() {
  group('SoporteService.mensajeProblemaPago', () {
    test('saluda a Fabián y pide ayuda cuando el pago no activó', () {
      final m = SoporteService.mensajeProblemaPago();
      expect(m, contains('Hola Fabián'));
      expect(m, contains('hice la renovación de mi membresía pero tengo problemas'));
      expect(m, contains('¿Me ayudas, por favor?'));
    });

    test('agrega correo y plan cuando vienen con datos', () {
      final m = SoporteService.mensajeProblemaPago(
        correo: 'cliente@correo.com',
        plan: '1 Mes',
      );
      expect(m, contains('Correo: cliente@correo.com'));
      expect(m, contains('Plan: 1 Mes'));
    });

    test('no agrega líneas vacías si los datos vienen en blanco', () {
      final m = SoporteService.mensajeProblemaPago(correo: '   ', plan: '');
      expect(m, isNot(contains('Correo:')));
      expect(m, isNot(contains('Plan:')));
      expect(m.split('\n').length, 1);
      expect(m.trim(), m);
    });

    test('recorta los espacios de los datos', () {
      final m = SoporteService.mensajeProblemaPago(
        correo: '  a@b.co  ',
        plan: ' 3 Meses ',
      );
      expect(m, contains('Correo: a@b.co'));
      expect(m, contains('Plan: 3 Meses'));
    });

    test('deja los datos al final, después del saludo', () {
      final m = SoporteService.mensajeProblemaPago(
        correo: 'a@b.co',
        plan: '1 Mes',
      );
      expect(m.indexOf('Hola Fabián'), lessThan(m.indexOf('Correo: a@b.co')));
      expect(m.indexOf('Correo: a@b.co'), lessThan(m.indexOf('Plan: 1 Mes')));
    });
  });

  group('SoporteService.urlWhatsApp', () {
    test('apunta al WhatsApp de soporte', () {
      expect(SoporteService.numero, '573137756497');
      final uri = SoporteService.urlWhatsApp('Hola');
      expect(uri.scheme, 'https');
      expect(uri.host, 'wa.me');
      expect(uri.path, '/${SoporteService.numero}');
    });

    test('lleva el mensaje ya escrito (y se vuelve a leer igual)', () {
      const mensaje = 'Hola Fabián 👋, hice la renovación pero tengo problemas.';
      final uri = SoporteService.urlWhatsApp(mensaje);
      expect(uri.queryParameters['text'], mensaje);
    });

    test('el texto va escapado: no quedan espacios crudos en la URL', () {
      final url =
          SoporteService.urlWhatsApp('Hola, tengo problemas').toString();
      expect(url, startsWith('https://wa.me/573137756497?text='));
      expect(url.contains(' '), isFalse);
      expect(url, contains('Hola%2C%20tengo%20problemas'));
    });

    test('el mensaje real viaja completo en la URL', () {
      final mensaje = SoporteService.mensajeProblemaPago(
        correo: 'cliente@correo.com',
        plan: '1 Mes',
      );
      final uri = SoporteService.urlWhatsApp(mensaje);
      expect(uri.queryParameters['text'], mensaje);
      expect(uri.queryParameters['text'], contains('Correo: cliente@correo.com'));
    });
  });
}
