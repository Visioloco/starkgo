import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

// ══════════════════════════════════════════════════════════════
//  SoporteService — botón "pagué y no se me activó"
//
//  Lo usan las pantallas de membresía (activar / renovar) y la de
//  pago fallido o pendiente: si el cliente ya pagó y la membresía
//  NO se le activó (o no se le renovó), con un solo toque le
//  escribe al soporte por WhatsApp con el mensaje ya redactado,
//  para que no tenga que explicar todo desde cero.
//
//  El número vive aquí (uno solo para toda la app) para no
//  repetirlo en cada pantalla: es el mismo que usa el botón de
//  soporte del Home.
// ══════════════════════════════════════════════════════════════
class SoporteService {
  SoporteService._();

  /// WhatsApp de soporte (Ing. Fabián): internacional, sin '+' ni espacios.
  static const String numero = '573137756497';

  /// El mismo número, pero como se lee en pantalla (si WhatsApp no abre).
  static const String numeroVisible = '+57 313 775 6497';

  /// Nombre con el que saluda el mensaje automático.
  static const String nombre = 'Fabián';

  /// Color de marca de WhatsApp, para que el botón se reconozca al instante.
  static const Color whatsapp = Color(0xFF25D366);
  static const Color whatsappOscuro = Color(0xFF128C7E);

  /// Mensaje para pedir ayuda cuando el pago no activó la membresía.
  ///
  /// [correo] y [plan] son opcionales: si vienen con datos se agregan al
  /// final para que soporte encuentre la cuenta rápido; si vienen vacíos
  /// (o `null`) se omiten, así el mensaje nunca sale con líneas en blanco.
  static String mensajeProblemaPago({String? correo, String? plan}) {
    final buffer = StringBuffer(
      'Hola $nombre 👋, hice la renovación de mi membresía pero tengo '
      'problemas. ¿Me ayudas, por favor?',
    );

    final extras = <String>[
      if (correo != null && correo.trim().isNotEmpty) 'Correo: ${correo.trim()}',
      if (plan != null && plan.trim().isNotEmpty) 'Plan: ${plan.trim()}',
    ];
    if (extras.isNotEmpty) {
      buffer.write('\n\n${extras.join('\n')}');
    }
    return buffer.toString();
  }

  /// URL del chat de WhatsApp con [mensaje] ya escrito.
  static Uri urlWhatsApp(String mensaje) =>
      Uri.parse('https://wa.me/$numero?text=${Uri.encodeComponent(mensaje)}');

  /// Abre WhatsApp con [mensaje] ya escrito.
  ///
  /// Devuelve `true` si se pudo abrir. Si falla, avisa con un SnackBar
  /// (nunca deja al cliente sin respuesta al toque el botón).
  static Future<bool> abrirWhatsApp(BuildContext context, String mensaje) async {
    final uri = urlWhatsApp(mensaje);
    try {
      if (await canLaunchUrl(uri)) {
        await launchUrl(uri, mode: LaunchMode.externalApplication);
        return true;
      }
      // Algunos Android y la web devuelven `false` para wa.me aunque el
      // enlace sí funcione: lo intentamos igual antes de rendirnos.
      await launchUrl(uri, mode: LaunchMode.externalApplication);
      return true;
    } catch (_) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('No se pudo abrir WhatsApp.')),
        );
      }
      return false;
    }
  }
}
