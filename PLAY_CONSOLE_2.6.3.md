# Play Console — versión 2.6.3 (versionCode 38)

## Datos del build

| Dato | Valor |
|---|---|
| `versionName` | **2.6.3** |
| `versionCode` | **38** (el anterior compilado es 36 / 2.6.1; el 37 nunca se compiló) |
| Archivo | `stark_go/build/app/outputs/bundle/release/StarkGo-2.6.3-38.aab` |
| Copia original | `stark_go/build/app/outputs/bundle/release/app-release.aab` (idéntica) |
| Tamaño | 65.038.855 bytes (~62,0 MB) |
| SHA-256 del archivo | `2F326F6F92FA8B65D0E59128C1F14F7321A1A018F358FF18D1A7D4F20B9A82E3` |
| Compilado | 09/11/2026 13:58 (local) · log en `_build_2.6.3.txt` |
| package | `com.starkgo.net.cardenCode` |
| versionCode/versionName en el manifiesto | `38` / `2.6.3` (verificado en `merged_manifests\release`) |
| minSdk / targetSdk | 24 / **36** |
| Firma | keystore `starkgo` (alias `starkgo`), `C:\Users\FABI\starkgo\keystore.jks` · `jarsigner -verify` → **jar verified** |
| SHA-256 del certificado | `BA:82:6A:2F:38:F6:A1:EB:50:37:52:F3:E1:ED:3D:E7:E9:47:95:D6:20:DE:CA:70:EE:A3:85:28:8C:8C:6D:1D` (**la misma clave que la 34 y la 36**) |

Comando usado (desde `stark_go/`):

```powershell
flutter build appbundle --release
```

## Novedades para pegar en Play Console (es-419, máx. 500 caracteres)

```
Nuevo: Zeus, asistente con IA dentro de la app (la clave vive en el servidor).
Panel del MikroTik en vivo: RAM, CPU, consumo de la WAN con gráfico de 2 minutos,
estado de cada antena y alertas, conectándose solo por el túnel.
VPN: la IP del túnel y las claves quedan fijas por cuenta (se generan una sola vez)
y se re-registran solas si el servidor cambió la IP o perdió el peer.
El pie del login muestra la versión instalada.
```

## Checklist de subida

1. Play Console → **Producción** (o Prueba interna) → **Crear nueva versión**.
2. Subir `StarkGo-2.6.3-38.aab`.
3. Pegar las novedades de arriba.
4. Confirmar que Play muestra el `versionCode` **38** y que **no** pide revisar la
   clave de carga (la firma es la misma de la 34 y la 36).
5. Revisar → Iniciar implementación.

## Qué cambió en esta versión (changelog interno)

- **Zeus · Asistente IA** (`lib/pages/asistente/asistente_page.dart`,
  `lib/services/asistente_service.dart`): nueva entrada en el menú lateral
  (`home_widget.dart`, con badge *Nuevo*). Conoce clientes, cobros, MikroTik, VPN y
  vouchers; la **clave de DeepSeek vive en el VPS**, no en el APK.
- **Panel del MikroTik en vivo** (`lib/pages/vpn/panel_mikrotik_page.dart`,
  `lib/services/mikrotik_panel_service.dart`): tablero que se abre desde
  *VPN · Antenas*, se conecta solo (API 8728 por la IP del túnel) y refresca cada
  2 s: RAM/CPU con gauges, Mbps de bajada/subida de la WAN con gráfico de 2 min,
  estado de cada antena y historial de alertas (local + Firestore).
- **VPN con IP y claves fijas por cuenta** (`config_vpn_widget.dart` +408,
  `vpn_widget.dart` +106, `vps_service.dart` +89): la IP `10.50.50.x` se asigna
  **una sola vez** y el par de claves se genera **una sola vez** (el botón se
  reemplaza por un chip de bloqueo). Se re-registra en el VPS cuando la IP de la
  cuenta cambió o cuando el VPS perdió el peer (`miPeerEnWg0 == false`), que es la
  causa real de *"Handshake did not complete after 5 seconds"*.
