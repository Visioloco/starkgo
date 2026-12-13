# 🌐 Manual ÚNICO del Túnel — "Configurar VPN"

> **Todo lo del túnel vive acá.** En la app, la pantalla **Configurar VPN**
> (menú lateral → *VPN · Antenas* → **⚙️ Configurar**) es el único lugar donde se
> configura el túnel: las claves del teléfono, la IP del MikroTik, su Public Key
> como peer del VPS, tu red local y el modo netmap.
>
> **Config. MikroTik** quedó solo para el router: datos (IP/usuario/clave),
> API Key del VPS, scheduler, script, portal de morosos y regla de bloqueo.
>
> 🔁 **Tu configuración es tuya (por uid).** Todo se guarda en
> `config_mikrotik/{uid}` y `vpn_config/{uid}`: al cerrar y volver a abrir
> sesión los datos vuelven solos, sin volver a escribirlos. Además, *tu red
> local* y *tu puerta de enlace* (IP local) ahora se pueden cargar **en las dos
> pantallas** — **Configurar VPN → "TU RED LOCAL"** y **Config. MikroTik →
> Datos del MikroTik** — y el botón **Guardar configuración** de *Configurar
> VPN* ya las persiste junto con el túnel (antes sólo las guardaba el botón
> chico *Guardar red local*).
>
> Este documento reemplaza a `VPN_INSTRUCCIONES.md` (que queda como historial).

---

## 1. Mapa de direcciones (todas las IP juntas)

| Qué | Valor | Dónde se configura |
|---|---|---|
| IP pública del VPS | `5.161.88.42` | fija |
| API / webhooks del VPS | `http://5.161.88.42:3000` | fija |
| **Hub WireGuard (VPS)** | `10.50.50.1/24`, puerto `1234` | VPS (`/etc/wireguard/wg0.*`) |
| Pool de **teléfonos/técnicos** | `10.50.50.2` … `10.50.50.250` | automático (`/wg/register`) |
| **IP del MikroTik en el túnel** | `10.50.50.Y/32` (Y único) | tarjeta *IP del túnel* → `mikrotikTunelIp` |
| **Subred de gestión/antenas de tu empresa** | `10.10.X.0/24` (X = 15…254, única) | la asigna el VPS al registrar (`redAntenas`) |
| Puerto de escucha de `wg1` (MikroTik) | `13231` | el MikroTik inicia la conexión; no hace falta abrirlo |
| IP real de cada antena | p. ej. `192.168.1.20` (tu red local) | `clientes.ipatn` / `sectoriales.ip` |
| IP **virtual** de esa antena (sólo netmap) | `10.10.X.20` (misma última octeta) | se calcula sola en la app |
| Puertos de las antenas (airOS/WebFig) | `80`, `443`, `8080`, `8085` | — |
| API Key del VPS | `sg_<8 del uid>_<6>` (**una por cuenta, fija**) | *Config. MikroTik → Tu clave de acceso* |

**Regla de oro:** el teléfono y el MikroTik **se ven por la subred del túnel**
(`10.10.X.0/24`); esas IPs **no existen en tu red física**. La app traduce
sola: `192.168.1.20` → `10.10.X.20` cuando usás netmap.

---

## 2. Direcciones del pool: cómo se reparten y por qué no chocan

- **IP del MikroTik** (`10.50.50.Y`): **una sola por cuenta**. La primera vez
  la app busca la primera libre entre *todos* los
  `config_mikrotik.mikrotikTunelIpAsignada`/`mikrotikTunelIp`, los `wg_peers.ip`
  y tu `vpn_config.address`, y la **fija** para ese uid
  (`mikrotikTunelIpAsignada`): no se puede volver a generar ni se renueva al
  reinstalar. El **VPS la vuelve a verificar** al registrar contra esas 3 fuentes
  + el `wg0.conf` real; si ya la tenía otro equipo te devuelve otra y la app te
  avisa *"⚠️ Esa IP del túnel ya la tenía otro equipo…"*.
