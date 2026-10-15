import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/mensaje_masivo_service.dart';

void main() {
  group('esDestinatario (a quién le llega el masivo)', () {
    test('sólo los clientes ACTIVOS reciben el mensaje masivo', () {
      expect(MensajeMasivoService.esDestinatario('activo'), isTrue);
    });

    test('el que está en MORA no recibe masivos', () {
      expect(MensajeMasivoService.esDestinatario('mora'), isFalse);
    });

    test('el INACTIVO tampoco: está totalmente suspendido (sin mensajes)', () {
      // Un cliente 'inactivo' queda sin servicio, sin portal de pago y sin
      // avisos: no debe recibir ni el masivo ni los recordatorios del VPS.
      expect(MensajeMasivoService.esDestinatario('inactivo'), isFalse);
    });

    test('tolera espacios y mayúsculas', () {
      expect(MensajeMasivoService.esDestinatario(' Activo '), isTrue);
      expect(MensajeMasivoService.esDestinatario('ACTIVO'), isTrue);
      expect(MensajeMasivoService.esDestinatario('inactivo'), isFalse);
    });

    test('sin estado (null o vacío) NO se le escribe a nadie', () {
      expect(MensajeMasivoService.esDestinatario(null), isFalse);
      expect(MensajeMasivoService.esDestinatario(''), isFalse);
      expect(MensajeMasivoService.esDestinatario('   '), isFalse);
    });

    test('estados desconocidos (pausado, activo2…) quedan fuera', () {
      expect(MensajeMasivoService.esDestinatario('pausado'), isFalse);
      expect(MensajeMasivoService.esDestinatario('activo2'), isFalse);
    });
  });

  group('normalizarNumero', () {
    String? norm(dynamic numero, [String codigoPais = '+57']) =>
        MensajeMasivoService.normalizarNumero(numero, codigoPais);

    test('quita espacios, guiones y paréntesis y antepone el código de país', () {
      expect(norm('(300) 123-4567'), '573001234567');
      expect(norm('300 123 4567'), '573001234567');
      expect(norm('300-123-4567'), '573001234567');
    });

    test('saca el 0 inicial (así lo escribe la gente)', () {
      expect(norm('03001234567'), '573001234567');
    });

    test('si ya trae el código de país no lo repite', () {
      expect(norm('573001234567'), '573001234567');
      // Un número con prefijo internacional explícito queda igual.
      expect(norm('+573001234567'), '573001234567');
    });

    test('usa el código del país del cliente (no siempre +57)', () {
      expect(norm('3001234567', '+52'), '523001234567');
      expect(norm('3001234567', ''), '573001234567', reason: 'vacío = +57');
    });

    test('acepta el número guardado como entero', () {
      expect(norm(3001234567), '573001234567');
    });

    test('devuelve null si el número no sirve para WhatsApp', () {
      expect(norm(null), isNull);
      expect(norm(''), isNull);
      expect(norm('   '), isNull);
      expect(norm('abc'), isNull);
      expect(norm('123456'), isNull, reason: 'quedaría en 8 dígitos');
    });
  });

  group('ConfigEvolution', () {
    test('se considera conectada con open/connected y no con close/disconnected',
        () {
      ConfigEvolution cfg(String status) => ConfigEvolution(
            serverUrl: 'http://vps:8080',
            instanceName: 'starkgo',
            apiKey: 'k',
            status: status,
          );
      expect(cfg('open').pareceConectada, isTrue);
      expect(cfg('connected').pareceConectada, isTrue);
      expect(cfg('close').pareceConectada, isFalse);
      expect(cfg('disconnected').pareceConectada, isFalse);
    });
  });

  group('EstadoMasivo', () {
    test('arranca inactivo y sin progreso', () {
      final e = EstadoMasivo();
      expect(e.fase, FaseMasivo.inactivo);
      expect(e.progreso, 0);
      expect(e.procesados, 0);
      expect(e.enCurso, isFalse);
      expect(e.terminado, isFalse);
    });

    test('progreso cuenta enviados + fallidos + omitidos sobre el total', () {
      final e = EstadoMasivo(total: 4, enviados: 1, fallidos: 1, omitidos: 1);
      expect(e.procesados, 2, reason: 'los omitidos no se intentan');
      expect(e.progreso, closeTo(0.75, 0.0001));
    });

    test('progreso nunca se pasa de 1.0', () {
      final e = EstadoMasivo(total: 2, enviados: 3);
      expect(e.progreso, 1.0);
    });

    test('enCurso mientras prepara/envía y terminado al cerrar', () {
      final e = EstadoMasivo();
      e.fase = FaseMasivo.preparando;
      expect(e.enCurso, isTrue);
      expect(e.terminado, isFalse);
      e.fase = FaseMasivo.enviando;
      expect(e.enCurso, isTrue);
      for (final f in [FaseMasivo.completado, FaseMasivo.cancelado, FaseMasivo.error]) {
        e.fase = f;
        expect(e.enCurso, isFalse);
        expect(e.terminado, isTrue, reason: '$f');
      }
    });

    test('reiniciar deja todo en cero', () {
      final e = EstadoMasivo(
        fase: FaseMasivo.completado,
        total: 5,
        enviados: 3,
        fallidos: 1,
        omitidos: 1,
        actual: 'Juan',
        error: 'x',
        iniciadoEn: DateTime(2026, 10, 4),
      );
      e.reiniciar();
      expect(e.fase, FaseMasivo.inactivo);
      expect(e.total, 0);
      expect(e.enviados, 0);
      expect(e.fallidos, 0);
      expect(e.omitidos, 0);
      expect(e.actual, isNull);
      expect(e.error, isNull);
      expect(e.iniciadoEn, isNull);
    });
  });

  group('EstadoMasivoNotifier', () {
    test('avisar() publica aunque el estado se mute in-place', () {
      // El estado es SIEMPRE el mismo objeto (se muta por dentro) y
      // `notifyListeners()` es protegido: por eso existe `avisar()`.
      final n = EstadoMasivoNotifier();
      var avisos = 0;
      n.addListener(() => avisos++);

      n.value.enviados = 1;
      expect(avisos, 0, reason: 'mutar el objeto no avisa solo');
      n.avisar();
      expect(avisos, 1);
      expect(n.value.enviados, 1, reason: 'sigue siendo el mismo objeto');
    });
  });

  group('DestinatarioMasivo', () {
    test('guarda el número normalizado y el crudo por separado', () {
      const d = DestinatarioMasivo(
        docId: 'abc',
        nombre: 'Juan Perez',
        telefono: '573001234567',
        telefonoLocal: '300 123 4567',
        valido: true,
      );
      expect(d.valido, isTrue);
      expect(d.telefono, '573001234567');
      expect(d.telefonoLocal, '300 123 4567');
    });
  });
}
