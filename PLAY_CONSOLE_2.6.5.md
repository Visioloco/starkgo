# Play Console — versión 2.6.5 (versionCode 41)

> ✅ **Build 41 hecho.** Es el build que hay que subir: incluye el **avatar con
> emotes en Mi Perfil** (se ve en el drawer), el **splash con video**
> (`assets/videos/splash.mp4`, 720x1280, ~4,7 s) y las ráfagas (burst). El build
> 40 quedó viejo (no tiene ni avatar ni video) y **no** debe subirse.

## Datos del build

| Dato | Valor |
|---|---|
| `versionName` | **2.6.5** |
| `versionCode` | **41** (el último subido es 39 / 2.6.4) |
| Archivo (Play) | `stark_go/build/app/outputs/bundle/release/app-release.aab` |
| Copia en la raíz | `StarkGo-v2.6.5+41.aab` (idéntica) |
| Tamaño AAB | **68.038.307 bytes** (64,9 MB) |
| SHA-256 AAB | `826C11678033569E06335CB8408C6B037725BEA1493F3194C695F8113C52EDF7` |
| APK de prueba | `stark_go/build/app/outputs/flutter-apk/app-release.apk` · 90.747.758 bytes (86,5 MB) |
| Copia en la raíz | `StarkGo-v2.6.5+41.apk` (idéntica) |
| SHA-256 APK | `1A45E7ECCED2B1E23C8703F122CFE2A7AF568E65EE815097B1CDC6716ECD86A3` |
| package | `com.starkgo.net.cardenCode` |
| minSdk / targetSdk | 24 / 36 |
| Firma | keystore `starkgo` (alias `starkgo`), `C:\Users\FABI\starkgo\keystore.jks` |
| Fuente del `versionCode` | `stark_go/pubspec.yaml` → `version: 2.6.5+41` |

Comando usado (desde `stark_go/`, **sin** `--build-name/--build-number`: ya
salen del `pubspec`):

```powershell
flutter build appbundle --release
flutter build apk --release
```

> En esta corrida **no** hizo falta fijar `JAVA_HOME`: Flutter resolvió el JDK
> solo y Gradle terminó con `exit 0`. Si algún día falla, poner
> `$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio2\jbr'`.

## Novedades para pegar en Play Console (es-419, máx. 500 caracteres)

```
Nuevo: ráfagas (burst) opcionales al crear cada velocidad. Si las activas, el
cliente puede pasar unos segundos por encima de su plan; si las dejas apagadas,
la cola queda solo con el límite normal (subida/bajada).
Nuevo: elige tu avatar (emote) en Mi Perfil y se verá en el menú ☰.
Nuevo: splash con video al abrir la app, mientras carga el panel.
Arreglado: la ráfaga ya no rompe la configuración del MikroTik; si el router la
rechaza, el resto de la cola se aplica igual.
Mejoras de estabilidad.
```

## Checklist de subida

1. Play Console → **Producción** (o Prueba interna) → **Crear nueva versión**.
2. Subir el AAB **nuevo** (versionCode 41; el 40 no tiene ni el avatar ni el
   video). En la raíz del repo está la copia idéntica:
   `StarkGo-v2.6.5+41.aab` (también sirve
   `stark_go/build/app/outputs/bundle/release/app-release.aab`).
3. Pegar las novedades de arriba.
4. Confirmar que Play muestra el `versionCode` **41** y que **no** pide revisar
   la clave de carga (la firma es la misma de la 34, 36, 38, 39 y 40).
5. Revisar → Iniciar implementación.

## Qué cambió en esta versión (changelog interno)

- **Ráfagas (burst) OPCIONALES al crear una velocidad**
  (`lib/pages/config_velocidades/config_velocidades_widget.dart`): el formulario
  tiene un switch **"Ráfaga (burst) de esta velocidad"** apagado por defecto
  (`Opcional · apagada la cola usa sólo max-limit`). Con el switch apagado los 5
  campos (`burst-limit` ↑↓, `burst-threshold` ↑↓ y tiempo) **no se muestran ni se
  validan**, y la velocidad se guarda sólo con `subida/bajada`. Al encenderlo se
  sugieren valores válidos calculados desde la velocidad. La tarjeta de cada
  velocidad muestra la ráfaga aplicada, o "sin ráfaga".
- **Cómo se guarda**: `velocidades/{uid}.perfiles["2M/10M"] =
  { burstSubida, burstBajada, umbralSubida, umbralBajada, tiempo }` — el mismo
  formato de la versión anterior de la app, así se siguen leyendo las ráfagas ya
  guardadas. Al renombrar o borrar una velocidad se reescribe `perfiles` desde la
  lista viva, así no quedan ráfagas huérfanas.
- **Validación en el teléfono** (`lib/services/velocidad_utils.dart`):
  `RafagaCola`, `parseRafaga`, `rafagaPorDefecto`, `tiempoValido`, `rateABps`,
  `multiplicarRate`, `claveVelocidad`. Sólo se manda una ráfaga que RouterOS
  acepta: `0 < umbral < burst-limit`, rápido (`k`/`M`) y tiempo entero `1..3600`.