- **IP del teléfono/técnico** (`/wg/register`): también **una sola por uid**. Si
  cambiás de equipo o de claves, el servidor borra el peer viejo y te devuelve
  **la misma IP** (`ipFijaDeLaCuenta`).
- **Subred de antenas** (`10.10.X.0/24`): la asigna el VPS **una sola vez por
  empresa** (`vpn_config.redAntenas`). No se edita a mano: garantiza que dos
  empresas no expongan la misma red por el túnel.
- **En modo netmap** tu red local **no se declara** al VPS (puede repetirse
  entre empresas); en modo normal **sí** se declara y el VPS la rechaza si otra
  empresa ya la usa.

---

## 3. Paso a paso en la app (pantalla **Configurar VPN**)

### 3.1 Este teléfono / técnico (peer dinámico)
1. Menú → **VPN · Antenas** → **⚙️ Configurar** (o el botón *Crear / editar
   configuración*).
2. **Generar claves** → **una sola vez**. Una vez que hay claves guardadas el
   botón desaparece y el par queda fijo: si ya tenés claves, la app sólo te
   deja **copiar** tu clave pública o cambiar de equipo a propósito con
   *Borrar configuración* (la IP del túnel no cambia).
3. **Registrar en el VPS (IP dinámica)** → la app llama `/wg/info` (trae la
   public key del servidor + endpoint) y `/wg/register` (te asigna
   `10.50.50.x` **la primera vez**; después siempre la misma).
4. **Guardar configuración** → queda en `vpn_config/{uid}`.
5. En **VPN · Antenas**: activar el switch del túnel (debe decir *Conectado*).

> La tarjeta **"Tu clave pública"** es la que va como *Peer* en el MikroTik
> (sección 5).

### 3.2 Lado MikroTik (sección **"MikroTik (lado del túnel)"**)
1. **IP del túnel del MikroTik** → *Generar IP del túnel* → te da `10.50.50.Y`.
   **Es una sola vez**: queda fija en `config_mikrotik/{uid}` y el botón pasa a
   mostrar *"IP fija"* (ya no se puede regenerar).
   Esa IP va en el router: **IP → Addresses → + → Address:** `10.50.50.Y/24`,
   **Interface:** `wg1`.
2. **Public Key de tu MikroTik (wg1)** → *Winbox → WireGuard → doble clic en
   wg1 → campo Public Key* → pegar → **Registrar peer del MikroTik en el VPS**.
   · Esperá el chip verde **"Registrado en el VPS"**.
   · Si sale un recuadro rojo, ahí está el motivo exacto (con el código HTTP).
3. **Tu red local** (opcional pero recomendado): `MI SUBRED LOCAL` (ej.
   `192.168.10.0/24`) y `MI IP LOCAL / PUERTA DE ENLACE` (ej. `192.168.10.1`)
   → **Guardar red local**.
4. **Switch "Uso NAT (netmap)"** → sólo si tu red local puede repetirse en otra
   empresa (ej. todos usan `192.168.1.x`). Al activarlo aparece la tarjeta con
   el **comando netmap** y el botón **Probar la regla netmap**.

### 3.3 Antes de registrar, tener a mano
- **API Key del VPS** guardada en *Config. MikroTik → Tu clave de acceso*:
  **una sola por cuenta** (`sg_<uid8>_<6>`), se crea sola la primera vez, queda
  fija y **no se puede regenerar** (sólo copiar). La tarjeta del túnel te
  muestra si falta.
- La **Public Key de wg1** copiada del router.
- La **IP del túnel generada** (paso 1 de 3.2): el peer del VPS queda amarrado
  a esa IP.

### 3.4 Qué más hay en la pantalla **VPN · Antenas**

| Tarjeta | Para qué |
|---|---|
| Switch del túnel | Conecta/desconecta WireGuard en el teléfono |
| **Guía de configuración** | Manual paso a paso (lo mismo que este documento) |
| **IPs del MikroTik** | Lista los equipos/antenas que el router tiene conectados (IP/MAC, leases DHCP) y deja marcarlos como StarkGo. *Antes estaba en el menú ☰* → ver `LEASES_MIKROTIK.md` |
| **MikroTik — WebFig** | Abre el panel del router por su **IP del túnel** (`10.50.50.Y`) |
| **Antenas** | Lista tus antenas/sectoriales y las abre (airOS) por el túnel |

