import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/pago_mensaje.dart';

void main() {
  group('formatearValorPago', () {
    test('pone los puntos de miles', () {
      expect(formatearValorPago('50000'), r'$50.000');
      expect(formatearValorPago('1000000'), r'$1.000.000');
      expect(formatearValorPago('500'), r'$500');
    });

    test('limpia lo que no sea número', () {
      expect(formatearValorPago(r'$ 50.000'), r'$50.000');
      expect(formatearValorPago('50000 pesos'), r'$50.000');
    });

    test('si no se entiende, devuelve lo que llegó', () {
      expect(formatearValorPago(''), r'$');
      expect(formatearValorPago('abc'), r'$abc');
    });
  });

  group('construirComprobantePago', () {
    String armar({String comentario = ''}) => construirComprobantePago(
          nombre: 'Jhon Forero',
          referencia: 'REF-123',
          fecha: '30/09/2026',
          valor: '50000',
          metodoPago: 'Efectivo',
          comentario: comentario,
        );

    test('arma el comprobante con todos los datos', () {
      final msg = armar();
      expect(msg, contains('Comprobante de Pago Recibido'));
      expect(msg, contains('Hola Jhon Forero'));
      expect(msg, contains('*Referencia:* REF-123'));
      expect(msg, contains('*Fecha:* 30/09/2026'));
      expect(msg, contains(r'*Valor:* $50.000'));
      expect(msg, contains('*Método:* Efectivo'));
      expect(msg, contains('Tu servicio está activo'));
    });

    test('SIN comentario no agrega ninguna nota', () {
      expect(armar(), isNot(contains('Nota:')));
      expect(armar(comentario: '   '), isNot(contains('Nota:')));
    });

    test('CON comentario lo agrega como Nota', () {
      final msg = armar(comentario: 'Pagó 2 meses juntos');
      expect(msg, contains('📝 *Nota:* Pagó 2 meses juntos'));
      // La nota va después del método y antes del agradecimiento.
      expect(msg.indexOf('*Método:*'), lessThan(msg.indexOf('*Nota:*')));
      expect(msg.indexOf('*Nota:*'), lessThan(msg.indexOf('Gracias por tu pago')));
    });

    test('recorta los espacios del comentario', () {
      expect(armar(comentario: '  quedó al día  '), contains('📝 *Nota:* quedó al día'));
    });

    test('ignora el texto por defecto "Sin comentario" de Firestore', () {
      expect(armar(comentario: 'Sin comentario'), isNot(contains('Nota:')));
      expect(armar(comentario: 'sin comentario'), isNot(contains('Nota:')));
    });
  });
}
