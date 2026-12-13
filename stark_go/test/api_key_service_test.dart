import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/api_key_service.dart';

void main() {
  // uid real de Firebase (28 caracteres alfanuméricos).
  const uid = 'k2Xq9Lm4Tz1Rb7Vc3Nd8Hs6Jp0Wa5Ye2';
  const otroUid = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY';

  group('ApiKeyService.claveParaUid', () {
    test('el MISMO uid devuelve SIEMPRE la misma clave', () {
      final a = ApiKeyService.claveParaUid(uid);
      final b = ApiKeyService.claveParaUid(uid);

      expect(a, b, reason: 'la clave se deriva del uid, no de la hora');
      // 100 iteraciones más: ninguna puede cambiar (regresión del bug de
      // `sg_xxx_<hora>`, que daba una clave nueva en cada visita).
      for (var i = 0; i < 100; i++) {
        expect(ApiKeyService.claveParaUid(uid), a);
      }
    });

    test('uids distintos devuelven claves distintas', () {
      expect(
        ApiKeyService.claveParaUid(uid),
        isNot(ApiKeyService.claveParaUid(otroUid)),
      );
    });

    test('tiene el formato sg_<8 del uid>_<6 caracteres>', () {
      final clave = ApiKeyService.claveParaUid(uid);

      expect(clave, startsWith('sg_${uid.substring(0, 8)}_'));
      expect(clave.length, 'sg_'.length + 8 + 1 + 6);
      expect(ApiKeyService.esClaveValida(clave), isTrue);
    });

    test('sin sesión (uid vacío) no genera clave', () {
      expect(ApiKeyService.claveParaUid(''), isEmpty);
      expect(ApiKeyService.claveParaUid('   '), isEmpty);
      expect(ApiKeyService.esClaveValida(''), isFalse);
    });

    test('uid corto o con espacios no rompe la clave', () {
      final corta = ApiKeyService.claveParaUid('abc');
      expect(corta, startsWith('sg_abc_'));
      expect(ApiKeyService.esClaveValida(corta), isTrue);

      // Los espacios sobrantes no cambian la clave (se recorta el uid).
      expect(ApiKeyService.claveParaUid('  $uid  '),
          ApiKeyService.claveParaUid(uid));
    });

    test('rechaza claves con formato inválido', () {
      expect(ApiKeyService.esClaveValida('clave-invalida'), isFalse);
      expect(ApiKeyService.esClaveValida('sg_abc'), isFalse);
      expect(ApiKeyService.esClaveValida('otro_123456'), isFalse);
    });
  });
}