### 3.4 Crear pines/vouchers REMOTO con "Conexión Local" por el túnel

**Sí, se puede**: con el túnel conectado, *Conexión Local → Fichas* crea los pines
igual que estando en la WiFi. La app habla con la **API del MikroTik (8728 / 8729 SSL)**
y el túnel enruta ese tráfico: no hace falta estar en la red del router.

**Qué IP poner en "Conexión Local" cuando vas por el túnel:**

| Campo | Valor |
|---|---|
| **IP** | **La IP del túnel del MikroTik: `10.50.50.Y`** (la misma de *Configurar VPN → "IP del túnel del MIKROTIK"*, guardada en `config_mikrotik.mikrotikTunelIp`) |
| Usuario / Clave | los del MikroTik (`config_mikrotik.mikrotikUser` / `mikrotikPass`) |
| Puerto | `8728` normal · `8729` si activás SSL |
| Botón | **"Usar IP del túnel · 10.50.50.Y"** (en la tarjeta *Túnel VPN*) → rellena IP + usuario + clave solos |

- **Netmap:** la IP del router por el túnel también responde en su IP virtual
  `10.10.X.1`; cualquiera de las dos sirve, pero `10.50.50.Y` es la directa.
- ⚠️ **No toques "Detectar red"** esperando conservar el túnel: el botón ya **no pisa** una IP
  escrita a mano (sólo refresca el nombre de la red). Si querés volver a la WiFi, borrá el
  campo y tocá *Detectar red*.
- ✅ Guardá con **"Guardar configuración"** (`configuracion_local/{uid}`) para que esa IP
  vuelva sola al abrir la pantalla, incluso desde otro teléfono con tu misma cuenta.

**Requisitos en el MikroTik (una sola vez):**

1. **El panel abierto** (WebFig + API). El túnel puede estar arriba —el ping
   contesta— y aun así la app no abrir el panel porque el servicio está en
   `disabled=yes`. Hay que dejar los 4 servicios habilitados y permitir el
   origen del túnel (⚠️ cambiá `192.168.30.0/24` por TU red local,
   `/ip address print`):

   ```routeros
   /ip service set www     disabled=no port=80
   /ip service set www-ssl disabled=no port=443
   /ip service set api     disabled=no port=8728
   /ip service set api-ssl disabled=no port=8729
   /ip service set www     address=10.50.50.0/24,192.168.30.0/24
   /ip service set www-ssl address=10.50.50.0/24,192.168.30.0/24
   /ip service set api     address=10.50.50.0/24,192.168.30.0/24
   /ip service set api-ssl address=10.50.50.0/24,192.168.30.0/24
   ```

   > 🛠️ **El script que genera la app ya trae este bloque** (paso 5):
   > `MikrotikTunelScript.comandosServicios()`. Si pegaste el script completo,
   > no hace falta hacerlo a mano.

2. Que el firewall deje pasar el túnel: es la **3ª regla del paso 5 de la guía**
   (`chain=input, in-interface=wg1, action=accept`). Sin esa regla el API no responde por `wg1`.
3. Túnel **Conectado** en la app (VPN · Antenas).

Con eso, la pestaña **Hotspot** (subir el login por FTP) también funciona por el túnel si el
servicio FTP está habilitado (`/ip service set ftp disabled=no`).

---

## 4. Qué se guarda en Firestore

