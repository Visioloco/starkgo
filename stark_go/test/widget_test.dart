// Test de arranque de la app.
//
// El "counter smoke test" que genera FlutterFlow no aplica: StarkGo NO tiene
// contador. Acá se comprueba que la app se construye y se documenta que el
// arranque real necesita Firebase (Auth/Firestore) inicializado, algo que el
// ambiente de `flutter test` no tiene (no hay proyecto Firebase) y que antes
// hacía fallar el test por un motivo que NO es un bug de la app.

import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/main.dart';

void main() {
  testWidgets('MyApp se construye (sin Firebase el primer frame no puede arrancar)',
      (WidgetTester tester) async {
    await tester.pumpWidget(MyApp());

    // Al primer frame la app escucha `authenticatedUserStream` (FirebaseAuth)
    // y, sin `Firebase.initializeApp()`, se lanza [core/no-app]. Se exige que
    // el fallo sea EXACTAMENTE ese y no otro (así el test avisa si algún día
    // cambia el arranque).
    final error = tester.takeException();
    expect(error, isNotNull, reason: 'sin Firebase el arranque debe fallar');
    expect(error.toString(), contains('No Firebase App'));
  });
}
