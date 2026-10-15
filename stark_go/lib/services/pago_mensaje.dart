// ══════════════════════════════════════════════════════════════
//  pago_mensaje.dart — Comprobante de pago para WhatsApp
//
//  Está aparte de la pantalla "Registrar pago" para poder testearlo sin
//  Firebase ni red (ver `test/pago_mensaje_test.dart`).
// ══════════════════════════════════════════════════════════════

/// Formatea el valor como `$1.234` (puntos de miles).
String formatearValorPago(String valor) {
  try {
    final int v = int.parse(valor.replaceAll(RegExp(r'[^\d]'), ''));
    return '\$${v.toString().replaceAllMapped(RegExp(r'(\d{1,3})(?=(?:\d{3})+(?!\d))'), (m) => '${m[1]}.')}';
  } catch (_) {
    return '\$$valor';
  }
}

/// Arma el comprobante que se le manda al cliente por WhatsApp al registrar
/// un pago.
///
/// [comentario] es el campo "COMENTARIO (OPCIONAL)" de la pantalla: si tiene
/// algo, se agrega como una nota en el comprobante. Se ignora cuando está
/// vacío o cuando es el texto genérico `Sin comentario` (el default que se
/// guarda en Firestore).
String construirComprobantePago({
  required String nombre,
  required String referencia,
  required String fecha,
  required String valor,
  required String metodoPago,
  String comentario = '',
}) {
  final nota = comentario.trim();
  final lineaNota = (nota.isEmpty || nota.toLowerCase() == 'sin comentario')
      ? ''
      : '\n📝 *Nota:* $nota\n';
  return '📄 *Comprobante de Pago Recibido*\n\n'
      'Hola $nombre 👋, hemos registrado tu pago exitosamente ✅\n\n'
      '🧾 *Referencia:* $referencia\n📅 *Fecha:* $fecha\n'
      '💰 *Valor:* ${formatearValorPago(valor)}\n💳 *Método:* $metodoPago\n'
      '$lineaNota'
      '\n🙏 ¡Gracias por tu pago! Tu servicio está activo.\nBendiciones 🌟';
}