| Colección / doc | Campos del túnel |
|---|---|
| `vpn_config/{uid}` | `endpoint`, `privateKey`, `clientPublicKey`, `address` (10.50.50.x/32), `allowedIPs`, `dns`, `persistentKeepalive`, `peerPublicKey`, **`redAntenas`** (subred de antenas asignada) |
| `config_mikrotik/{uid}` | `vpsApiKey` (+ `apikeyCreadaEn`), `mikrotikIp`, `mikrotikUser`, `mikrotikPass`, **`mikrotikTunelIpAsignada`** (IP fija de la cuenta; `mikrotikTunelIp` queda por compatibilidad), **`mikrotikPublicKey`**, **`mikrotikRegistradoEn`/`mikrotikTunelIpAsignadaEn`**, **`subredLocal`**, **`ipLocal`**, **`usarNetmap`**, `portalMorosos`, `schedulerMinutos` |
| `wg_peers/{id}` | `publicKey` (clave real), `ip` (10.50.50.x), `nombre`, `propietarioUid`, `creadoEn` |

> 🔑 **ID seguro de los peers:** el id del documento es la Public Key pasada a
> **base64url** (`+`→`-`, `/`→`_`) porque Firestore **no admite `/` en un id**.
> La clave original queda en el campo `publicKey`, que es la que se usa para
> `wg set` y para regenerar `wg0.conf`. (Fix v2.6: antes fallaba con HTTP 500.)

---

## 5. El VPS — hub WireGuard (`functions/index.js` en `5.161.88.42`)

### 5.1 Endpoints del túnel (puerto 3000)

| Endpoint | Qué hace |
|---|---|
| `GET /` | Salud + versión (**v3.0**) + lista `endpoints_wireguard` (sirve para verificar el despliegue) |
| `GET /wg/info` | Public key del servidor, puerto, endpoint y pool (autocompleta la app) |
| `GET /wg/diag` | **Diagnóstico de UNA API Key** (v2.8+): si la key es válida, si el peer del MikroTik quedó en `wg0.static.conf`/aplicado, handshake, ruta y una lista `revisar`. Ver `VPS_REVISAR_KEYS.md` |
| `POST /wg/register` | Alta del **teléfono**: la primera vez asigna la próxima IP libre del pool; si el uid ya tiene IP **la reutiliza** (aunque cambie la public key) y borra el peer viejo. Devuelve `ipFijaDeLaCuenta` |
| `POST /wg/register-mikrotik` | Alta del **MikroTik** (peer estático): IP del túnel + subred de antenas; re-verifica la IP y devuelve `ipReasignada` |
| `DELETE /wg/peers/:publicKey` | Baja del peer (solo el dueño) |
| `POST /wg/init` | Setup único: separa `wg0.conf` en `interface` + `static` |

### 5.2 Archivos en el VPS (`/etc/wireguard/`)

- `wg0.interface.conf` → bloque `[Interface]` (se crea una sola vez con `/wg/init`)
- `wg0.static.conf` → peers fijos (MikroTik, PC) que manejás a mano
- `wg0.conf` → **regenerado** = interface + estáticos + peers de `wg_peers`
- Aplicación en vivo sin caer la interfaz: `wg syncconf wg0 <(wg-quick strip wg0)`

### 5.3 Verificar que el VPS está actualizado (10 segundos)

```bash
curl -s http://5.161.88.42:3000/
# ✅ Esperado: {"status":"StarkGo API v3.0","endpoints_wireguard":["/wg/info","/wg/diag",...],"colas_activas":{...}}
# ❌ Si dice "v2.5" o NO aparece endpoints_wireguard → falta subir index.js
# ❌ Si aparece endpoints_wireguard pero NO "/wg/diag" → es v2.7 o anterior (ver VPS_REVISAR_KEYS.md §8)

curl -s -o /dev/null -w "%{http_code}\n" -X POST \
  http://5.161.88.42:3000/wg/register-mikrotik -H "Content-Type: application/json" -d '{}'
# 401 = el endpoint existe (VPS al día)   404 = versión vieja
```

### 5.4 API Key: validación y cache

La **API Key** (`config_mikrotik.vpsApiKey`) autentica todo. Desde v2.6, si el
VPS **no encuentra** la clave en su cache, **refresca al instante** (máx. 1
refresco cada 10 s): antes podía tardar hasta 5 minutos y la app mostraba
*"No autorizado"* justo después de generar/rotar la API Key.

