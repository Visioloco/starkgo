import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:path_provider/path_provider.dart';
import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' as pw;

// ─────────────────────────────────────────────────────────────────────────
// Límites de generación de vouchers (los usa la pantalla de Fichas y el PDF)
// ─────────────────────────────────────────────────────────────────────────

/// Máximo TOTAL de fichas que se pueden crear de una sola vez.
const int kMaxVouchersPorLote = 1000;

/// Máximo de fichas por CADA archivo PDF. Un lote grande (ej. 1000) se
/// reparte en varios PDFs de 100 fichas.
const int kMaxVouchersPorPdf = 100;

// ── Distribución del PDF: 40 fichas por hoja A4 ────────────────────────────
// El PDF arma una grilla de [kFichasPorFila] columnas × [kFilasPorHoja] filas
// = **40 pines por hoja** (para imprimir y cortar). Un bloque de 100 fichas
// ocupa 3 hojas (40 + 40 + 20).
const int kFichasPorFila = 5;
const int kFilasPorHoja = 8;
const int kFichasPorHoja = kFichasPorFila * kFilasPorHoja; // = 40

/// Alto de cada ficha y separación entre filas/columnas (en puntos PDF).
const double kAltoFichaPdf = 80;
const double kSeparacionFichasPdf = 5;

/// Reparte [items] en bloques de [tamano] elementos (el último bloque puede
/// quedar más corto). Sirve para partir un lote grande de vouchers en varios
/// PDFs. Lanza [ArgumentError] si [tamano] es <= 0.
List<List<T>> dividirEnBloques<T>(List<T> items, int tamano) {
  if (tamano <= 0) {
    throw ArgumentError.value(tamano, 'tamano', 'debe ser mayor que 0');
  }
  final bloques = <List<T>>[];
  for (int i = 0; i < items.length; i += tamano) {
    final fin = (i + tamano) > items.length ? items.length : i + tamano;
    bloques.add(items.sublist(i, fin));
  }
  return bloques;
}

/// Cuántos PDFs generará un lote de [cantidad] fichas (0 si no hay fichas).
int pdfsParaLote(int cantidad, {int porPdf = kMaxVouchersPorPdf}) {
  if (cantidad <= 0) return 0;
  if (porPdf <= 0) throw ArgumentError.value(porPdf, 'porPdf', 'debe ser mayor que 0');
  return (cantidad / porPdf).ceil();
}

// ─────────────────────────────────────────────────────────────────────────
// Modelo de un lote de fichas ya exportado a PDF
// ─────────────────────────────────────────────────────────────────────────
class PdfBatchRecord {
  final String id;
  final String fileName;
  final String filePath;
  final String perfil;
  final int cantidad;
  final DateTime fechaCreacion;

  PdfBatchRecord({
    required this.id,
    required this.fileName,
    required this.filePath,
    required this.perfil,
    required this.cantidad,
    required this.fechaCreacion,
  });

  Map<String, dynamic> toJson() => {
        'id': id,
        'fileName': fileName,
        'filePath': filePath,
        'perfil': perfil,
        'cantidad': cantidad,
        'fechaCreacion': fechaCreacion.toIso8601String(),
      };

  factory PdfBatchRecord.fromJson(Map<String, dynamic> json) => PdfBatchRecord(
        id: json['id'] as String,
        fileName: json['fileName'] as String,
        filePath: json['filePath'] as String,
        perfil: json['perfil'] as String,
        cantidad: json['cantidad'] as int,
        fechaCreacion: DateTime.parse(json['fechaCreacion'] as String),
      );
}

// ─────────────────────────────────────────────────────────────────────────
// "Base de datos" local (índice JSON) de los PDFs generados.
// Guarda los archivos físicos en el directorio de documentos de la app,
// dentro de la carpeta fichas_pdfs/, y un índice con los metadatos.
// ─────────────────────────────────────────────────────────────────────────
class FichasPdfStore {
  static const _carpeta = 'fichas_pdfs';
  static const _indice = 'indice.json';

  Future<Directory> _dir() async {
    final base = await getApplicationDocumentsDirectory();
    final dir = Directory('${base.path}/$_carpeta');
    if (!await dir.exists()) await dir.create(recursive: true);
    return dir;
  }

  Future<File> _indiceFile() async {
    final dir = await _dir();
    return File('${dir.path}/$_indice');
  }

  Future<List<PdfBatchRecord>> listar() async {
    final file = await _indiceFile();
    if (!await file.exists()) return [];
    try {
      final contenido = await file.readAsString();
      if (contenido.trim().isEmpty) return [];
      final lista = jsonDecode(contenido) as List;
      final registros = lista.map((e) => PdfBatchRecord.fromJson(e as Map<String, dynamic>)).toList();
      registros.sort((a, b) => b.fechaCreacion.compareTo(a.fechaCreacion));
      return registros;
    } catch (_) {
      return [];
    }
  }

  Future<void> _guardarIndice(List<PdfBatchRecord> registros) async {
    final file = await _indiceFile();
    await file.writeAsString(jsonEncode(registros.map((e) => e.toJson()).toList()));
  }

