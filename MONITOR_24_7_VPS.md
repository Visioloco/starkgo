# Monitor 24/7 del MikroTik en el VPS + avisos push (FCM)

El que vigila el router ya **no es el teléfono**: es el **VPS** (hub WireGuard,
`5.161.88.42`). Así el servicio, las antenas y los clientes se controlan **con el
teléfono apagado o sin túnel**. Cuando algo se cae, el servidor manda un **push**
al teléfono del operador; al tocar el aviso se abre el **panel del MikroTik**.

```
cada minuto (VPS)                                teléfono
┌────────────────────────────────┐   push FCM   ┌──────────────────────────┐
│ cron → monitor_worker.js       │ ───────────► │ PushService (canal       │
│  · REST al MikroTik por túnel  │              │ monitoreo_mikrotik)      │
│  · monitor_mikrotik.js evalúa  │              │ → aviso en la barra      │
│  · guarda monitor_vps/{uid}    │   Firestore  │ → toca: abre el panel    │
│  · lee usuarios/{uid}.fcmTokens│ ───────────► │   (data.pagina)          │
└────────────────────────────────┘              └──────────────────────────┘
```

Reglas que **no se tocan** (son las mismas de la app):

* **"no pude leer" NUNCA es "se cayó"**: si el router no responde, el ciclo no
  juzga nada, conserva el estado y **no avisa**.
* WAN: 2 lecturas seguidas. Clientes/antenas: 3 lecturas.
* Un solo aviso por caída + un aviso de recuperación.
* Lo que nunca se vio funcionando queda en `SIN DATOS` y no avisa.

---

## 0. Checklist (lo que hay que hacer, en orden)

| # | Qué | Dónde |
|---|---|---|
| 1 | Subir **3 archivos**: `index.js`, `monitor_worker.js`, `monitor_mikrotik.js` | VPS, a la carpeta del `index.js` que corre pm2 (§2) |
| 2 | `npm install node-cron` (o `npm install`) | VPS, misma carpeta (§2) |
| 3 | `node --check index.js && pm2 restart starkgo && pm2 save` | VPS (§2) |
| 4 | `curl` a `/` (que liste `/monitor/mikrotik`) y al monitor con `avisar=0` | VPS (§3) |
| 5 | `pm2 logs starkgo` → tiene que aparecer `[MONITOR] …` cada minuto | VPS (§3) |
| 6 | `firebase deploy --only firestore:rules` | PC, con la **cuenta dueña** del proyecto (§4) |
| 7 | Abrir la app y loguearse → se llena `usuarios/{uid}.fcmTokens` | teléfono (§5) |
| 8 | Probar el aviso **con la app cerrada** y tocar la notificación | teléfono (§6) |

Lo que **no** hay que subir: `serviceAccountKey.json` ni `credenciales.local.json`
(son las credenciales del VPS, ya están allá y **no** se tocan), ni
`*.test.js` (los tests se corren en la PC).

---

## 1. Archivos que tienen que estar en el VPS

En **la misma carpeta que el `index.js` que corre pm2** (en este VPS suele ser
`/opt/starkgo/`, **plano**, no `/opt/starkgo/functions/`):

| Archivo | Para qué |
|---|---|
| `functions/index.js` | tiene el `cron.schedule('* * * * *')`, el endpoint `/monitor/mikrotik` y arma el `rest` del router |
| `functions/monitor_worker.js` | el ciclo: lee router → evalúa → guarda `monitor_vps/{uid}` → push |
| `functions/monitor_mikrotik.js` | las reglas de evaluación (mismas que la app) |

Dependencia nueva que usa `index.js`: **`node-cron`** (`"node-cron": "^3.0.3"`).
Si el `package.json` del VPS no la tiene, `npm install` la baja; si no, el
proceso **arranca en bucle** con `Cannot find module 'node-cron'`.

> Antes de subir nada, mirá dónde está corriendo de verdad:
> `pm2 describe starkgo | grep -i 'exec cwd\|script path'`

## 2. Subir y reiniciar