> 🔑 **¿Cómo reviso las API Keys y el estado del túnel en el VPS?** Está todo en
> `VPS_REVISAR_KEYS.md`: `curl /wg/diag?apikey=…` (un solo JSON con key válida,
> peer, handshake y ruta), la lista completa de keys leída desde el VPS con el
> service account, `wg show`, rutas y tabla de diagnóstico.

---

## 6. El MikroTik (interfaz `wg1`)

> 🛠️ **Comandos listos para pegar (revisión, WebFig/`www`, firewall, rutas y
> pruebas): `MIKROTIK_COMANDOS_TUNEL.md`.**

### 6.1 En Winbox
> ⚡ **Atajo:** la app genera este bloque completo y ya rellenado
> (*Configurar VPN → tarjeta **SCRIPT PARA EL MIKROTIK (wg1)***, y el paso 8 de
> la Guía). Es idempotente y no agrega rutas hacia tu LAN. Los pasos de abajo
> son el equivalente a mano.

1. **WireGuard → +** → nombre `wg1`, `listen-port 13231` (el router inicia la
   conexión, no hace falta abrir puertos en el ISP).
2. **IP → Addresses → +** → `10.50.50.Y/24` · Interface `wg1`
   (la IP que generó la app: tarjeta *IP del túnel*).
3. **WireGuard → Peers → +** dentro de `wg1`:
   - **Public Key:** la del **servidor VPS** (la trae la app al registrar; en
     `vpn_config.peerPublicKey`).
   - **Endpoint:** `5.161.88.42` puerto `1234`.
   - **Allowed Address:** `10.50.50.0/24` ← **obligatorio** (vuelta hacia el
     hub y hacia los teléfonos). La red de antenas **no** va acá: es local al
     router (en netmap se traduce con la regla NAT, §6.2).
   - **Persistent Keepalive:** el que muestra la app
     (`vpn_config.persistentKeepalive`, por defecto `25 s`).
4. **IP → Routes:** **no agregues ninguna ruta hacia tu red local.** La IP
   `10.50.50.Y/24` ya crea la ruta **conectada** `10.50.50.0/24` en `wg1`, y la
   red de antenas es local al router: mandarla por `wg1` corta la LAN.
   *Si quedó una ruta vieja `10.10.X.0/24 → gateway wg1`, borrala. En modo
   netmap la traducción la hace la regla NAT (§6.2), no una ruta.*
5. **IP → Firewall → Filter:** aceptar `in-interface=wg1` y
   `established,related` **arriba** de cualquier `drop`. (El router inicia la
   conexión al VPS, así que no hace falta abrir puertos en el ISP; el
   `listen-port` de `wg1` es `13231`, distinto del `1234` del VPS.)
   > El script generado identifica cada regla por su `comment` y la sube con
   > `move … destination=0`: así no se duplica al repasarlo y funciona aunque
   > la cadena esté vacía (`place-before` puede fallar en ese caso).

### 6.2 En modo netmap (una sola regla)
```routeros
/ip firewall nat add chain=dstnat in-interface=wg1 \
  dst-address=10.10.X.0-10.10.X.255 action=netmap \
  to-addresses=192.168.1.0-192.168.1.255 place-before=0 \
  comment="StarkGo netmap"
```
> ⚠️ **Tiene que ser la RED COMPLETA** (`.0`–`.255`): si ponés el rango de hosts
> (`.1`–`.254`) RouterOS v7 responde
> *`failure: netmap action requires to-address be whole network`*.
> La app genera el comando ya con el rango completo.
> La app te da este comando **ya completado** con tus datos (tarjeta *Tu red
> local* → *Uso NAT (netmap)*). Se pega **una sola vez**.
> Con eso `10.10.X.20` llega al equipo que está en `192.168.1.20`, en **todos
> los puertos** (http, https, ssh, ICMP). Tu red local y tu DHCP quedan igual.

### 6.3 Modo normal vs netmap