  /// Guarda los bytes del PDF en disco y agrega el registro al índice local.
  Future<PdfBatchRecord> guardar({
    required Uint8List bytes,
    required String perfil,
    required int cantidad,
  }) async {
    final dir = await _dir();
    final ahora = DateTime.now();
    final id = ahora.microsecondsSinceEpoch.toString();
    // Un lote grande se reparte en varios PDFs seguidos: si dos bloques caen
    // en el mismo segundo, el nombre se repetiría y uno pisaría al otro.
    // Por eso, si el archivo ya existe, se agrega un sufijo numérico.
    var nombreArchivo = 'fichas_${_sanear(perfil)}_${_marcaTiempo(ahora)}.pdf';
    var file = File('${dir.path}/$nombreArchivo');
    var intento = 1;
    while (await file.exists()) {
      nombreArchivo = 'fichas_${_sanear(perfil)}_${_marcaTiempo(ahora)}_$intento.pdf';
      file = File('${dir.path}/$nombreArchivo');
      intento++;
    }
    await file.writeAsBytes(bytes, flush: true);

    final registro = PdfBatchRecord(
      id: id,
      fileName: nombreArchivo,
      filePath: file.path,
      perfil: perfil,
      cantidad: cantidad,
      fechaCreacion: ahora,
    );

    final registros = await listar();
    registros.insert(0, registro);
    await _guardarIndice(registros);
    return registro;
  }

  Future<void> eliminar(String id) async {
    final registros = await listar();
    final registro = registros.firstWhere(
      (r) => r.id == id,
      orElse: () => throw Exception('Registro no encontrado'),
    );
    final file = File(registro.filePath);
    if (await file.exists()) await file.delete();
    registros.removeWhere((r) => r.id == id);
    await _guardarIndice(registros);
  }

  Future<Uint8List> leerBytes(PdfBatchRecord registro) async {
    final file = File(registro.filePath);
    if (!await file.exists()) {
      throw Exception('El archivo PDF ya no existe en este dispositivo');
    }
    return file.readAsBytes();
  }

  String _sanear(String texto) => texto.replaceAll(RegExp(r'[^a-zA-Z0-9_-]'), '_');

