import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/pages/splash/splash_widget.dart';

// El splash reproduce `assets/videos/splash.mp4` mientras la app restaura la
// sesión. En `flutter test` no hay Firebase ni decodificador de video, así que
// lo que se comprueba es que:
//   · el respaldo (gradiente + logo + barra + textos) se dibuja,
//   · el arranque no se queda colgado: completa el respiro y sale,
//   · no queda ninguna excepción suelta.
void main() {
  testWidgets('Splash: respaldo visual, barra de avance y marca', (tester) async {
    await tester.pumpWidget(const MaterialApp(home: SplashWidget()));
    await tester.pump(const Duration(milliseconds: 120));

    expect(tester.takeException(), isNull);
    expect(find.text('StarkGo'), findsOneWidget);
    expect(find.text('PANEL DE GESTIÓN'), findsOneWidget);
    expect(find.byKey(const Key('splash_progreso')), findsOneWidget);
    expect(find.byKey(const Key('splash_salida')), findsOneWidget);

    // Dejar correr el arranque completo para que no queden temporizadores.
    for (var i = 0; i < 60; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(tester.takeException(), isNull);
  });

  testWidgets('Splash sin Firebase: completa el arranque y se desvanece',
      (tester) async {
    await tester.pumpWidget(const MaterialApp(home: SplashWidget()));

    // 6 s de reloj simulado: alcanza para el margen del video, el respiro de
    // 2,4 s sin video y el desvanecido de salida.
    for (var i = 0; i < 60; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }

    expect(tester.takeException(), isNull);
    final salida =
        tester.widget<AnimatedOpacity>(find.byKey(const Key('splash_salida')));
    expect(salida.opacity, 0, reason: 'el splash debe haberse desvanecido');
  });
}