| | Modo normal (sin netmap) | Modo netmap |
|---|---|---|
| Subred del túnel | Tu red declarada (`192.168.10.0/24`) o la auto `10.10.X.0/24` | Siempre la auto `10.10.X.0/24` (única) |
| ¿Tu red local puede repetirse en otra empresa? | **No** (el VPS la rechaza) | **Sí** ✅ |
| Cambios en tu red | Ninguno | **Una** regla NAT por MikroTik |
| `ipatn` (colas de velocidad) | Sin cambios | Sin cambios (sigue siendo la IP real) |
| IP del MikroTik en la app | La real | La virtual (`10.10.X.1`, se autocompleta) |
| Cómo se abre una antena en la app | `192.168.1.20` | `192.168.1.20 → 10.10.X.20` |

> 🧭 **El panel del router se abre siempre por su IP del túnel** (`10.50.50.Y`):
> la tarjeta *MikroTik — WebFig* de **VPN · Antenas** usa esa dirección, que
> responde en los dos modos porque está en los AllowedIPs del teléfono. La IP
> real (o virtual) se sigue guardando en `config_mikrotik.mikrotikIp`.
>
> ⚠️ **Sin netmap tu red local tiene que ser la MISMA subred del túnel**: si tu
> red es `10.10.15.0/24` y el VPS te asignó `10.10.16.0/24`, el teléfono sólo
> enruta el hub + `10.10.16.0/24` y **nada de tu red responde** (ni las antenas
> ni el panel en `10.10.15.1`). La app te lo avisa con un recuadro amarillo en
> la tarjeta del MikroTik.

---

## 7. Las antenas (por dónde se abren)

- Se registran en la app como **cliente** (`clientes.ipatn`) o como
  **sectorial** (`sectoriales.ip`); la IP debe estar **dentro de tu subred de
  antenas** (`10.10.X.0/24` en netmap, o de tu red declarada en modo normal).
- **Para abrirlas remotamente:** *VPN · Antenas* → switch del túnel
  **Conectado** → tocar la antena (se abre airOS/WebFig en el WebView).
- Cada tarjeta tiene un **botón de prueba** que intenta http, https y los
  puertos `8085`/`8080` y te dice si el equipo respondió.
- El botón **"Probar la regla netmap"** (en *Configurar VPN*) prueba la IP
  virtual del **router** (`10.10.X.1`): si responde ✅, la traducción funciona.

---

## 8. Diagnóstico rápido

### 8.1 Errores al registrar el peer del MikroTik (los típicos)
La app ahora muestra el motivo **con el código HTTP** en un recuadro rojo
debajo del botón, además del aviso emergente:

| Mensaje | Causa | Solución |
|---|---|---|
| `El VPS no tiene el endpoint /wg/register-mikrotik (HTTP 404)` | `index.js` viejo en el VPS | Subir `functions/index.js` y reiniciar el servicio |
| `must point to a document, but was "…/…"` (HTTP 500) | Public Key con `/` usada como id de documento | Subir `index.js` **v2.6+** (id seguro base64url) |
| `No autorizado` / `El VPS rechazó la API Key (HTTP 401)` | La `vpsApiKey` guardada no es la que se envía | Abrir *Config. MikroTik* (la clave se carga sola) y reintentar; si el VPS no la tiene, subir `index.js` **v3.0+** |
| `Sin API Key del VPS: cargala en Config. MikroTik…` | `config_mikrotik.vpsApiKey` vacío (cuenta sin configurar) | Abrir *Config. MikroTik*: la clave se crea sola la primera vez; después **Guardar** |
| `Primero generá la IP del túnel del MikroTik` | Falta el paso previo | Tocar **Generar IP del túnel** (una sola vez, queda fija) |
| `La subred … ya está en uso por otra empresa` | Otra empresa declaró esa red | Declarar otra o activar **netmap** |
| `Esa PublicKey ya está registrada como peer dinámico` | Esa clave se usó como teléfono | Usar la Public Key de `wg1` del router |
| `No se pudo contactar al VPS (…)` | Sin internet / VPS caído / puerto 3000 cerrado | Revisar conexión y que el servicio Node esté arriba |