  String _marcaTiempo(DateTime dt) {
    String p(int n) => n.toString().padLeft(2, '0');
    return '${dt.year}${p(dt.month)}${p(dt.day)}_${p(dt.hour)}${p(dt.minute)}${p(dt.second)}';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Constructor del PDF profesional de fichas: solo los vouchers, listos
// para imprimir y cortar, cada uno con los datos de contacto al pie.
// ─────────────────────────────────────────────────────────────────────────
class FichasPdfBuilder {
  static Future<Uint8List> construir({
    required List<Map<String, String>> fichas, // [{'usuario': .., 'clave': ..}]
    required String perfil,
    String empresa = 'Servicio de Internet',
    String contacto = 'Ing. Fabian Cardenas · WA. +57 313 7756497',
    String? nota,
  }) async {
    final documento = pw.Document();
    final fecha = DateTime.now();

    final fuenteTitulo = pw.Font.helveticaBold();
    final fuenteTexto = pw.Font.helvetica();
    final fuenteCodigo = pw.Font.courierBold();

    const azul = PdfColor.fromInt(0xFF1A73E8);
    const verde = PdfColor.fromInt(0xFF00C6AE);
    const grisTexto = PdfColor.fromInt(0xFF64748B);
    const grisBorde = PdfColor.fromInt(0xFFE2E8F0);
    const oscuro = PdfColor.fromInt(0xFF0F172A);

    String fechaLegible(DateTime d) {
      const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
      String p(int n) => n.toString().padLeft(2, '0');
      return '${p(d.day)} ${meses[d.month - 1]} ${d.year} · ${p(d.hour)}:${p(d.minute)}';
    }

    /// Encabezado de cada hoja (compacto, para no robarle lugar a las fichas).
    pw.Widget encabezadoHoja(int pagina, int totalPaginas, int enEstaHoja) {
      return pw.Container(
        padding: const pw.EdgeInsets.only(bottom: 5),
        decoration: const pw.BoxDecoration(
          border: pw.Border(bottom: pw.BorderSide(color: grisBorde, width: 1)),
        ),
        child: pw.Row(
          mainAxisAlignment: pw.MainAxisAlignment.spaceBetween,
          crossAxisAlignment: pw.CrossAxisAlignment.end,
          children: [
            pw.Column(
              crossAxisAlignment: pw.CrossAxisAlignment.start,
              children: [
                pw.Text(empresa, style: pw.TextStyle(font: fuenteTitulo, fontSize: 12, color: oscuro)),
                pw.SizedBox(height: 1),
                pw.Text('Fichas de acceso WiFi · $enEstaHoja por hoja',
                    style: pw.TextStyle(font: fuenteTexto, fontSize: 7.5, color: grisTexto)),
              ],
            ),
            pw.Column(
              crossAxisAlignment: pw.CrossAxisAlignment.end,
              children: [
                pw.Text('Perfil: $perfil', style: pw.TextStyle(font: fuenteTitulo, fontSize: 8.5, color: azul)),
                pw.SizedBox(height: 1),
                pw.Text('${fechaLegible(fecha)} · ${fichas.length} ficha(s)',
                    style: pw.TextStyle(font: fuenteTexto, fontSize: 7.5, color: grisTexto)),
              ],
            ),
          ],
        ),
      );
    }

    /// Ficha individual: entra 40 veces por hoja (5 columnas × 8 filas).
    pw.Widget ticket(int numero, Map<String, String> ficha) {
      return pw.Expanded(
        child: pw.Container(
          height: kAltoFichaPdf,
          padding: const pw.EdgeInsets.symmetric(horizontal: 6, vertical: 5),
          decoration: pw.BoxDecoration(
            border: pw.Border.all(color: grisBorde, width: 0.8),
            borderRadius: pw.BorderRadius.circular(6),
          ),
          child: pw.Column(
            crossAxisAlignment: pw.CrossAxisAlignment.start,
            mainAxisAlignment: pw.MainAxisAlignment.spaceBetween,
            children: [
              pw.Row(
                mainAxisAlignment: pw.MainAxisAlignment.spaceBetween,
                children: [
                  pw.Text('WIFI', style: pw.TextStyle(font: fuenteTitulo, fontSize: 6.5, color: verde)),
                  pw.Text('N.º ${numero.toString().padLeft(3, '0')}',
                      style: pw.TextStyle(font: fuenteTexto, fontSize: 6, color: grisTexto)),
                ],
              ),
              pw.Column(
                crossAxisAlignment: pw.CrossAxisAlignment.start,
                children: [
                  pw.Text('USUARIO', style: pw.TextStyle(font: fuenteTexto, fontSize: 5.5, color: grisTexto)),
                  pw.Text(ficha['usuario'] ?? '', style: pw.TextStyle(font: fuenteCodigo, fontSize: 11, color: oscuro)),
                ],
              ),
              pw.Column(
                crossAxisAlignment: pw.CrossAxisAlignment.start,
                children: [
                  pw.Text('CLAVE', style: pw.TextStyle(font: fuenteTexto, fontSize: 5.5, color: grisTexto)),
                  pw.Text(ficha['clave'] ?? '', style: pw.TextStyle(font: fuenteCodigo, fontSize: 11, color: oscuro)),
                ],
              ),
              pw.Text(contacto, style: pw.TextStyle(font: fuenteTexto, fontSize: 5, color: grisTexto)),
            ],
          ),
        ),
      );
    }

    /// Una fila de la grilla: siempre [kFichasPorFila] celdas (las que sobran
    /// quedan vacías) para que todas las fichas salgan del mismo ancho.
    /// [desde] es el número global de la primera ficha de la fila (1-based).
    pw.Widget filaDeFichas(List<Map<String, String>> fila, int desde) {
      return pw.Row(
        crossAxisAlignment: pw.CrossAxisAlignment.start,
        children: [
          for (int i = 0; i < kFichasPorFila; i++) ...[
            if (i > 0) pw.SizedBox(width: kSeparacionFichasPdf),
            if (i < fila.length)
              ticket(desde + i, fila[i])
            else
              pw.Expanded(child: pw.SizedBox()),
          ],
        ],
      );
    }

    // ── Hojas del PDF: 40 pines por hoja (grilla de 5 × 8) ──────────────
    // Se pagina a mano (una pw.Page por cada 40 fichas) para garantizar la
    // grilla exacta: un bloque de 100 → 3 hojas (40 + 40 + 20).
    final hojas = dividirEnBloques(fichas, kFichasPorHoja);
    final totalPaginas = hojas.length;
    for (int p = 0; p < hojas.length; p++) {
      final grupo = hojas[p];
      final filas = dividirEnBloques(grupo, kFichasPorFila);
      final esUltima = p == hojas.length - 1;
      documento.addPage(
        pw.Page(
          pageFormat: PdfPageFormat.a4,
          margin: const pw.EdgeInsets.symmetric(horizontal: 24, vertical: 26),
          build: (context) => pw.Column(
            crossAxisAlignment: pw.CrossAxisAlignment.stretch,
            children: [
              encabezadoHoja(p + 1, totalPaginas, grupo.length),
              pw.SizedBox(height: 7),
              for (int f = 0; f < filas.length; f++) ...[
                if (f > 0) pw.SizedBox(height: kSeparacionFichasPdf),
                filaDeFichas(filas[f], p * kFichasPorHoja + f * kFichasPorFila + 1),
              ],
              if (esUltima && nota != null && nota.trim().isNotEmpty) ...[
                pw.SizedBox(height: 8),
                pw.Text('Nota: $nota', style: pw.TextStyle(font: fuenteTexto, fontSize: 7.5, color: grisTexto)),
              ],
              pw.Spacer(),
              pw.Align(
                alignment: pw.Alignment.centerRight,
                child: pw.Text('Página ${p + 1} de $totalPaginas',
                    style: pw.TextStyle(font: fuenteTexto, fontSize: 7, color: grisTexto)),
              ),
            ],
          ),
        ),
      );
    }

    return documento.save();
  }
}
