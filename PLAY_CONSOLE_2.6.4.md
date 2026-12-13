# Play Console — versión 2.6.4 (versionCode 39)

## Datos del build

| Dato | Valor |
|---|---|
| `versionName` | **2.6.4** |
| `versionCode` | **39** (el último compilado es 38 / 2.6.3) |
| Archivo | `stark_go/build/app/outputs/bundle/release/StarkGo-2.6.4-39.aab` |
| Copia original | `stark_go/build/app/outputs/bundle/release/app-release.aab` (idéntica) |
| Tamaño | **65.276.681 bytes** (62,3 MB) |
| SHA-256 | `534837F29034F9B9A4E6A3DA876E11B1BFD74229E1EA5CB98CFDEF7F3DFB34B0` |
| package | `com.starkgo.net.cardenCode` |
| minSdk / targetSdk | 24 / 36 |
| Firma | keystore `starkgo` (alias `starkgo`), `C:\Users\FABI\starkgo\keystore.jks` |
| Fuente del `versionCode` | `stark_go/pubspec.yaml` → `version: 2.6.4+39` |

Comando usado (desde `stark_go/`, con **JDK 17**):

```powershell
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio2\jbr'
flutter build appbundle --release
```

> El `java` del PATH de esta máquina es **1.8**, y AGP 8.9.1 exige 17. Por eso el
> build tiene que correr con el JBR de Android Studio en `JAVA_HOME`; si no,
> Gradle falla antes de compilar.

## Novedades para pegar en Play Console (es-419, máx. 500 caracteres)

```
Nuevo: monitor 24/7 en el servidor. Ahora el VPS vigila el router y las antenas
aunque el teléfono esté apagado, y avisa por notificación; al tocar el aviso se
abre el panel del MikroTik.
Pagos: al registrar un pago el cliente sale de la lista de morosos y recupera el
acceso, aunque la antena no tenga IP o se la hayan cambiado.
La clave del VPS queda fija por cuenta: ya no se regenera al abrir la pantalla.
```

## Checklist de subida

1. Play Console → **Producción** (o Prueba interna) → **Crear nueva versión**.
2. Subir `StarkGo-2.6.4-39.aab`.
3. Pegar las novedades de arriba.
4. Confirmar que Play muestra el `versionCode` **39** y que **no** pide revisar
   la clave de carga (la firma es la misma de la 34, 36 y 38).
5. Revisar → Iniciar implementación.

## Qué cambió en esta versión (changelog interno)

- **Monitor 24/7 en el VPS + push** (`lib/services/push_service.dart`,
  `notificaciones_service.dart`, `main.dart`, `home_widget.dart`): el que vigila
  el MikroTik ya no es el teléfono. El servidor corre el ciclo cada minuto, guarda
  `monitor_vps/{uid}` y manda FCM a `usuarios/{uid}.fcmTokens`. El aviso se toca y
  abre el panel (`data.pagina`). Requiere que el VPS tenga `monitor_worker.js`,
  `monitor_mikrotik.js` y `node-cron` (ver `MONITOR_24_7_VPS.md`).
- **Pago desbloquea aunque falte/cambie la IP** (`registrar_pago_widget.dart` +
  `functions/cola.js` + `functions/index.js`): `/desbloquear` ahora encola siempre
  el desbloqueo cuando hay nombre; `cola.js` borra de `morosos` por `address` y,
  si la IP no está o cambió, **por `comment`** (respaldo `porNombre`). Si no se
  puede recrear el `ip-binding` del hotspot, lo deja avisado en el log en vez de
  fallar en silencio.
- **API key fija por cuenta** (`lib/services/api_key_service.dart`,
  `ConfigMikroTik`): la clave del VPS es determinística por `uid`, se guarda una
  sola vez en `config_mikrotik/{uid}.vpsApiKey` y la pantalla la muestra como
  solo-lectura. Antes se regeneraba en cada carga.
- **VPN/panel y login**: ajustes en `config_vpn_widget.dart`, `vpn_widget.dart`,
  `guia_vpn_page.dart`, `mikrotik_webview_page.dart`, `vps_service.dart`,
  `antenas_service.dart`, `login_widget.dart`, `config_mikro_tik_widget.dart`.

## Validación antes de subir

```powershell
cd functions
node --test          # 145 tests: cola, epayco, asistente, monitor, mensajes
```

```powershell
cd stark_go
flutter test         # suite de widgets/servicios
```

## Verificación del build (hecha)

| Chequeo | Resultado |
|---|---|
| `flutter build appbundle --release` | **EXITCODE=0** en 582,5 s (`built ... app-release.aab (62.3MB)`) |
| `versionCode` en el manifest empaquetado | **39** ✅ |
| `versionName` | **2.6.4** ✅ |
| `package` | `com.starkgo.net.cardenCode` ✅ |
| Firma (`jarsigner -verify -certs`) | **`jar verified.`** ✅ (warnings normales: cert autofirmado y sin timestamp) |
| Copia versionada | `build\app\outputs\bundle\release\StarkGo-2.6.4-39.aab` (65.276.681 B) |
| SHA-256 | `534837F29034F9B9A4E6A3DA876E11B1BFD74229E1EA5CB98CFDEF7F3DFB34B0` |

> El build se corrió con `JAVA_HOME=C:\Program Files\Android\Android Studio2\jbr`.
> El primer intento (00:08) quedó abortado al cerrarse el terminal del IDE; el
> definitivo arrancó a las 00:30:06 y terminó a las 00:40:43.

## Estado del servidor (13/12/2026, verificado en vivo)

| Chequeo | Resultado |
|---|---|
| `GET http://5.161.88.42:3000/` | **HTTP 200** · `StarkGo API v3.0` · `asistente_instalado: true` |
| `GET /monitor/mikrotik?…&avisar=0` | **HTTP 200** · `{"ok":true,"resultado":{"saltado":true,"enCursoMs":7837}}` |
| Cola de comandos | `colas_activas: {"sg_y9uLCZqC_":0}`, `cola_ttl_segundos: 600` |
| Fix de morosos (`cola.js`) | `porNombre` ×5 en `/opt/starkgo/cola.js` (verificado antes) |

Que `/monitor/mikrotik` responda **200** prueba tres cosas a la vez: el
`index.js` del VPS es el nuevo, `monitor_worker.js`/`monitor_mikrotik.js` están
en `/opt/starkgo`, y `node-cron` está instalado (si faltara cualquiera, el
proceso no habría cargado y `/` no respondería). El `saltado: true` es el
candado del monitor: había un ciclo en curso (7,8 s) cuando se consultó.

## Notas

- El **AAB no necesita** los cambios del servidor para instalarse, pero el monitor
  y el aviso push **sí** necesitan que el VPS corra el `index.js` nuevo con
  `monitor_worker.js` + `monitor_mikrotik.js` + `node-cron`.
- El `versionCode` solo puede subir: **39** es seguro aunque el 38 no se haya
  subido a Play.
- Si hay que rehacer el build: cambiar a `version: 2.6.4+40` y volver a compilar
  (Play no acepta dos subidas con el mismo `versionCode`).
- `test/` no entra en el AAB, así que la suite no cambia el tamaño ni el contenido
  de la app publicada.