**Forma corta (recomendada):** doble clic en `SUBIR_MONITOR_AL_VPS.cmd`
(en `C:\Users\FABI\Downloads\stark_go`). Sube los **3 archivos**
(`index.js`, `monitor_worker.js`, `monitor_mikrotik.js`), verifica la sintaxis,
muestra qué ruta usa pm2, reinicia y comprueba que `GET /` dé **200**.
Se ejecuta desde **Windows**, nunca dentro del SSH del VPS.

**A mano:**

```bash
# desde la raíz del repo (Windows / PowerShell o Git Bash)
scp functions/index.js            root@5.161.88.42:/opt/starkgo/index.js
scp functions/monitor_worker.js   root@5.161.88.42:/opt/starkgo/monitor_worker.js
scp functions/monitor_mikrotik.js root@5.161.88.42:/opt/starkgo/monitor_mikrotik.js

ssh root@5.161.88.42 "cd /opt/starkgo && npm install && node --check index.js && pm2 restart starkgo && pm2 save"
```

Si el túnel SSH va por el puerto 443: `scp -P 443 …` / `ssh -p 443 …`.

`npm install` es obligatorio la primera vez (por `node-cron`). Si preferís no
tocar el resto de las dependencias del VPS, alcanza con:

```bash
ssh root@5.161.88.42 "cd /opt/starkgo && npm install node-cron@3 && pm2 restart starkgo"
```

> Si `pm2 restart` deja el proceso en bucle (`restarts` subiendo), mirá
> `pm2 logs starkgo --err --lines 40 --nostream`: casi siempre es
> `Cannot find module './monitor_mikrotik'` (archivo sin subir) o
> `Cannot find module 'node-cron'` (falta el `npm install`).

### Lo que el worker necesita en Firestore para llegar al router

`monitor_worker.js` toma la IP así: **`mikrotikTunelIpAsignada`** →
`mikrotikTunelIp` → `mikrotikIp` (LAN, último recurso), y las credenciales de
`mikrotikUser` + `mikrotikPass`. Es decir: **la cuenta tiene que tener la IP del
túnel** (la genera *Configurar VPN → “IP del túnel del MIKROTIK”* y la fija el
VPS al registrar). Si solo hay IP de LAN, el VPS no llega nunca y el ciclo dirá
`router no responde`.

## 3. Cómo saber que quedó andando

```bash
# 1) sigue vivo y con el index.js nuevo
curl -s http://127.0.0.1:3000/ | head -c 400
#    → en la lista de endpoints tiene que aparecer /monitor/mikrotik

# 2) ciclo inmediato SIN push (refresca el panel y no molesta a nadie)
curl -s "http://127.0.0.1:3000/monitor/mikrotik?apikey=starkgo_admin_2025&avisar=0"
#    → {"ok":true,"resultado":{"operadores":1,"alcanzables":1,...}}

# 3) el cron de cada minuto
pm2 logs starkgo --lines 30 --nostream | grep MONITOR
#    → [MONITOR] 1 operador(es) · alcanzables=1 inalcanzables=0 · alertas=0 avisos=0 (2311 ms)
```

Si `alcanzables=0` y el resultado dice **`router no responde`**, el problema es
el **túnel** (el VPS no llega a `10.50.50.Y`), no la app: ver
`RECUPERAR_TUNEL_CAIDO.md`.

### Por qué el handler ignora a un operador (`omitido`)

`monitor_worker.js` salta al operador y lo deja escrito en el log cuando:

| `omitido` | Qué falta |
|---|---|
| `monitoreo24h desactivado` | `config_mikrotik/{uid}.monitoreo24h === false` (el botón "Probar ahora" lo ignora: usa `forzar:true`) |
| `sin IP de MikroTik` | ni `mikrotikTunelIpAsignada` / `mikrotikTunelIp` (túnel, `10.50.50.Y`) ni `mikrotikIp` (LAN) |
| `sin contraseña del MikroTik` | `mikrotikPass` / `mikrotikClave` vacío |

Pings por ciclo: `MONITOR_MAX_PINGS` (por defecto **10**); el resto de clientes
se resuelve por PPPoE / leases DHCP / WiFi, sin inundar el router.

### Ritmo del ciclo (por qué no puede tardar minutos)

Medido en el VPS el 11/12/2026 con **22 operadores** (16 con el túnel caído):