### 8.2 Si la antena no abre (o no entra al MikroTik)
0. **¿Tu red local es la misma subred del túnel?** Sin netmap, `subredLocal` y
   `vpn_config.redAntenas` tienen que ser la misma red (ej. ambas
   `10.10.15.0/24`). Si tu red es `10.10.15.0/24` y el VPS te dio
   `10.10.16.0/24`, el teléfono sólo enruta el hub + `10.10.16.0/24`: nada de tu
   red responde (ni las antenas ni el panel en `10.10.15.1`). Escribí la red
   correcta y **volvé a registrar**, o activá **netmap** si esa red ya está
   tomada por otra empresa. El panel del router igual entra por su **IP del
   túnel** (`10.50.50.Y`).
1. ¿El switch del túnel dice **Conectado**? (si no, activalo)
2. ¿La antena figura como *activo/en_linea* y sin el badge **"fuera de rango"**?
3. ¿Registraste el peer del MikroTik (chip verde)? → `wg show wg0` en el VPS
   debe listar tu peer con `allowed-ips` incluidos.
4. En netmap: ¿pegaste la regla NAT y "Probar la regla netmap" da ✅?
5. ¿El firewall del MikroTik deja pasar `in-interface=wg1`?

### 8.3 Comandos útiles en el MikroTik
> 🛠️ **Atajo:** los comandos de revisión, WebFig (`www`), firewall, rutas y
> pruebas están listos para pegar (con los valores completados) en
> **`MIKROTIK_COMANDOS_TUNEL.md`**. Abajo, la versión corta.

```routeros
/interface wireguard print
/interface wireguard peers print        # tu peer hacia el VPS (handshake)
/ip address print                       # 10.50.50.Y/24 en wg1
/ip route print                         # ruta 10.10.X.0/24 -> wg1 (modo normal)
/ping 10.10.X.1 count=3                 # IP virtual del router (netmap)
/ping 192.168.1.20 count=3              # la antena real, desde el router
/ip firewall nat print                  # regla netmap
/ip firewall filter print
```

---

## 9. Qué NO es túnel (dónde buscar cada cosa)

| Tema | Dónde |
|---|---|
| **Túnel**: IPs, peers, netmap, subredes de antenas, acceso remoto | **este manual** |
| En la app: claves, IP del MikroTik, peer del MikroTik, red local, netmap | Pantalla **Configurar VPN** |
| En la app: datos del router, API Key, scheduler, script, portal de morosos, regla de bloqueo | Pantalla **Config. MikroTik** |
| Portal de pago para morosos (hotspot + bindings) | `PORTAL_MOROSOS.md` |
| 🛡️ Blindar TU teléfono para que el portal no te pida ficha/PIN | `BLINDAJE_ADMIN.md` |
| 🔑 «Olvidé mi contraseña» + plantillas de correo en español | `PASSWORD_RESET.md` |
| 📌 Ver la IP que el MikroTik le dio a una antena (leases DHCP) | `LEASES_MIKROTIK.md` |
| Pagos con tarjeta/PSE (Rapid) | `VPS_RAPID_PAGOS.md` |
| Pagos con tarjeta/PSE/efectivo (ePayco) | `EPAYCO_INSTRUCCIONES.md` |
| Mercado Pago solo en Colombia (país del teléfono) | `PASARELAS_POR_PAIS.md` |
| Pagos con PayPal | `PAYPAL_INSTRUCCIONES.md` |
| Precios y tasa USD→COP | `PRECIOS_TASA_CAMBIO.md` |
| Planes y campo `plan` (vouchers) | `VPS_INSTRUCCIONES.md` |
| Historial del módulo VPN (versión anterior) | `VPN_INSTRUCCIONES.md` |

> 📌 **Resumen de una línea:** todo lo que empiece con `10.50.50.x`
> (teléfonos/MikroTik), `10.10.X.0/24` (antenas por el túnel) o *netmap* se
> configura en **Configurar VPN**; lo demás del router y la mora, en
> **Config. MikroTik**.




