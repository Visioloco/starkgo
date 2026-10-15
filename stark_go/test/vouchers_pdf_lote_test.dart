import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/pdf_fichas_service.dart';

// Reglas del lote de vouchers (plan "Solo Vouchers"):
//   · se pueden crear hasta kMaxVouchersPorLote (1000) fichas de una vez;
//   · cada archivo PDF agrupa como máximo kMaxVouchersPorPdf (100) fichas.
// Por eso un lote de 1000 se reparte en 10 PDFs de 100.
void main() {
  group('Límites de vouchers', () {
    test('los topes son 1000 por lote y 100 por PDF', () {
      expect(kMaxVouchersPorLote, 1000);
      expect(kMaxVouchersPorPdf, 100);
    });
  });

  group('pdfsParaLote', () {
    test('sin fichas no hay PDFs', () {
      expect(pdfsParaLote(0), 0);
      expect(pdfsParaLote(-5), 0);
    });

    test('hasta 100 fichas cabe todo en 1 PDF', () {
      expect(pdfsParaLote(1), 1);
      expect(pdfsParaLote(100), 1);
    });

    test('101 fichas ya necesitan 2 PDFs', () {
      expect(pdfsParaLote(101), 2);
      expect(pdfsParaLote(200), 2);
    });

    test('el lote máximo (1000) sale en 10 PDFs de 100', () {
      expect(pdfsParaLote(1000), 10);
      expect(pdfsParaLote(kMaxVouchersPorLote), 10);
    });

    test('un tope por PDF inválido se rechaza', () {
      expect(() => pdfsParaLote(10, porPdf: 0), throwsArgumentError);
    });
  });

  group('dividirEnBloques', () {
    test('un lote vacío no genera bloques', () {
      expect(dividirEnBloques<String>([], 100), isEmpty);
    });

    test('1000 códigos → 10 bloques de 100', () {
      final codigos = List.generate(1000, (i) => 'cod$i');
      final bloques = dividirEnBloques(codigos, kMaxVouchersPorPdf);
      expect(bloques.length, 10);
      for (final b in bloques) {
        expect(b.length, kMaxVouchersPorPdf);
      }
      // No se pierde ni se repite ningún código.
      expect(bloques.expand((b) => b).toList(), codigos);
    });

    test('el último bloque queda corto cuando no es múltiplo', () {
      final bloques = dividirEnBloques(List.generate(250, (i) => i), 100);
      expect(bloques.map((b) => b.length).toList(), [100, 100, 50]);
      expect(bloques.last.last, 249);
    });

    test('un tamaño de bloque inválido se rechaza', () {
      expect(() => dividirEnBloques([1, 2, 3], 0), throwsArgumentError);
    });
  });

  // ── PDF: 40 pines por hoja A4 ────────────────────────────────────────────
  group('PDF de fichas — 40 por hoja', () {
    test('la grilla es 5 columnas × 8 filas = 40 por hoja', () {
      expect(kFichasPorFila, 5);
      expect(kFilasPorHoja, 8);
      expect(kFichasPorHoja, 40);
    });

    /// Cuenta las páginas del PDF (cada hoja lleva su propio objeto /Page).
    int paginas(Uint8List bytes) {
      final texto = String.fromCharCodes(bytes);
      return RegExp(r'/Type\s*/Page(?![s])').allMatches(texto).length;
    }

    Future<Uint8List> pdfDe(int cantidad) {
      final fichas = List.generate(
        cantidad,
        (i) => {'usuario': 'pin${i + 1}', 'clave': 'pin${i + 1}'},
      );
      return FichasPdfBuilder.construir(fichas: fichas, perfil: '1hora');
    }

    test('40 fichas entran en 1 hoja', () async {
      expect(paginas(await pdfDe(40)), 1);
    });

    test('41 fichas necesitan 2 hojas', () async {
      expect(paginas(await pdfDe(41)), 2);
    });

    test('80 fichas → 2 hojas y 100 → 3 hojas', () async {
      expect(paginas(await pdfDe(80)), 2);
      expect(paginas(await pdfDe(100)), 3);
    });

    test('una sola ficha sigue saliendo en 1 hoja', () async {
      expect(paginas(await pdfDe(1)), 1);
    });
  });
}