- **Pie del login con la versión real** (`login_widget.dart`): lee `versionName` y
  `versionCode` del paquete instalado con `package_info_plus` → ahora dice
  `StarkGo ISP v2.6.3+38` y no puede quedar desactualizado a mano.
- **Script del túnel / guía** (`mikrotik_tunel_script.dart`, `guia_vpn_page.dart`,
  `config_mikro_tik_widget.dart`): bloque de servicios (WebFig 80/443, API
  8728/8729 abiertos sólo desde el túnel y la red local) en comandos cortos que no
  se cortan al pegarlos en RouterOS.
- **Antenas** (`antenas_service.dart`, `mikrotik_webview_page.dart`): lecturas y
  manejo del WebView del router ajustados al panel nuevo.
- **Tests**: `test/mikrotik_tunel_script_test.dart` (25 casos),
  `test/api_key_service_test.dart`, `test/mikrotik_panel_service_test.dart`,
  `test/antenas_service_test.dart`.

## Validación antes de subir

```powershell
cd stark_go
flutter test        # → 152 tests, todos en verde (exit 0)
```

- Durante esta pasada se arregló un archivo que **rompía toda la suite**:
  `test/mikrotik_panel_service_test.dart` no era un test, era una **copia vieja
  del código del panel** (1.310 líneas, sin `main()`), así que `flutter test`
  fallaba con *Compilation failed … Undefined name 'main'*. Se reemplazó por un
  test real de la lógica pura de `MikrotikPanelService` (**17 casos**): parsers de
  RouterOS (`durationDesdeUptime`, `bytesDesdeTexto`, `mbpsDesdeDelta`,
  `textoDeBytes`/`textoDeMbps`), gauges de `MikrotikRecursos.desdeMap`
  (incluido el caso `total-memory=0` y CPU fuera de rango), `EvaluadorAntenas`
  (no avisa en el primer ciclo, avisa al apagarse/volver, detecta reinicio por
  `uptime`, mantiene el `desde`, olvida antenas borradas, `reiniciar()`),
  `PanelSnapshot` (red en cero sin muestra y conteos) y `AlertaAntena`
  (`aMapa`/`desdeMapa` con `Timestamp`, `esProblema`, `emoji`).
- El borrador viejo quedó en `_borrado_panel_test_draft.dart.bak` (por si hace
  falta); no entra en el build.
- **Nada de esto afecta al AAB**: `test/` no se compila en la app, así que el
  `StarkGo-2.6.3-38.aab` sigue siendo válido.

## Notas

- El AAB está firmado con la **clave de carga real** (no debug): `jarsigner`
  verifica la firma y `keytool -printcert` devuelve el mismo SHA-256 de siempre,
  así que Play no pide "App Signing" nueva.
- **Gradle estaba roto en esta máquina** y el build no arrancaba:
  `java.lang.IllegalArgumentException: Cannot find JAR
  'native-platform-linux-aarch64-ncurses5-…jar'` en
  `D:\gradle-home\wrapper\dists\gradle-8.12-all\…`. La carpeta `gradle-8.12`
  estaba **extraída a medias** (faltaban JARs de `native-platform`). Se borró
  `…\gradle-8.12\` y el marcador `.ok` y el wrapper volvió a descomprimir el zip
  local (219 MB) → build en 26 min (con la caché de Gradle vacía). Si vuelve a
  pasar: mismo procedimiento, o borrar también el `.zip` para que lo re-descargue.
- Si hay que **rehacer** el build, subir el `versionCode`: cambiar
  `version: 2.6.3+38` en `stark_go/pubspec.yaml` a `2.6.3+39` y volver a compilar
  (Play no acepta dos subidas con el mismo `versionCode`).
- El `versionCode` solo puede subir: **38** es seguro aunque el 37 nunca se haya
  subido.