```
[MONITOR] 22 operador(es) · alcanzables=6 inalcanzables=16 · alertas=0 avisos=0 (259477 ms)
```

259 s = el cron de cada minuto se saltaba **4 de 5 veces** (`el ciclo anterior
sigue en curso, se salta este minuto`) y el monitoreo 24/7 casi nunca completaba.
La causa: todo iba **en serie**, y cada operador sin túnel costaba 10 s + 10 s
(el REST prueba el 443 y después el 80).

Ahora (mismos archivos, sin cambiar ninguna regla de evaluación):

| Variable | Por defecto | Qué hace |
|---|---|---|
| `MONITOR_CONCURRENCIA` | 12 | operadores procesados a la vez (cada uno es **otro** router) |
| `MONITOR_PROBE_MS` | 5000 | espera **por puerto** al `¿está vivo?` (`/rest/system/identity`) |
| `MONITOR_PINGS_PARALELOS` | 6 | pings simultáneos dentro de un mismo router |
| `MONITOR_PING_MS` | 8000 | espera de cada `/rest/ping` (count=2); si no contesta = `SIN DATOS` |
| `MONITOR_MAX_PINGS` | 10 | pings por ciclo (rotativos) |
| `MONITOR_MAX_MS` | 300000 | *watchdog*: si un ciclo se cuelga, se libera el candado a los 5 min |

Medido en el VPS con los 22 operadores reales:

| Configuración | Ciclo completo |
|---|---|
| serie (original) | **259 s** |
| concurrencia 6 / pings 4 | **61,5 s** (justo en el borde del minuto) |
| concurrencia 12 / pings 6 | objetivo < 45 s |

> **16 de los 22 operadores tienen IP de LAN, no de túnel** (`192.168.10.1`,
> `10.10.15.1`, `192.168.88.1`… y hasta un `237466` sin formato de IP). El VPS no
> está en esa red: esos operadores **nunca** van a responder y cada uno gasta
> 10 s por ciclo. Los que sí tienen túnel (`10.50.50.x`) se leen bien. Para
> arreglarlos, cada cuenta tiene que generar su IP de túnel en
> *Configurar VPN → "IP del túnel del MIKROTIK"* (§ "Lo que el worker necesita").

El ciclo tiene que quedar **por debajo de 60 s** para que corra todas las veces;
si algún día la plataforma pasa de ~40 operadores vivos, se sube
`MONITOR_CONCURRENCIA` (16–20) sin tocar el código.

---

## 4. Firestore: reglas y documentos

| Documento | Quién escribe | Quién lee |
|---|---|---|
| `monitor_vps/{uid}` | **solo el VPS** (admin SDK, no pasa por las reglas) | la app, **únicamente el dueño**: `request.auth.uid == uid` |
| `usuarios/{uid}.fcmTokens` | la **app** (`PushService`, `arrayUnion`) | el **VPS** (admin SDK) para mandar el push |

En `stark_go/firebase/firestore.rules` el bloque del monitor es:

```js
match /monitor_vps/{uid} {
  allow read: if request.auth != null && request.auth.uid == uid;
  allow write: if false;   // nadie desde la app puede falsear "todo en orden"
}
```

Subir las reglas (proyecto `starkgo-3671b`):

```bash
firebase deploy --only firestore:rules       # desde la raíz del repo
```

> Se tiene que hacer con la **cuenta Google dueña del proyecto**. Con otra
> cuenta falla con `403 … project starkgo-3671b … serviceusage.services.use`
> (es un problema de permisos IAM, no de las reglas).

## 5. Los tokens del teléfono (`usuarios/{uid}.fcmTokens`)

`lib/services/push_service.dart` se arranca una sola vez desde `main()`
(`MyApp.initState`) y hace, en este orden:

1. `crearCanalMikrotik()` → crea el canal **`monitoreo_mikrotik`** con
   `Importance.max`. **Tiene que existir antes del primer push**: si el canal se
   crea *después*, Android lo degrada y el aviso llega **mudo**.
2. `requestPermission()` (Android 13+ / iOS).
3. `getToken()` + `onTokenRefresh` → `arrayUnion` en `usuarios/{uid}.fcmTokens`
   (y de nuevo en cada login, vía `authStateChanges`).