- **Envío tolerante** (`lib/services/vps_service.dart`): `obtenerRafaga()` lee la
  ráfaga de la velocidad en Firestore; si no hay, no es válida o falla la
  lectura (`try/catch`), devuelve `null` y la cola se encola **sólo** con
  `max-limit`. Igual en `clienteCreado()` (alta de cliente) y en `encolar()`
  (cambio de velocidad).
- **VPS a prueba de fallos** (`functions/cola.js` + `functions/index.js`): la
  línea de `max-limit` quedó **byte a byte igual** a la de antes; la ráfaga sale
  en una **línea aparte** envuelta en `:do { … } on-error={ :log warning "…" }`,
  con `burst-time=<N>/<N>` (dos valores, como exige RouterOS). Antes iba en la
  misma línea y con `burst-time=8`: RouterOS abortaba el `/import` completo
  ("expected value of download-burst-time") y **no se aplicaba nada** del lote.
  `/limitar` ahora recibe y reenvía los 5 campos + `ordenVelocidad`.
- **Avatar (emote) del operador — Mi Perfil + drawer** (agregado después del
  build 40 ⇒ viaja en el build 41):
  - Nuevo `lib/services/avatar_emote_service.dart`: catálogo de 28 emotes
    (🦊 🐺 🐯 🦁 …) y singleton `AvatarEmoteService` (`ChangeNotifier`).
    `normalizar()` sólo acepta emotes del catálogo (cualquier otra cosa ⇒ `''`).
  - Se guarda en **`user/{uid}.avatarEmote`** (campo propio; no se toca
    `photo_url`, y las reglas de Firestore ya permiten leer/escribir el propio
    documento `user`).
  - **Mi Perfil** (`lib/pages/completar_perfil/completar_perfil_widget.dart`):
    tarjeta **"Avatar del operador"** con la rejilla de emotes + la opción
    "inicial del nombre". Al tocar uno se guarda **al instante**
    (`set(..., merge: true)`), sin esperar a "Guardar cambios"; el hero (52×52)
    pinta el emote elegido.
  - **Drawer** (`lib/pages/home/home_widget.dart`): el header muestra el emote
    en vez de la inicial y escucha al servicio (`AnimatedBuilder`), así que el
    cambio se ve de inmediato. Sin emote ⇒ todo queda igual que antes. Al cerrar
    sesión se limpia (`limpiar()`) para que el siguiente operador no lo herede.
  - Pruebas: `test/avatar_emote_service_test.dart` (8 tests, incluido "no hay
    emotes repetidos" y "valor basura ⇒ sin emote").
- **Splash con video + carga del panel en una sola pantalla** (agregado después
  del build 40 ⇒ viaja en el build 41):
  - `lib/pages/splash/splash_widget.dart` reescrito: reproduce
    `assets/videos/splash.mp4` (720x1280, H.264+AAC, ~4,7 s, 2,5 MB) a pantalla
    completa (`BoxFit.cover`, en bucle, sin audio) **mientras** hace el trabajo
    real del arranque, en el mismo orden de antes: restaurar la sesión →
    refrescar token → verificar el teléfono (`DispositivoService`) → revisar
    `fechaVencimiento`.
  - Barra de avance (azul → turquesa) + texto de estado por paso
    ("Restaurando sesión…", "Actualizando credenciales…", "Verificando
    dispositivo…", "Revisando membresía…", "Listo") + marca discreta
    "StarkGo / PANEL DE GESTIÓN" y la versión instalada al pie.
  - El splash espera **una pasada completa del video** (tope 6 s) antes de
    entrar; si el panel tarda más, el video sigue en bucle. Al terminar se
    desvanece (fade + zoom suave) y navega con `goNamed` (sin volver atrás).
  - **Respaldo**: si el video no se puede reproducir (web, pruebas, códec), se
    ve el gradiente + logo de siempre y el arranque continúa igual; si Firebase
    falla, va al login en vez de quedarse colgado.
  - `android/app/src/main/res/drawable{,-v21}/launch_background.xml`: fondo del
    splash nativo en `#122340` (mismo tono del ícono) para que no haya destello
    blanco antes del video.
  - Pruebas: `test/splash_widget_test.dart` (2 tests).
- **Versión**: `pubspec.yaml` → `version: 2.6.5+41`.

## Validación antes de subir

```powershell
cd functions
node --test                                        # 47/47 cola (incluye ráfaga)

cd ..\stark_go
flutter test test\velocidad_utils_test.dart        # 21/21 (14 + 7 de ráfaga)
flutter test test\avatar_emote_service_test.dart   # 8/8 (avatar/emote)
flutter test test\splash_widget_test.dart          # 2/2 (splash con video)
flutter analyze lib\services\velocidad_utils.dart lib\services\vps_service.dart `
                lib\pages\config_velocidades\config_velocidades_widget.dart `
                lib\services\avatar_emote_service.dart `
                lib\pages\completar_perfil\completar_perfil_widget.dart `
                lib\pages\home\home_widget.dart `
                lib\pages\splash\splash_widget.dart
```

## Verificación del build 41 (hecha)

| Chequeo | Resultado |
|---|---|
| `flutter test test\velocidad_utils_test.dart` | **21 tests, All tests passed** ✅ |
| `flutter analyze` (archivos tocados) | **0 errores, 0 warnings** (infos `withOpacity` que ya existían) ✅ |
| `flutter build appbundle --release` | **exit 0** en 346,3 s → `app-release.aab (64.9MB)` ✅ |
| `flutter build apk --release` | **exit 0** en 73,9 s → `app-release.apk (86.5MB)` ✅ |
| `versionCode` / `versionName` (`aapt2 dump badging`) | **41 / 2.6.5** ✅ |
| `package` | `com.starkgo.net.cardenCode` ✅ |
| Firma (`jarsigner -verify` del AAB) | **`jar verified.`** ✅ |
| Video dentro del binario | `assets/flutter_assets/assets/videos/splash.mp4` presente en el AAB **y** en el APK (2.656.476 bytes, igual al de `assets/`) ✅ |
| Ráfaga dentro del binario (textos en `libapp.so` arm64) | `BURST-LIMIT SUBIDA`, `UMBRAL SUBIDA`, `burst-limit`, `burst-threshold` presentes ✅ |
| Copias versionadas | `stark_go/build/app/outputs/.../app-release.{aab,apk}` + `StarkGo-v2.6.5+41.aab` y `StarkGo-v2.6.5+41.apk` en la raíz ✅ |

## Verificación del avatar/emote y del splash (hecha)

| Chequeo | Resultado |
|---|---|
| `flutter test test\avatar_emote_service_test.dart` | **8 tests, All tests passed** ✅ |
| `flutter test test\splash_widget_test.dart` | **2 tests, All tests passed** ✅ |
| `flutter test test\widget_test.dart` | **1 test, All tests passed** ✅ |
| `flutter analyze lib\services\avatar_emote_service.dart` | **0 issues** ✅ |
| `flutter analyze lib\pages\splash\splash_widget.dart test\splash_widget_test.dart` | **0 issues** ✅ |
| `flutter analyze` (perfil + home) | **0 errores, 0 warnings** (sólo infos `withOpacity` que ya existían) ✅ |

## Cómo comprobar en el MikroTik (después de subir el VPS)

1. En la app: *Velocidades MikroTik* → crear/editar una velocidad con el switch
   de ráfaga **encendido** y guardar.
2. Crear o editar un cliente con esa velocidad (dispara `/limitar`).
3. En el router:

```
/log print where message~"StarkGo"
/queue simple print detail where name~"CLIENTE"
```

Debe verse `burst-limit`, `burst-threshold` y `burst-time` con los valores de la
velocidad, y la cola con su `max-limit` normal. Si la ráfaga fuera rechazada, el
`/log` muestra el `warning` de StarkGo y la cola **igual** queda con su
`max-limit`.

## Notas

- **El VPS tiene que tener el `cola.js` nuevo** (subir `functions/cola.js` y
  `pm2 restart starkgo`; `functions/index.js` no cambió: ya reenvía los 5 campos
  desde `/limitar`). Con el VPS viejo la app funciona igual: los campos de ráfaga
  se ignoran y la cola se aplica solo con `max-limit`. Procedimiento paso a paso
  y cómo verificarlo: **`RAFAGAS_DEPLOY_VPS.md`**.
- **Velocidad sin ráfaga** ⇒ no se envía nada de burst: la cola se crea con
  `max-limit=subida/bajada`, exactamente como antes.
- **Conocido**: si una velocidad *ya tenía* ráfaga y se le apaga el switch, las
  Simple Queues que ya existen en el router conservan su `burst-*` (RouterOS no
  borra atributos que no se le mandan). Para quitárselos a un cliente concreto:
  `/queue simple set [find name="CLIENTE"] burst-limit=0/0 burst-threshold=0/0`.
- El `versionCode` solo puede subir: **41** es el que se sube (el 40 y el 39 no
  llegaron a Play). Si hubiera que rehacer el build otra vez: `version: 2.6.5+42`.
- El APK de 86,5 MB es **universal** (arm64-v8a + armeabi-v7a + x86_64) y sirve
  para instalar a mano; Play usa el AAB (Play entrega sólo la ABI del equipo).
- **Video del splash**: `stark_go/assets/videos/splash.mp4` (720x1280, H.264 +
  AAC, 4,67 s, 2,5 MB). Se reproduce en bucle sin audio y el splash espera una
  pasada completa (tope 6 s) antes de entrar al panel. Para cambiarlo: mismo
  nombre/ruta y **H.264 (avc1) + AAC**, si no algunos equipos no lo abren (en ese
  caso el splash cae al gradiente con el logo y la app arranca igual).
- `test/` no entra en el AAB: la suite no cambia el tamaño ni el contenido de la
  app publicada.

