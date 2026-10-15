import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/foundation.dart';
import 'package:ftpconnect/ftpconnect.dart';

/// Sube y descarga los archivos del portal cautivo (carpeta `hotspot/` dentro
/// del router) usando FTP. RouterOS trae servidor FTP integrado; solo hay que
/// activarlo (ver instrucciones más abajo).
///
/// ⚠️ **Ruta del portal (importante):** en RouterOS la raíz del FTP es el disco
/// (`flash`), así que el portal vive en **`hotspot/login.html`** — que es lo que
/// Winbox muestra como `flash/hotspot/login.html`. Si se sube el archivo con el
/// prefijo `flash/` se crea una carpeta `flash` **dentro** de flash y el portal
/// queda **duplicado**.
///
/// Por eso acá:
///  · se **detecta** la carpeta real del portal (`hotspot` o `flash/hotspot`) y
///    se sube/lee siempre en ESA (verificando el `CWD`, no a ciegas), y
///  · `limpiarDuplicado()` borra la copia que haya quedado en la otra carpeta.
class HotspotFtpService {
  final String host;
  final String usuario;
  final String clave;
  final int puerto;

  HotspotFtpService({
    required this.host,
    required this.usuario,
    required this.clave,
    this.puerto = 21,
  });

  /// Páginas del portal que maneja la app.
  static const List<String> paginasPortal = [
    'login.html',
    'status.html',
    'logout.html',
    'errors.html',
  ];

  /// Nombres de logo posibles.
  static const List<String> logosPortal = ['logo.png', 'logo.jpg', 'logo.jpeg'];

  /// Carpeta real del portal en ESTE router, resuelta una vez por instancia.
  String? _base;

  FTPConnect _conectar() {
    return FTPConnect(
      host,
      user: usuario,
      pass: clave,
      port: puerto,
      timeout: 20,
    );
  }

  // ══════════════════════════════════════════════════════════════
  //  ¿Dónde está el portal en este router?
  // ══════════════════════════════════════════════════════════════

  /// Resuelve y **entra** a la carpeta real del portal:
  ///  · `hotspot` → la raíz del FTP es el disco (lo normal en RouterOS)
  ///  · `flash/hotspot` → la raíz del FTP está por encima del disco
  /// Queda cacheada en [_base]. Si no encuentra ninguna, falla con un mensaje
  /// claro (antes se subía a ciegas y el archivo terminaba en otro lado).
  Future<String> _entrarPortal(FTPConnect ftp) async {
    if (_base != null && await ftp.changeDirectory(_base)) return _base!;
    _base = null;
    for (final ruta in const ['hotspot', 'flash/hotspot']) {
      if (await ftp.changeDirectory(ruta)) {
        _base = ruta;
        debugPrint('[FTP] Portal del hotspot en "$ruta"');
        return ruta;
      }
      await _irARaiz(ftp);
    }
    throw Exception(
      'No encontré la carpeta del portal en el MikroTik (probé "hotspot" y '
      '"flash/hotspot"). Revisá que el hotspot esté creado y que el usuario '
      'tenga permiso sobre los archivos.',
    );
  }

  /// Se para en la RAÍZ del FTP (para usar rutas relativas desde ahí).
  Future<void> _irARaiz(FTPConnect ftp) async {
    if (await ftp.changeDirectory('/')) return;
    // Algunos servidores no aceptan "/": subimos con "..".
    for (var i = 0; i < 3; i++) {
      if (!await ftp.changeDirectory('..')) break;
    }
  }

  /// La carpeta "mala" (donde NO debe estar el portal) para la base detectada.
  String _carpetaDuplicada(String base) =>
      base == 'hotspot' ? 'flash/hotspot' : 'hotspot';

  /// Sube (sobrescribe) un archivo dentro de hotspot/. Úsalo tanto para
  /// el HTML (login.html) como para el logo (logo.png, logo.jpg, etc).
  Future<void> subirArchivo({
    required String nombreArchivo,
    required Uint8List contenido,
  }) async {
    final ftp = _conectar();
    File? temporal;
    try {
      await ftp.connect();
      await _entrarPortal(ftp);
      temporal = await _bytesATemporal(nombreArchivo, contenido);
      final ok = await ftp.uploadFile(temporal, sRemoteName: nombreArchivo);
      if (!ok) {
        throw Exception('El router rechazó la subida de "$nombreArchivo"');
      }
    } finally {
      if (temporal != null && await temporal.exists()) await temporal.delete();
      await ftp.disconnect();
    }
  }