4. `onMessage` → con la app abierta Android no muestra nada, así que la
   notificación la pinta la app en el mismo canal (id estable 6000–8000).
5. `onMessageOpenedApp` + `getInitialMessage` → lee `data.pagina` y llama a
   `PushService.instance.onAbrir` → `main.dart` empuja
   `MaterialPageRoute(PanelMikrotikPage)` sobre `appNavigatorKey` (el panel **no**
   es una ruta de GoRouter).

Comprobar en la consola de Firebase → Firestore → `usuarios` → tu UID:

```
fcmTokens: [ "xxxxx:APA91b..." ]     // un elemento por teléfono (máx. 20 leídos)
fcmActualizadoEn: <timestamp>
```

Si el arreglo está vacío: el operador **no abrió la app después de instalar**
(no hay login → no hay token) o negó el permiso de notificaciones.

## 6. Probar el aviso de verdad

1. **App cerrada** (la prueba que importa): cerrar del todo StarkGo y forzar un
   aviso real desde el VPS:
   ```bash
   curl -s "http://127.0.0.1:3000/monitor/mikrotik?apikey=starkgo_admin_2025&uid=TU_UID&avisar=1"
   ```
   (`avisar` ausente = manda push; `avisar=0` refresca el panel y **no** avisa).
   El push solo sale si hay **alerta nueva** (una caída o una recuperación). Para
   probar sin romper nada: bajar la WAN o desconectar una antena de prueba un
   momento; el monitor tiene que avisar **una vez** y avisar de nuevo al volver.
2. **App en segundo plano** → el sistema muestra el aviso; al tocarlo se abre el
   **panel del MikroTik** (`data.pagina = panelMikrotik`).
3. **App abierta** → la notificación la pinta `PushService` en el canal
   `monitoreo_mikrotik`; tiene que sonar incluso con el teléfono en silencio.

Ajustes del teléfono que sí rompen el aviso:

* Android 13+: permiso **Notificaciones** denegado para StarkGo.
* El canal **"Monitor del MikroTik"** silenciado a mano (Canales → importancia).
* Ahorro de batería agresivo (Xiaomi/Redmi, Oppo, Huawei) que mata FCM:
  poner StarkGo en **"sin restricciones"**.
* El mismo tipo de alerta **reemplaza** a la anterior a propósito
  (`tag = mikrotik_<tipo>`): no se apilan 20 avisos iguales.

## 7. Problemas típicos

| Síntoma | Causa | Arreglo |
|---|---|---|
| `GET /monitor/mikrotik` → **404** (HTML de Express) | el VPS tiene un `index.js` viejo | §2: subir los 3 archivos + `pm2 restart starkgo` |
| `{"ok":true,"resultado":{"saltado":true}}` **siempre**, y en el log `el ciclo anterior sigue en curso` cada minuto | el ciclo tarda más que el minuto del cron (22 operadores en serie = 259 s) | subir el `monitor_worker.js` con concurrencia (§2) y mirar que el ciclo baje de 60 s (§3) |
| `pm2` dice `online` pero `restarts` sube | falta un archivo o `node-cron` | `pm2 logs starkgo --err --lines 40 --nostream` → subir lo que falte (`monitor_mikrotik.js` va **junto** al `index.js`) y `npm install` |
| `{"ok":true}` pero nunca avisa | no hay **alertas nuevas** (todo en orden) o `monitoreo24h:false` | el endpoint manual ya usa `forzar:true`; mirar `resultados[].avisos` |
| `motivo: "el operador no tiene tokens FCM"` | `usuarios/{uid}.fcmTokens` vacío | abrir la app y loguearse en ese teléfono (§5) |
| El aviso llega pero **no suena** | canal degradado o silenciado | cerrar y abrir la app (recrea el canal) y revisar Canales del sistema |
| Toca el aviso y **no abre el panel** | no había sesión al abrirlo (`currentUser == null`) | loguearse y volver a tocar; el panel igual se abre desde **VPN → Antenas** |
| `monitor_vps/{uid}` con `alcanzable:false` | el túnel del VPS está abajo | `RECUPERAR_TUNEL_CAIDO.md`; el estado se conserva, **no** se inventa una caída |
| `omitido: "sin IP de MikroTik"` en el log | `config_mikrotik/{uid}` sin IP de túnel | *Configurar VPN → IP del túnel del MIKROTIK* y volver a registrar |

