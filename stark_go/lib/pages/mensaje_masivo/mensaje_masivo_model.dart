import 'package:flutter/material.dart';

import '/flutter_flow/flutter_flow_util.dart';
import 'mensaje_masivo_widget.dart' show MensajeMasivoWidget;

// ══════════════════════════════════════════════════════════════════════════════
// MODEL – MensajeMasivoWidget
// ══════════════════════════════════════════════════════════════════════════════
// Patrón FlutterFlow: un ChangeNotifier por página que mantiene el estado local,
// los controladores de texto y el foco. La lógica real (lectura de Firestore y
// el envío por Evolution API) vive en `MensajeMasivoService`.
// ══════════════════════════════════════════════════════════════════════════════

class MensajeMasivoModel extends FlutterFlowModel<MensajeMasivoWidget> {
  /// Estado del TextField donde el operador escribe el mensaje a difundir.
  FocusNode? mensajeFocusNode;
  TextEditingController? mensajeController;
  String? Function(BuildContext, String?)? mensajeControllerValidator;

  @override
  void initState(BuildContext context) {
    mensajeFocusNode = FocusNode();
    mensajeController = TextEditingController();
  }

  @override
  void dispose() {
    mensajeFocusNode?.dispose();
    mensajeController?.dispose();
  }
}
