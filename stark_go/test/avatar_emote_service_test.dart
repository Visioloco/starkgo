import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/avatar_emote_service.dart';

void main() {
  group('AvatarEmoteService · catálogo', () {
    test('no hay emotes repetidos ni nombres vacíos', () {
      final vistos = <String>{};
      for (final item in AvatarEmoteService.catalogo) {
        expect(item.emoji.trim(), isNotEmpty);
        expect(item.nombre.trim(), isNotEmpty);
        expect(
          vistos.add(item.emoji),
          isTrue,
          reason: 'emote repetido: ${item.emoji}',
        );
      }
      expect(AvatarEmoteService.catalogo.length, greaterThanOrEqualTo(12));
    });

    test('todos los emotes del catálogo se aceptan tal cual', () {
      for (final item in AvatarEmoteService.catalogo) {
        expect(AvatarEmoteService.normalizar(item.emoji), item.emoji);
      }
    });
  });

  group('AvatarEmoteService.normalizar', () {
    test('acepta el emote aunque venga con espacios', () {
      expect(AvatarEmoteService.normalizar('  🦊 '), '🦊');
    });

    test('vacío, nulo o basura ⇒ sin emote (se pinta la inicial)', () {
      expect(AvatarEmoteService.normalizar(null), '');
      expect(AvatarEmoteService.normalizar(''), '');
      expect(AvatarEmoteService.normalizar('   '), '');
      expect(AvatarEmoteService.normalizar('no-existe'), '');
      expect(AvatarEmoteService.normalizar(123), '');
      // Es un emoji válido, pero no está en el catálogo: no se pinta.
      expect(AvatarEmoteService.normalizar('😀'), '');
    });
  });

  group('AvatarEmoteService · estado en memoria (lo que pinta el drawer)', () {
    final servicio = AvatarEmoteService.instance;

    setUp(servicio.limpiar);
    tearDown(servicio.limpiar);

    test('aplicarDesde lee user/{uid}.avatarEmote', () {
      servicio.aplicarDesde({AvatarEmoteService.kCampo: '🐺'});
      expect(servicio.emote, '🐺');
      expect(servicio.tieneEmote, isTrue);
    });

    test('aplicarDesde ignora un valor que no está en el catálogo', () {
      servicio.aplicarDesde({AvatarEmoteService.kCampo: '🐺'});
      servicio.aplicarDesde({AvatarEmoteService.kCampo: 'basura'});
      expect(servicio.emote, '');
      expect(servicio.tieneEmote, isFalse);
    });

    test('avisa a los listeners sólo cuando el emote cambia', () {
      var avisos = 0;
      void listener() => avisos++;
      servicio.addListener(listener);

      servicio.aplicarDesde({AvatarEmoteService.kCampo: '🦉'});
      servicio.aplicarDesde({AvatarEmoteService.kCampo: '🦉'});
      expect(avisos, 1);

      servicio.limpiar();
      servicio.limpiar();
      expect(avisos, 2);

      servicio.removeListener(listener);
    });

    test('guardar sin uid no toca Firestore y devuelve false', () async {
      expect(await servicio.guardar(uid: '', emote: '🦊'), isFalse);
      expect(servicio.emote, '');
    });
  });
}