> Recordá: `alcanzable:false` se muestra como **"SIN CONTACTO CON EL ROUTER"**,
> nunca como servicio caído.

---

## 8. Estado de esta puesta en marcha (12/10/2026)

Verificado desde la máquina de desarrollo:

| Chequeo | Resultado |
|---|---|
| `flutter analyze` sobre `main.dart`, `push_service.dart`, `notificaciones_service.dart`, `mikrotik_panel_service.dart` | **0 problemas** (los únicos avisos son 26 × `withOpacity` deprecado en `panel_mikrotik_page.dart`) |
| `flutter test` (panel, antenas, WireGuard) | **52 / 52 OK** |
| `node --check` de `index.js`, `monitor_worker.js`, `monitor_mikrotik.js` | **OK** |
| `node --test` en `functions` (worker + reglas) | **141 / 141 OK** |
| VPS `http://5.161.88.42:3000/` | **200** (`StarkGo API v3.0`), sin crash loop (`↺ 31` fijo) |
| Archivos en `/opt/starkgo` | `monitor_worker.js` (37.761 B) + `monitor_mikrotik.js` (20.922 B) subidos; el `index.js` nuevo también corre (`/monitor/mikrotik` ya no da 404) |
| `GET /monitor/mikrotik?apikey=…&avisar=0` | **200** pero `{"ok":true,"resultado":{"saltado":true}}` → el candado estaba tomado |
| Log del ciclo en el VPS | `22 operador(es) · alcanzables=6 inalcanzables=16 · alertas=0 avisos=0 (259477 ms)` → **259 s** y 8 × `se salta este minuto` |
| Corregido: ciclo en paralelo | operadores con tope 6, pings de a 4, `PROBE_MS` 5 s por puerto + *watchdog* de 5 min en `cicloMonitor` (`enCursoMs` en la respuesta). `node --test` → **141 / 141 OK** |
| Token FCM del teléfono | ✅ `[PUSH] token guardado para y9uLCZqC3XgB5fJcNWUskKDHCln2` |
| `firebase deploy --only firestore:rules` | **403** con `deliveryaplicacion6@gmail.com` (sin permiso sobre `starkgo-3671b`): hay que hacerlo con la cuenta dueña |
| `flutter build apk --debug` | **no se pudo correr**: el disco `C:` está **lleno (0 MB libres)**. El cambio del manifiesto se validó como XML (`meta-data=3`), pero **no** pasó por compilación |
| Corregido: `hostDelRouter` ahora acepta `mikrotikTunelIpAsignada` | antes solo miraba `mikrotikTunelIp` → una cuenta con la IP fija de la cuenta (sin el campo viejo) hacía que el VPS intentara entrar por la **LAN** y nunca hubiera contacto |

> ⚠️ **Antes de la próxima compilación** hay que liberar espacio en `C:`
> (Windows Update, `%TEMP%`, `C:\Users\FABI\.gradle` ≈ 11,4 GB, `build/` del
> proyecto). Sin espacio, Gradle falla con
> `Multiple build operations failed` y los archivos que se escriben quedan vacíos
> (eso explica los "outputs en blanco" de las sesiones anteriores).

Pendiente, en este orden:

1. Doble clic en `SUBIR_MONITOR_AL_VPS.cmd` para subir `index.js` +
   `monitor_worker.js` + `monitor_mikrotik.js` con el ciclo en paralelo (§2).
2. Confirmar en los logs que el ciclo baja de 60 s: `pm2 logs starkgo --lines 40
   --nostream | grep -a MONITOR` (§3). Si sigue arriba de 60 s, subir
   `MONITOR_CONCURRENCIA` (=8) en `pm2 restart starkgo --update-env`.
3. Desplegar las reglas de Firestore con la cuenta dueña (§4).
4. Probar el aviso con la app **cerrada** (§6): el token ya está guardado; solo
   falta que haya una alerta nueva (o bajar la WAN un momento).