  /// Sube varios archivos en una sola conexión (más rápido que uno por uno).
  Future<void> subirArchivos(Map<String, Uint8List> archivos) async {
    final ftp = _conectar();
    final temporales = <File>[];
    try {
      await ftp.connect();
      await _entrarPortal(ftp);
      for (final entrada in archivos.entries) {
        final temporal = await _bytesATemporal(entrada.key, entrada.value);
        temporales.add(temporal);
        final ok = await ftp.uploadFile(temporal, sRemoteName: entrada.key);
        if (!ok) {
          throw Exception('El router rechazó la subida de "${entrada.key}"');
        }
      }
    } finally {
      for (final t in temporales) {
        if (await t.exists()) await t.delete();
      }
      await ftp.disconnect();
    }
  }

  Future<List<String>> listarArchivosHotspot() async {
    final ftp = _conectar();
    try {
      await ftp.connect();
      await _entrarPortal(ftp);
      final lista = await ftp.listDirectoryContent();
      return lista.map((e) => e.name).where((n) => n != '.' && n != '..').toList();
    } finally {
      await ftp.disconnect();
    }
  }

  Future<Uint8List> descargarArchivo(String nombreArchivo) async {
    final ftp = _conectar();
    File? temporal;
    try {
      await ftp.connect();
      await _entrarPortal(ftp);
      final dir = await Directory.systemTemp.createTemp('hotspot_download');
      temporal = File('${dir.path}/$nombreArchivo');
      final ok = await ftp.downloadFile(nombreArchivo, temporal);
      if (!ok) throw Exception('No se pudo descargar "$nombreArchivo"');
      return await temporal.readAsBytes();
    } finally {
      if (temporal != null && await temporal.exists()) await temporal.delete();
      await ftp.disconnect();
    }
  }

  // ══════════════════════════════════════════════════════════════
  //  Duplicados (la copia que queda en la carpeta equivocada)
  // ══════════════════════════════════════════════════════════════

  /// Borra la copia DUPLICADA del portal: si el portal está en `hotspot/`,
  /// limpia lo que haya quedado en `flash/hotspot/` (y al revés). Devuelve las
  /// rutas borradas (lista vacía = no había duplicado).
  Future<List<String>> limpiarDuplicado() async {
    final borrados = <String>[];
    final ftp = _conectar();
    try {
      await ftp.connect();
      final buena = await _entrarPortal(ftp);
      final mala = _carpetaDuplicada(buena);
      await _irARaiz(ftp); // rutas relativas DESDE la raíz
      for (final f in [...paginasPortal, ...logosPortal]) {
        if (await ftp.deleteFile('$mala/$f')) borrados.add('$mala/$f');
      }
      // Carpetas vacías que quedaron de la copia mala.
      await ftp.deleteEmptyDirectory(mala);
      if (mala.startsWith('flash/')) await ftp.deleteEmptyDirectory('flash');
      if (borrados.isNotEmpty) {
        debugPrint('[FTP] Copia duplicada borrada: ${borrados.join(', ')}');
      }
      return borrados;
    } finally {
      await ftp.disconnect();
    }
  }

  /// Diagnóstico (para mostrar en la app): carpeta real del portal, archivos que
  /// tiene, qué hay en la raíz del FTP y si hay copia duplicada.
  Future<String> diagnosticar() async {
    final ftp = _conectar();
    try {
      await ftp.connect();
      final buena = await _entrarPortal(ftp);
      final archivos = (await ftp.listDirectoryContentOnlyNames())
          .where((n) => n != '.' && n != '..')
          .toList()
        ..sort();
      await _irARaiz(ftp);
      final raiz = (await ftp.listDirectoryContentOnlyNames())
          .where((n) => n != '.' && n != '..')
          .toList()
        ..sort();
      final mala = _carpetaDuplicada(buena);
      final hayDuplicado = raiz.contains(mala.split('/').first);
      return 'Portal en "$buena" (${archivos.length} archivos): '
          '${archivos.isEmpty ? '—' : archivos.join(', ')}\n'
          'Raíz del FTP: ${raiz.isEmpty ? '—' : raiz.join(', ')}\n'
          '${hayDuplicado ? '⚠️ Hay copia duplicada en "$mala" (se limpia al publicar)' : '✅ Sin copia duplicada'}';
    } finally {
      await ftp.disconnect();
    }
  }

  Future<File> _bytesATemporal(String nombre, Uint8List bytes) async {
    final dir = await Directory.systemTemp.createTemp('hotspot_upload');
    final file = File('${dir.path}/$nombre');
    await file.writeAsBytes(bytes);
    return file;
  }
}
