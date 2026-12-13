import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:stark_go/services/mikrotik_panel_service.dart';

// ══════════════════════════════════════════════════════════════
//  Panel MikroTik — lógica pura (sin router, sin red, sin Firestore)
//
//  Cubre lo que el panel muestra y lo que decide avisar:
//    · parsers de RouterOS (uptime, bytes, Mbps, textos)
//    · `/system/resource/print` → gauges de RAM/CPU
//    · EvaluadorAntenas: cuándo avisar (y cuándo NO, para no spamear)
//    · PanelSnapshot: conteos y muestra de red segura
// ══════════════════════════════════════════════════════════════

void main() {
  group('Parsers de RouterOS', () {
    test('durationDesdeUptime entiende el formato de RouterOS', () {
      expect(
        durationDesdeUptime('1w2d3h4m5s'),
        const Duration(days: 9, hours: 3, minutes: 4, seconds: 5),
      );
      // RouterOS omite las partes en cero.
      expect(durationDesdeUptime('3h20m'), const Duration(hours: 3, minutes: 20));
      expect(durationDesdeUptime('45s'), const Duration(seconds: 45));
      expect(durationDesdeUptime('2d'), const Duration(days: 2));
      expect(durationDesdeUptime(''), Duration.zero);
      expect(durationDesdeUptime('sin datos'), Duration.zero);
    });

    test('textoDeDuracion acorta el uptime para la UI', () {
      expect(textoDeDuracion(Duration.zero), '0s');
      expect(textoDeDuracion(const Duration(seconds: 8)), '8s');
      expect(textoDeDuracion(const Duration(minutes: 12, seconds: 5)), '12m 5s');
      expect(
        textoDeDuracion(const Duration(days: 3, hours: 4, minutes: 12)),
        '3d 4h',
      );
      // Pasada la semana ya no se muestran las horas.
      expect(textoDeDuracion(const Duration(days: 8, hours: 5)), '8d');
    });

    test('bytesDesdeTexto tolera ".0", espacios y basura', () {
      expect(bytesDesdeTexto('1048576'), 1048576);
      expect(bytesDesdeTexto('1048576.0'), 1048576);
      expect(bytesDesdeTexto(' 2048 '), 2048);
      expect(bytesDesdeTexto(''), 0);
      expect(bytesDesdeTexto('n/a'), 0);
    });

    test('mbpsDesdeDelta calcula y no explota si el contador baja', () {
      // 1.250.000 bytes en 1 s = 10 Mbps.
      expect(
        mbpsDesdeDelta(0, 1250000, const Duration(seconds: 1)),
        closeTo(10, 0.001),
      );
      // El router se reinició (el contador bajó): 0, no un número absurdo.
      expect(mbpsDesdeDelta(9000000, 1000, const Duration(seconds: 1)), 0);
      // Sin tiempo transcurrido no hay tasa.
      expect(mbpsDesdeDelta(0, 999999, Duration.zero), 0);
      expect(mbpsDesdeDelta(-1, 999999, const Duration(seconds: 1)), 0);
    });

    test('textoDeBytes y textoDeMbps formatean para los gauges', () {
      expect(textoDeBytes(512), '512 B');
      expect(textoDeBytes(1536), '1.50 KB');
      expect(textoDeBytes(1024 * 1024 * 1024), '1.00 GB');
      expect(textoDeMbps(87.42), '87.4');
      expect(textoDeMbps(120), '120');
      expect(textoDeMbps(1500), '1.5k');
    });
  });

  group('MikrotikRecursos', () {
    test('desdeMap lee /system/resource/print', () {
      final r = MikrotikRecursos.desdeMap({
        'cpu-load': '23',
        'free-memory': '104857600', // 100 MB
        'total-memory': '268435456', // 256 MB
        'free-hdd-space': '52428800',
        'total-hdd-space': '134217728',
        'uptime': '2d3h',
        'version': '7.14.3 (stable)',
        'board-name': 'RB750Gr3',
        'architecture-name': 'mmips',
        'cpu-count': '4',
        'cpu-frequency': '880',
      });

      expect(r.cpuLoad, 23);
      expect(r.cpuPct, closeTo(0.23, 1e-9));
      expect(r.ramTotal, 268435456);
      expect(r.ramUsada, 268435456 - 104857600);
      expect(r.ramPct, closeTo((268435456 - 104857600) / 268435456, 1e-9));
      expect(r.hddLibre, 52428800);
      expect(r.hddTotal, 134217728);
      expect(r.uptime, const Duration(days: 2, hours: 3));
      expect(r.version, '7.14.3 (stable)');
      expect(r.board, 'RB750Gr3');
      expect(r.arquitectura, 'mmips');
      expect(r.cpuCuenta, 4);
      expect(r.cpuFrecuencia, 880);
    });

    test('vacío y valores raros no rompen los gauges', () {
      expect(MikrotikRecursos.vacio.ramPct, 0);
      expect(MikrotikRecursos.vacio.cpuPct, 0);
      expect(MikrotikRecursos.vacio.ramUsada, 0);

      // total-memory 0 → no se divide por cero.
      final sinRam = MikrotikRecursos.desdeMap({
        'free-memory': '999',
        'total-memory': '0',
      });
      expect(sinRam.ramPct, 0);
      expect(sinRam.ramUsada, 0);

      // CPU fuera de rango se recorta a 0…1.
      expect(MikrotikRecursos.desdeMap({'cpu-load': '-5'}).cpuPct, 0);
      expect(MikrotikRecursos.desdeMap({'cpu-load': '180'}).cpuPct, 1);
    });
  });

  group('EvaluadorAntenas', () {
    /// Lectura vista por el router (lease DHCP o tabla inalámbrica).
    LecturaAntena antena({
      String id = 'ant-1',
      String nombre = 'Antena Norte',
      String ip = '10.10.15.20',
      bool presente = true,
      Duration? uptime,
    }) =>
        LecturaAntena(
          id: id,
          nombre: nombre,
          ip: ip,
          presente: presente,
          // Ahora hay que decir de dónde salió la lectura: solo las
          // confirmadas (`dhcp`/`wifi`/`ping`) sirven para declarar caídas.
          origen: presente ? 'dhcp' : 'ping',
          uptimeEquipo: uptime,
        );

    /// Lectura SIN CONFIRMAR: el MikroTik no contestó ni las tablas ni el
    /// ping (túnel caído, socket muerto, API saturada).
    LecturaAntena sinConfirmar({String ip = '10.10.15.20'}) => LecturaAntena(
          id: 'ant-1',
          nombre: 'Antena Norte',
          ip: ip,
          presente: false,
        );

    /// Simula una caída sostenida: [ciclos] lecturas seguidas sin ver la
    /// antena, una cada [paso]. Devuelve TODAS las alertas del tramo.
    List<AlertaAntena> caidaSostenida(
      EvaluadorAntenas ev,
      DateTime desde, {
      int ciclos = 8,
      Duration paso = const Duration(seconds: 10),
      bool permitirAvisos = true,
    }) {
      final alertas = <AlertaAntena>[];
      for (var i = 1; i <= ciclos; i++) {
        final r = ev.evaluar(
          [antena(presente: false)],
          ahora: desde.add(paso * i),
          permitirAvisos: permitirAvisos,
        );
        alertas.addAll(r.alertas);
      }
      return alertas;
    }

    test('el primer ciclo NO avisa (si no, al abrir el panel saltan 20 avisos)',
        () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      final r =
          ev.evaluar([antena(uptime: const Duration(hours: 1))], ahora: t0);

      expect(r.estados.single.tipo, EstadoAntenaTipo.enLinea);
      expect(r.estados.single.nombre, 'Antena Norte');
      expect(r.alertas, isEmpty);
    });

    test('un solo ciclo perdido NO avisa ni cambia el estado', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena()], ahora: t0);

      // El bug original: 2 s después el router no la veía y ya saltaba
      // "antena desconectada". Ahora se espera confirmación.
      final r = ev.evaluar(
        [antena(presente: false)],
        ahora: t0.add(const Duration(seconds: 2)),
      );
      expect(r.estados.single.tipo, EstadoAntenaTipo.enLinea);
      expect(r.estados.single.desde, t0);
      expect(r.alertas, isEmpty);
    });

    test('una lectura sin confirmar no cambia el estado ni avisa nunca', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena()], ahora: t0);

      // Dos minutos de túnel/API caídos: el router no ve nada de nadie.
      for (var s = 2; s <= 120; s += 2) {
        final r =
            ev.evaluar([sinConfirmar()], ahora: t0.add(Duration(seconds: s)));
        expect(r.estados.single.tipo, EstadoAntenaTipo.enLinea);
        expect(r.alertas, isEmpty);
      }

      // Al volver la lectura buena sigue en línea y no hay avisos de rebote.
      final ok =
          ev.evaluar([antena()], ahora: t0.add(const Duration(minutes: 3)));
      expect(ok.estados.single.tipo, EstadoAntenaTipo.enLinea);
      expect(ok.alertas, isEmpty);
    });

    test('confirma la caída (3 fallos + gracia) y avisa una sola vez', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena()], ahora: t0);

      // 30 s de fallos seguidos: hay 3 lecturas sin verla pero la gracia
      // (30 s desde el primer fallo) todavía no se cumplió → sigue EN LÍNEA
      // y no hay ningún aviso.
      expect(caidaSostenida(ev, t0, ciclos: 3), isEmpty);

      // Ahora sí: 4 fallos y 30 s desde el primer fallo → APAGADA + un aviso.
      final r4 = ev.evaluar(
        [antena(presente: false)],
        ahora: t0.add(const Duration(seconds: 40)),
      );
      expect(r4.estados.single.tipo, EstadoAntenaTipo.apagada);
      expect(r4.alertas.single.tipo, 'apagada');
      expect(r4.alertas.single.esProblema, isTrue);
      expect(r4.alertas.single.texto, contains('dejó de responder'));
      // "desde" es el primer fallo, no el momento de la confirmación.
      expect(r4.estados.single.desde, t0.add(const Duration(seconds: 10)));

      // Sigue apagada: el aviso NO se repite ciclo a ciclo.
      final resto = caidaSostenida(
        ev,
        t0.add(const Duration(seconds: 40)),
        ciclos: 6,
      );
      expect(resto, isEmpty);

      // Vuelve → aviso "encendida", una sola vez.
      final ok =
          ev.evaluar([antena()], ahora: t0.add(const Duration(minutes: 3)));
      expect(ok.estados.single.tipo, EstadoAntenaTipo.enLinea);
      expect(ok.alertas.single.tipo, 'encendida');
      expect(ok.alertas.single.esProblema, isFalse);
      final ok2 =
          ev.evaluar([antena()], ahora: t0.add(const Duration(minutes: 4)));
      expect(ok2.alertas, isEmpty);
    });

    test('sin permiso de avisos evalúa pero no notifica (y no pierde el aviso)',
        () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena()], ahora: t0);

      // El panel sigue pintando, pero el ciclo no puede notificar (túnel o
      // API caídos): ni un aviso en 80 s de caída real.
      expect(caidaSostenida(ev, t0, permitirAvisos: false), isEmpty);

      // Cuando la lectura vuelve a ser confiable, el aviso pendiente sale:
      // la caída no se pierde por haber estado en silencio.
      final r = ev.evaluar(
        [antena(presente: false)],
        ahora: t0.add(const Duration(seconds: 90)),
      );
      expect(r.estados.single.tipo, EstadoAntenaTipo.apagada);
      expect(r.alertas.single.tipo, 'apagada');
    });

    test('el enfriamiento evita el spam si la antena flapea', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena()], ahora: t0);

      // Primera caída sostenida: se avisa (una sola vez).
      final caida1 = caidaSostenida(ev, t0);
      expect(caida1.single.tipo, 'apagada');

      // Vuelve: se avisa el regreso.
      var t = t0.add(const Duration(seconds: 90));
      final vuelve = ev.evaluar([antena()], ahora: t);
      expect(vuelve.alertas.single.tipo, 'encendida');

      // Se vuelve a caer al minuto y medio: dentro del enfriamiento (10 min)
      // no se repite — una antena inestable no debe avisar cada minuto.
      t = t.add(const Duration(seconds: 90));
      expect(caidaSostenida(ev, t), isEmpty);

      // Regresa: tampoco hay "volvió", porque nunca avisamos esa caída.
      t = t.add(const Duration(seconds: 90));
      expect(ev.evaluar([antena()], ahora: t).alertas, isEmpty);
    });

    test('avisa "reiniciada" cuando el uptime del equipo baja', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena(uptime: const Duration(hours: 1))], ahora: t0);

      // Bajó a 3 minutos: el equipo se reinició aunque siga respondiendo.
      final r = ev.evaluar(
        [antena(uptime: const Duration(minutes: 3))],
        ahora: t0.add(const Duration(seconds: 2)),
      );
      expect(r.estados.single.tipo, EstadoAntenaTipo.reiniciada);
      expect(r.estados.single.tipo.esAlarma, isTrue);
      expect(r.alertas.single.tipo, 'reiniciada');
      expect(r.alertas.single.texto, contains('se reinició'));
    });

    test('un uptime que sube normal no se toma como reinicio', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena(uptime: const Duration(hours: 1))], ahora: t0);
      final r = ev.evaluar(
        [antena(uptime: const Duration(hours: 1, seconds: 2))],
        ahora: t0.add(const Duration(seconds: 2)),
      );
      expect(r.estados.single.tipo, EstadoAntenaTipo.enLinea);
      expect(r.alertas, isEmpty);
    });

    test('mantiene la fecha "desde" mientras el estado no cambie', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena()], ahora: t0);
      final r = ev.evaluar([antena()], ahora: t0.add(const Duration(minutes: 5)));
      expect(r.estados.single.desde, t0);
      expect(r.alertas, isEmpty);
    });

    test('olvida las antenas que se borraron (no avisa de fantasmas)', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena()], ahora: t0);

      // El usuario borra la antena: el ciclo siguiente no la trae.
      ev.evaluar(
        [antena(id: 'ant-2', nombre: 'Otra', ip: '10.10.15.30')],
        ahora: t0.add(const Duration(seconds: 2)),
      );

      // Vuelve a aparecer sin datos: como no la conocíamos no hay aviso y
      // tampoco se inventa una caída (no hay historial con el que comparar).
      final r = ev.evaluar(
        [antena(presente: false)],
        ahora: t0.add(const Duration(seconds: 4)),
      );
      expect(r.estados.single.tipo, EstadoAntenaTipo.sinDatos);
      expect(r.alertas, isEmpty);
    });

    test('NO avisa de una IP de relleno que nunca apareció en el MikroTik', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);

      // Caso real: el cliente se crea con una IP de relleno (no existe en la
      // red, o es de otro segmento) solo para no dejar el campo vacío. Antes,
      // a los ~30 s el panel la daba por APAGADA y avisaba; ahora se queda en
      // SIN DATOS y no notifica nada por más tiempo que pase.
      final alertas = <AlertaAntena>[];
      for (var s = 0; s <= 600; s += 10) {
        final r = ev.evaluar(
          [antena(presente: false)],
          ahora: t0.add(Duration(seconds: s)),
        );
        alertas.addAll(r.alertas);
        expect(r.estados.single.tipo, EstadoAntenaTipo.sinDatos);
      }
      expect(alertas, isEmpty);

      // Y se explica en el panel por qué no hay datos.
      final ultimo = ev.evaluar(
        [antena(presente: false)],
        ahora: t0.add(const Duration(minutes: 11)),
      );
      expect(ultimo.estados.single.detalle, contains('IP de relleno'));
    });

    test('una antena que se vio una vez sí queda vigilada (avisa su caída)',
        () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);

      // Basta un ciclo en línea (lease DHCP) para que la IP quede asociada a
      // la antena: desde ahí ya se confirman sus caídas con normalidad.
      expect(ev.evaluar([antena()], ahora: t0).estados.single.tipo,
          EstadoAntenaTipo.enLinea);
      expect(caidaSostenida(ev, t0).single.tipo, 'apagada');
    });

    test('dos antenas con la misma IP de relleno no se mezclan ni avisan', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      final alertas = <AlertaAntena>[];

      // Tres clientes cargados con la misma IP (10.10.15.99). Antes la clave
      // del evaluador era la IP, así que compartían memoria y el panel
      // saltaba de "en línea" a "desconectada" sin que pasara nada.
      for (var i = 0; i < 20; i++) {
        final r = ev.evaluar(
          [
            antena(id: 'ant-1', nombre: 'Cliente A', ip: '10.10.15.99'),
            antena(
                id: 'ant-2',
                nombre: 'Cliente B',
                ip: '10.10.15.99',
                presente: false),
            antena(
                id: 'ant-3',
                nombre: 'Cliente C',
                ip: '10.10.15.99',
                presente: false),
          ],
          ahora: t0.add(Duration(seconds: i * 10)),
        );
        alertas.addAll(r.alertas);
        // La que el router ve sigue en línea; las otras dos, sin datos.
        expect(r.estados[0].tipo, EstadoAntenaTipo.enLinea);
        expect(r.estados[1].tipo, EstadoAntenaTipo.sinDatos);
        expect(r.estados[2].tipo, EstadoAntenaTipo.sinDatos);
      }
      expect(alertas, isEmpty);
    });

    test('reiniciar() borra la memoria entre routers', () {
      final ev = EvaluadorAntenas();
      final t0 = DateTime(2026, 11, 9, 10);
      ev.evaluar([antena()], ahora: t0);
      ev.reiniciar();
      final r = ev.evaluar([antena(presente: false)], ahora: t0);
      expect(r.alertas, isEmpty);
    });
  });

  group('PanelSnapshot', () {
    test('sin muestra la red es cero y cuenta los estados', () {
      final ahora = DateTime(2026, 11, 9, 12);
      final snap = PanelSnapshot(
        cuando: ahora,
        wan: 'ether1',
        conectado: true,
        host: '10.50.50.7',
        antenas: [
          EstadoAntena(
            id: '1',
            nombre: 'A',
            ip: '10.10.15.2',
            tipo: EstadoAntenaTipo.enLinea,
            desde: ahora,
          ),
          EstadoAntena(
            id: '2',
            nombre: 'B',
            ip: '10.10.15.3',
            tipo: EstadoAntenaTipo.apagada,
            desde: ahora,
          ),
          EstadoAntena(
            id: '3',
            nombre: 'C',
            ip: '10.10.15.4',
            tipo: EstadoAntenaTipo.reiniciada,
            desde: ahora,
          ),
        ],
      );

      // Todavía no hay 2 lecturas: el panel no puede mostrar NaN.
      expect(snap.red.rxMbps, 0);
      expect(snap.red.txMbps, 0);
      expect(snap.red.cuando, ahora);
      expect(snap.antenasEnLinea, 1);
      expect(snap.antenasApagadas, 1);
      expect(snap.antenasReiniciadas, 1);
      expect(snap.wan, 'ether1');
      expect(snap.conectado, isTrue);
    });

    test('semáforo: sin internet es CRÍTICO y cuenta clientes caídos', () {
      final ahora = DateTime(2026, 12, 10, 12);
      final snap = PanelSnapshot(
        cuando: ahora,
        enlaces: [
          EstadoEnlace(
            nombre: 'ether1',
            tipo: EstadoEnlaceTipo.caida,
            desde: ahora,
            hayInternet: false,
          ),
        ],
        clientes: [
          EstadoCliente(
            id: 'c1',
            nombre: 'Juan',
            ip: '10.10.15.20',
            tipo: EstadoClienteTipo.desconectado,
            desde: ahora.subtract(const Duration(minutes: 5)),
          ),
          EstadoCliente(
            id: 'c2',
            nombre: 'Ana',
            ip: '10.10.15.21',
            tipo: EstadoClienteTipo.conectado,
            desde: ahora,
          ),
          EstadoCliente(
            id: 'c3',
            nombre: 'Luis',
            ip: '',
            tipo: EstadoClienteTipo.sinDatos,
            desde: ahora,
          ),
        ],
      );

      expect(snap.wanCaida, isTrue);
      expect(snap.hayInternet, isFalse);
      expect(snap.salud, 'critico');
      expect(snap.clientesConectados, 1);
      expect(snap.clientesDesconectados, 1);
      expect(snap.resumenServicio, contains('SIN INTERNET'));
      expect(snap.clientesCaidos.single.nombre, 'Juan');
    });

    test('semáforo: una antena caída deja el servicio DEGRADADO', () {
      final ahora = DateTime(2026, 12, 10, 12);
      final snap = PanelSnapshot(
        cuando: ahora,
        enlaces: [
          EstadoEnlace(
            nombre: 'ether1',
            tipo: EstadoEnlaceTipo.enLinea,
            desde: ahora,
            hayInternet: true,
          ),
        ],
        antenas: [
          EstadoAntena(
            id: 'a1',
            nombre: 'A',
            ip: '10.10.15.2',
            tipo: EstadoAntenaTipo.enLinea,
            desde: ahora,
          ),
          EstadoAntena(
            id: 'a2',
            nombre: 'B',
            ip: '10.10.15.3',
            tipo: EstadoAntenaTipo.apagada,
            desde: ahora,
          ),
        ],
      );

      expect(snap.wanCaida, isFalse);
      expect(snap.hayInternet, isTrue);
      expect(snap.salud, 'degradado');
      expect(snap.resumenServicio, contains('1 antena'));
    });

    test('semáforo: todo en línea es OK', () {
      final ahora = DateTime(2026, 12, 10, 12);
      final snap = PanelSnapshot(
        cuando: ahora,
        enlaces: [
          EstadoEnlace(
            nombre: 'pppoe-out1',
            tipo: EstadoEnlaceTipo.enLinea,
            desde: ahora,
            hayInternet: true,
          ),
        ],
        antenas: [
          EstadoAntena(
            id: 'a1',
            nombre: 'A',
            ip: '10.10.15.2',
            tipo: EstadoAntenaTipo.enLinea,
            desde: ahora,
          ),
        ],
        clientes: [
          EstadoCliente(
            id: 'c1',
            nombre: 'Juan',
            ip: '10.10.15.20',
            tipo: EstadoClienteTipo.conectado,
            desde: ahora,
          ),
        ],
      );

      expect(snap.salud, 'ok');
      expect(snap.resumenServicio, 'Todo el servicio está en línea');
      expect(snap.enlace?.nombre, 'pppoe-out1');
    });
  });

  group('EstadoAntenaTipo / AlertaAntena', () {
    test('etiquetas de estado y cuáles son alarma', () {
      expect(EstadoAntenaTipo.enLinea.etiqueta, 'EN LÍNEA');
      expect(EstadoAntenaTipo.apagada.etiqueta, 'APAGADA');
      expect(EstadoAntenaTipo.reiniciada.etiqueta, 'REINICIADA');
      expect(EstadoAntenaTipo.sinDatos.etiqueta, 'SIN DATOS');

      expect(EstadoAntenaTipo.enLinea.esAlarma, isFalse);
      expect(EstadoAntenaTipo.sinDatos.esAlarma, isFalse);
      expect(EstadoAntenaTipo.apagada.esAlarma, isTrue);
      expect(EstadoAntenaTipo.reiniciada.esAlarma, isTrue);
    });

    test('aMapa()/desdeMapa() conservan los datos (lo que va a Firestore)', () {
      final a = AlertaAntena(
        cuando: DateTime(2026, 11, 9, 8, 30),
        tipo: 'apagada',
        nombre: 'Antena Norte',
        ip: '10.10.15.20',
        texto: 'dejó de responder',
      );

      final mapa = a.aMapa();
      expect(mapa['tipo'], 'apagada');
      expect(mapa['nombre'], 'Antena Norte');
      expect(mapa['ip'], '10.10.15.20');
      expect(mapa['ts'], isA<Timestamp>());

      final b = AlertaAntena.desdeMapa(mapa);
      expect(b.tipo, 'apagada');
      expect(b.nombre, 'Antena Norte');
      expect(b.ip, '10.10.15.20');
      expect(b.texto, 'dejó de responder');
      expect(b.cuando, a.cuando);
      expect(b.esProblema, isTrue);
      expect(b.emoji, '🔴');

      // Aviso informativo: no es problema.
      final ok = AlertaAntena.desdeMapa({'tipo': 'encendida'});
      expect(ok.esProblema, isFalse);
      expect(ok.emoji, '🟢');
    });
  });

  group('EvaluadorEnlaces', () {
    LecturaEnlace wan({bool? activa = true, bool? internet = true}) =>
        LecturaEnlace(nombre: 'ether1', activa: activa, hayInternet: internet);

    test('un enlace que nunca se vio arriba no avisa nunca', () {
      // El caso clásico: abrís el panel con el router apagado o recién
      // reiniciado. No puede llover "sin internet" sin haberlo visto arriba.
      final ev = EvaluadorEnlaces();
      final t0 = DateTime(2026, 12, 10, 9);
      var estado = EstadoEnlaceTipo.enLinea;

      for (var i = 0; i < 300; i++) {
        final r = ev.evaluar(
          [wan(activa: false, internet: false)],
          ahora: t0.add(Duration(seconds: 2 * i)),
        );
        expect(r.alertas, isEmpty);
        estado = r.estados.single.tipo;
      }
      expect(estado, EstadoEnlaceTipo.sinDatos);
    });

    test('el internet se cae: avisa UNA vez y marca la WAN caída', () {
      final ev = EvaluadorEnlaces();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([wan()], ahora: t0);

      var avisos = 0;
      var estado = EstadoEnlaceTipo.sinDatos;
      for (var i = 1; i <= 120; i++) {
        final r = ev.evaluar(
          [wan(activa: false, internet: false)],
          ahora: t0.add(Duration(seconds: 2 * i)),
        );
        avisos += r.alertas.length;
        for (final a in r.alertas) {
          expect(a.tipo, 'wan_caida');
          expect(a.emoji, '🌐');
          expect(a.esProblema, isTrue);
          expect(a.esCritico, isTrue);
        }
        estado = r.estados.single.tipo;
      }
      expect(avisos, 1);
      expect(estado, EstadoEnlaceTipo.caida);
    });

    test('cuando vuelve avisa la recuperación y queda EN LÍNEA', () {
      final ev = EvaluadorEnlaces();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([wan()], ahora: t0);
      for (var i = 1; i <= 30; i++) {
        ev.evaluar([wan(activa: false, internet: false)],
            ahora: t0.add(Duration(seconds: 2 * i)));
      }

      final r = ev.evaluar([wan()], ahora: t0.add(const Duration(minutes: 2)));
      expect(r.alertas.single.tipo, 'wan_recuperada');
      expect(r.alertas.single.emoji, '✅');
      expect(r.estados.single.tipo, EstadoEnlaceTipo.enLinea);

      // Y no repite el aviso en los ciclos siguientes.
      final r2 = ev.evaluar([wan()], ahora: t0.add(const Duration(minutes: 3)));
      expect(r2.alertas, isEmpty);
    });

    test('sin dato (no se pudo preguntar) NO se declara caída', () {
      final ev = EvaluadorEnlaces();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([wan()], ahora: t0);

      for (var i = 1; i <= 200; i++) {
        final r = ev.evaluar(
          [wan(activa: null, internet: null)],
          ahora: t0.add(Duration(seconds: 2 * i)),
        );
        expect(r.alertas, isEmpty);
        expect(r.estados.single.tipo, EstadoEnlaceTipo.enLinea);
      }
    });

    test('interfaz arriba pero sin salida a internet también es caída', () {
      final ev = EvaluadorEnlaces();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([wan()], ahora: t0);

      var avisos = 0;
      for (var i = 1; i <= 30; i++) {
        final r = ev.evaluar(
          [wan(activa: true, internet: false)],
          ahora: t0.add(Duration(seconds: 2 * i)),
        );
        avisos += r.alertas.length;
      }
      expect(avisos, 1);
    });

    test('con permitirAvisos=false marca la caída pero no notifica', () {
      // Pasa cuando una lectura crítica del ciclo falló: el estado se puede
      // pintar, pero no se manda notificación (evita falsos avisos).
      final ev = EvaluadorEnlaces();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([wan()], ahora: t0);

      ResultadoEnlaces r = ev.evaluar([wan()], ahora: t0);
      for (var i = 1; i <= 30; i++) {
        r = ev.evaluar(
          [wan(activa: false, internet: false)],
          ahora: t0.add(Duration(seconds: 2 * i)),
          permitirAvisos: false,
        );
        expect(r.alertas, isEmpty);
      }
      expect(r.estados.single.tipo, EstadoEnlaceTipo.caida);
    });

    test('resumen legible del enlace', () {
      final ok = EstadoEnlace(
        nombre: 'ether1',
        tipo: EstadoEnlaceTipo.enLinea,
        desde: DateTime(2026),
        hayInternet: true,
      );
      expect(ok.resumen, 'ether1 · internet OK');

      final sinInternet = EstadoEnlace(
        nombre: 'ether1',
        tipo: EstadoEnlaceTipo.caida,
        desde: DateTime(2026),
        hayInternet: false,
      );
      expect(sinInternet.resumen, 'ether1 · sin internet');
    });
  });

  group('tituloNotificacion', () {
    test('cada tipo de aviso tiene un título legible en el teléfono', () {
      AlertaAntena a(String tipo, {String nombre = 'Antena Norte'}) =>
          AlertaAntena(
            cuando: DateTime(2026, 12, 10, 9),
            tipo: tipo,
            nombre: nombre,
            ip: '10.10.15.20',
            texto: '',
          );

      expect(tituloNotificacion(a('wan_caida', nombre: 'ether1')),
          '🌐 SIN INTERNET');
      expect(tituloNotificacion(a('wan_recuperada', nombre: 'ether1')),
          '✅ Internet restablecido');
      expect(tituloNotificacion(a('cliente_caido', nombre: 'Juan Pérez')),
          '📴 Juan Pérez sin conexión');
      expect(tituloNotificacion(a('cliente_restablecido', nombre: 'Juan Pérez')),
          '📶 Juan Pérez reconectado');
      expect(tituloNotificacion(a('apagada')), '🔴 Antena Norte apagada');
      expect(tituloNotificacion(a('encendida')), '🟢 Antena Norte encendida');
      expect(tituloNotificacion(a('reiniciada')), '🔄 Antena Norte reiniciada');
      expect(tituloNotificacion(a('router_reiniciado', nombre: 'MikroTik')),
          '🛠️ MikroTik reiniciado');
    });
  });

  group('EvaluadorClientes', () {
    LecturaCliente cliente({
      String id = 'cli-1',
      String nombre = 'Juan Pérez',
      String ip = '10.10.15.30',
      bool presente = true,
      String origen = 'ppp',
    }) =>
        LecturaCliente(
          id: id,
          nombre: nombre,
          ip: ip,
          presente: presente,
          origen: origen,
          detalle: presente ? 'sesión PPPoE activa' : 'sin sesión PPPoE',
        );

    test('un cliente que nunca se vio conectado no avisa nada', () {
      // Clientes cargados con IP equivocada / servicio nuevo / datos viejos:
      // no pueden generar "se desconectó" sin haberlo visto online antes.
      final ev = EvaluadorClientes();
      final t0 = DateTime(2026, 12, 10, 9);
      var estado = EstadoClienteTipo.conectado;

      for (var i = 0; i < 150; i++) {
        final r = ev.evaluar(
          [cliente(presente: false)],
          ahora: t0.add(Duration(seconds: 2 * i)),
        );
        expect(r.alertas, isEmpty);
        estado = r.estados.single.tipo;
      }
      expect(estado, EstadoClienteTipo.sinDatos);
    });

    test('si se desconecta de verdad avisa UNA vez', () {
      final ev = EvaluadorClientes();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([cliente()], ahora: t0); // se lo vio conectado

      var avisos = 0;
      var estado = EstadoClienteTipo.conectado;
      for (var i = 1; i <= 150; i++) {
        final r = ev.evaluar(
          [cliente(presente: false)],
          ahora: t0.add(Duration(seconds: 2 * i)),
        );
        avisos += r.alertas.length;
        for (final a in r.alertas) {
          expect(a.tipo, 'cliente_caido');
          expect(a.emoji, '📴');
          expect(a.nombre, 'Juan Pérez');
          expect(a.ip, '10.10.15.30');
          expect(a.esProblema, isTrue);
          expect(a.esCritico, isFalse);
        }
        estado = r.estados.single.tipo;
      }
      expect(avisos, 1);
      expect(estado, EstadoClienteTipo.desconectado);
    });

    test('cuando vuelve avisa la reconexión una sola vez', () {
      final ev = EvaluadorClientes();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([cliente()], ahora: t0);
      for (var i = 1; i <= 60; i++) {
        ev.evaluar([cliente(presente: false)],
            ahora: t0.add(Duration(seconds: 2 * i)));
      }

      final r = ev.evaluar([cliente()], ahora: t0.add(const Duration(minutes: 3)));
      expect(r.alertas.single.tipo, 'cliente_restablecido');
      expect(r.alertas.single.emoji, '📶');
      expect(r.estados.single.tipo, EstadoClienteTipo.conectado);

      final r2 = ev.evaluar([cliente()], ahora: t0.add(const Duration(minutes: 4)));
      expect(r2.alertas, isEmpty);
    });

    test('una lectura sin confirmar no cambia el estado ni avisa', () {
      final ev = EvaluadorClientes();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([cliente()], ahora: t0);

      for (var i = 1; i <= 200; i++) {
        final r = ev.evaluar(
          [cliente(presente: false, origen: 'ninguno')],
          ahora: t0.add(Duration(seconds: 2 * i)),
        );
        expect(r.alertas, isEmpty);
        expect(r.estados.single.tipo, EstadoClienteTipo.conectado);
      }
    });

    test('con la WAN caída no se avisa cliente por cliente', () {
      // Si no hay internet, los clientes caen como consecuencia: ya se avisó
      // la WAN y 40 notificaciones más serían spam.
      final ev = EvaluadorClientes();
      final t0 = DateTime(2026, 12, 10, 9);
      ev.evaluar([cliente()], ahora: t0);

      ResultadoClientes r = ev.evaluar([cliente()], ahora: t0);
      for (var i = 1; i <= 100; i++) {
        r = ev.evaluar(
          [cliente(presente: false)],
          ahora: t0.add(Duration(seconds: 2 * i)),
          permitirAvisos: false,
        );
        expect(r.alertas, isEmpty);
      }
      expect(r.estados.single.tipo, EstadoClienteTipo.desconectado);
    });

    test('etiquetas de estado del cliente', () {
      expect(EstadoClienteTipo.conectado.etiqueta, 'CONECTADO');
      expect(EstadoClienteTipo.desconectado.etiqueta, 'DESCONECTADO');
      expect(EstadoClienteTipo.sinDatos.etiqueta, 'SIN DATOS');
      expect(EstadoClienteTipo.desconectado.esAlarma, isTrue);
      expect(EstadoClienteTipo.conectado.esAlarma, isFalse);
      expect(EstadoClienteTipo.sinDatos.esAlarma, isFalse);
    });
  });
}

