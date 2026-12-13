# 🛠️ Comandos para revisar el túnel y WebFig EN EL MIKROTIK

> Pegá estos bloques en **Winbox → New Terminal** (o por SSH) en tu MikroTik.
> Están pensados para tu caso: router con **`10.50.50.15/24` en `wg1`**, hub en
> `5.161.88.42:1234` (el VPS es `10.50.50.1`) y la subred de antenas que te
> asignó el VPS. Si algún valor cambia, reemplazalo.
>
> ⚠️ **WireGuard existe desde RouterOS v7.** En v6 no hay `/interface wireguard`.
>
> ⌨️ **Cómo pegar sin que falle (el error `syntax error` casi siempre es esto):**
> pegá el bloque **completo de una sola vez** en **Winbox → New Terminal** (o por
> SSH), con un solo Ctrl+V. Si lo pegás de a pedazos, las líneas que terminan en
> `\` y los `:if (...) do={ }` multi-línea se cortan a la mitad y RouterOS tira
> `syntax error` / `expected end of command`. Si quedó algo a medias, mirá
> `/interface wireguard print`, `/ip address print` y `/ip firewall filter print`,
> y volvé a pegarlo entero: **el script es idempotente**, no duplica nada.
> Los `#` van solos en su línea: nunca los pongas al final de un comando.

---

## 0. Antes de empezar: sacá estos 4 datos

| Dato | Dónde lo ves | Tu caso |
|---|---|---|
| IP del túnel del MikroTik | App → *Configurar VPN* → "IP del túnel del MIKROTIK" (o `config_mikrotik.mikrotikTunelIp`) | `10.50.50.15` |
| Public Key del **servidor** | App → *Configurar VPN* → "Public key del servidor" (`vpn_config.peerPublicKey`) | `…` |
| Subred del túnel (antenas) | App → *VPN · Antenas* → badge de **Antenas** (`vpn_config.redAntenas`) | `10.10.16.0/24` (a corregir) |
| IP de tu **teléfono** en el túnel | App → *Configurar VPN* → "Tu IP" (`vpn_config.address`) | `10.50.50.X` |

---

## 1. Revisión completa (pegá todo de una vez)

```routeros
:put "===== VERSION ====="
/system resource print
:put "===== SERVICIOS (www = WebFig) ====="
/ip service print
:put "===== INTERFAZ wg1 ====="
/interface wireguard print detail
:put "===== PEER (hacia el VPS) ====="
/interface wireguard peers print detail
:put "===== IPs ====="
/ip address print
:put "===== TODAS LAS RUTAS ====="
/ip route print
:put "===== PING AL HUB (10.50.50.1) ====="
/ping 10.50.50.1 count=3
:put "===== FIREWALL INPUT (con contadores) ====="
/ip firewall filter print stats
:put "===== FIREWALL NAT ====="
/ip firewall nat print
```

### Qué tiene que decir cada salida

| Bloque | ✅ Bien | ❌ Mal → qué significa |
|---|---|---|
| **VERSION** | `7.x` | `6.x` → no hay WireGuard: actualizá RouterOS |
| **SERVICIOS** | `www` `port=80`, `www-ssl` `port=443`, `api` `port=8728`, `api-ssl` `port=8729`, todos con `disabled=no` | Cualquiera en `disabled=yes` → el ping contesta pero el panel/API no responde (§2, bloque completo) |
| **wg1** | `name=wg1`, tiene `private-key` y `public-key` | No existe `wg1` → falta crear la interfaz (Guía, paso 1) |
| **PEER** | `public-key` = la del servidor, `endpoint-address=5.161.88.42`, `endpoint-port=1234`, `allowed-address=10.50.50.0/24`, `persistent-keepalive=25s` | Si `allowed-address` está vacío o `last-handshake` nunca aparece → el túnel no sube |
| **PEER (conexión)** | `last-handshake: 5s` / `current-endpoint-address` con la IP del VPS, `rx`/`tx` > 0 | Sin `last-handshake` → no hay handshake (ver §5) |
| **IPs** | `10.50.50.15/24` en `wg1` **y esa misma IP en la app** (`config_mikrotik.mikrotikTunelIp`) | Si el router tiene **otra** IP (ej. `.14`) el VPS descarta sus paquetes: el handshake anda pero el ping al hub da 100% loss → **§6.1** |
| **RUTAS** | Solo lo que necesites (§4) | Una ruta `10.10.X.0/24` de más puede romper la LAN |
| **PING al hub** | `3 packets transmitted, 3 received, 0% packet loss` | 100% loss → el peer no está arriba |
| **FIREWALL INPUT** | Hay un `accept` para `in-interface=wg1` **antes** de cualquier `drop` | Si el `drop` está arriba → WebFig y el API quedan bloqueados (§3) |

## 2. Abrir el panel del router: WebFig (`www` 80/443) + API (8728/8729)

WebFig es el servicio **`www`** (80) y **`www-ssl`** (443); la API es **`api`**
(8728) y **`api-ssl`** (8729). El teléfono entra desde `10.50.50.x`, así que el
`address` ("Available From") de cada servicio tiene que incluir el túnel.
Si están en `disabled=yes` el túnel igual anda (el **ping contesta**) pero la
app **no abre el panel**: la conexión se rechaza (`Connection refused`).

### Bloque completo — pegá TODO esto de una sola vez

> 🎯 **Un solo pegado**: Ctrl+V en **WinBox → New Terminal** (o por SSH) con el
> bloque entero. Cada comando va en **su propia línea y es corto**, para que el
> terminal no corte ninguna línea al medio. **Es idempotente**: si lo pegás
> otra vez no duplica nada (un `set` sólo reescribe el valor).

```routeros
# WebFig: HTTP (80) y HTTPS (443)
/ip service set www     disabled=no port=80
/ip service set www-ssl disabled=no port=443
# API: la usan "Panel en vivo" y "Conexión Local"
/ip service set api     disabled=no port=8728
/ip service set api-ssl disabled=no port=8729
# Origen permitido: el túnel + TU red local (⚠️ cambiá 10.10.15.0/24 por la tuya)
/ip service set www     address=10.50.50.0/24,10.10.15.0/24
/ip service set www-ssl address=10.50.50.0/24,10.10.15.0/24
/ip service set api     address=10.50.50.0/24,10.10.15.0/24
/ip service set api-ssl address=10.50.50.0/24,10.10.15.0/24

# (opcional) FTP: sólo si subís la página del hotspot desde la app
/ip service set ftp disabled=no
/ip service set ftp address=10.50.50.0/24,10.10.15.0/24
```

**Verificar (mismo pegado, justo después del bloque):**

```routeros
/ip service print where name~"www|api|ftp"
/tool fetch url="http://10.50.50.15/" dst-path=starkgo-webfig.tmp
/file remove starkgo-webfig.tmp
```

Tiene que quedar `www` `port=80`, `www-ssl` `port=443`, `api` `port=8728`,
`api-ssl` `port=8729`, todos con la columna **`disabled` en `no`**; y el `fetch`
**no** puede responder `failure: connection refused`.

> 🚫 **Lo que NO hay que hacer:** pegar todo en **un solo renglón larguísimo**.
> RouterOS no tiene comodines (`/ip service set www,api …` no existe) y el
> terminal corta el renglón a ~74 caracteres: te queda `service set www …` y
> devuelve **`bad command name service`** (justo el error que te comiste). Por
> eso van en líneas cortas: **este bloque ES el comando completo** — un `set`
> por servicio es lo mínimo que acepta RouterOS.

**Notas:**

- `address` es la **lista de orígenes permitidos**: `10.50.50.0/24` es el túnel
  (todos tus teléfonos) y `10.10.15.0/24` **es un ejemplo**: poné TU red local
  (mirala con `/ip address print`, es la que tiene la interfaz `bridge`/`ether`;
  de fábrica suele ser `192.168.88.0/24`, en tu caso puede ser `192.168.30.0/24`).
  Si la omitís, **WebFig deja de abrir desde la LAN** (WinBox/8291 y SSH no se
  afectan, así que siempre podés entrar a corregirlo).
- ¿Preferís no restringir el origen? Borrá las 4 líneas de `address=` (o poné
  `address=""`): el firewall sigue filtrando por `in-interface=wg1` (§3).
- 🛠️ **El script de la app ya trae este bloque** (paso 5). Si pegaste el script
  de *Guía de configuración → ¿Preferís terminal?* o de *Configurar VPN → Ver
  script*, no hace falta pegar nada aparte: ya quedó `www`, `www-ssl`, `api` y
  `api-ssl` abiertos al túnel (y a tu red local si la declaraste).
- Si preferís **solo** WebFig y no el resto del tráfico, en el firewall alcanza
  con abrir el puerto 80 (§3, regla "WebFig").
- **`www-ssl` (443)** requiere un certificado. Si lo querés, en este orden (el
  certificado tarda unos segundos en quedar `status: ok`; si lo asignás antes,
  el `set www-ssl` falla):
  ```routeros
  # 1) Plantilla con SAN por IP (el common-name solo ya no lo aceptan los navegadores)
  /certificate add name=starkgo common-name=10.50.50.15 subject-alt-name=IP:10.50.50.15
  # 2) Firmarla (autofirmada) y ESPERAR a que diga status: ok
  /certificate sign starkgo days-valid=3650
  /certificate print
  # 3) Recién ahora asignarla al servicio
  /ip service set www-ssl certificate=starkgo disabled=no
  ```
  Si `sign` te pide una CA, creala antes **sin `key-usage`** (`ca` **no** es un
  valor válido y el comando corta con `invalid value`):
  `/certificate add name=starkgo-ca common-name=starkgo-ca` →
  `/certificate sign starkgo-ca` → `/certificate sign starkgo ca=starkgo-ca`.
  La app prueba `http://10.50.50.15`, después `:8085` y por último
  `https://10.50.50.15`: con `www` (80) ya alcanza, el 443 es un extra.
- En RouterOS **v6** los nombres son los mismos (`/ip service set www disabled=no`).

### 2.1 Panel en vivo y alertas de antenas (RAM/CPU/Mbps)

La pantalla **Panel en vivo** (dentro de *VPN · Antenas*) no usa WebFig: entra
por la **API 8728** a la IP del túnel (`10.50.50.15`) con el usuario/clave que ya
están guardados en la app. Con eso lee, cada 2 s:

| Qué | Comando que usa el panel |
|---|---|
| RAM / CPU / uptime / versión | `/system/resource/print` |
| Mbps de la WAN y por puerto | `/interface/print` (delta de `rx-byte`/`tx-byte`) |
| Interfaz WAN (ruta por defecto) | `/ip/route/print` + `/ip/address/print` |
| Antenas conectadas | `/ip/dhcp-server/lease/print` + tabla inalámbrica |
| Antenas con IP fija | `/ping` (respaldo, para no dar falsas alarmas) |

Para que funcione tienen que estar **las dos cosas** de arriba:

```routeros
# 1) API habilitada y permitida desde el túnel
/ip service set api disabled=no port=8728 address=10.50.50.0/24,10.10.15.0/24

# 2) El firewall deja entrar el 8728 por wg1 (antes de cualquier drop)
/ip firewall filter add chain=input action=accept protocol=tcp dst-port=8728,8729 in-interface=wg1 place-before=0 comment="StarkGo API"

# 3) Verificar
/ip service print where name=api
/ip firewall filter print where comment~"StarkGo API"
```

> 📌 Si el panel dice **"El MikroTik no contestó en 12 s"**, el 90 % de las veces
> falta el paso 2 (la regla del firewall): el servicio está prendido pero los
> paquetes que entran por `wg1` caen en el `drop`.

---

## 3. Firewall del MikroTik (que el túnel entre y WebFig responda)

Primero mirá cómo está la cadena de entrada. **El problema típico**: hay un
`drop` para `input` y el tráfico del túnel cae ahí.

```routeros
# 0) Estado actual, con contadores (para ver si algo pega y se descarta)
/ip firewall filter print stats

# 1) ¿Ya existe la regla del túnel?
/ip firewall filter print where comment~"StarkGo"
```

Si **no** existe un `accept` para `wg1`, agregalo **arriba de todo** (`place-before=0`,
así queda antes de cualquier `drop`) — una línea por comando:

```routeros
/ip firewall filter add chain=input action=accept in-interface=wg1 place-before=0 comment="StarkGo wg1"
/ip firewall filter add chain=input action=accept connection-state=established,related place-before=0 comment="StarkGo establecido"
/ip firewall filter add chain=input action=accept protocol=udp dst-port=13231 place-before=0 comment="StarkGo wg1 13231/udp"
```

> 📌 **Si usás el script que genera la app**, estas tres reglas ya vienen creadas
> con esos `comment` exactos: **no las agregues de nuevo**, se duplican.

Alternativa **más cerrada** (solo WebFig + API desde el túnel):

```routeros
/ip firewall filter add chain=input action=accept protocol=tcp dst-port=80,443,8085 in-interface=wg1 place-before=0 comment="StarkGo WebFig"
/ip firewall filter add chain=input action=accept protocol=tcp dst-port=8728,8729 in-interface=wg1 place-before=0 comment="StarkGo API"
/ip firewall filter add chain=input action=accept connection-state=established,related place-before=0 comment="StarkGo establecido"
```

Verificar (las reglas StarkGo tienen que estar **antes** del `drop`):

```routeros
/ip firewall filter print
```

Limpiar duplicados (si pegaste varias veces el mismo bloque): mirá los números y
borrá los repetidos, o todos y volvé a pegar una vez:

```routeros
/ip firewall filter print where comment~"StarkGo"
/ip firewall filter remove [find where comment="StarkGo WebFig"]
```

> ⌨️ **No pegues comentarios `#` en la misma línea** en el terminal: RouterOS
> responde `expected end of command`. Los `#` van solo en scripts `.rsc`.
> Para borrar una regla por número: `/ip firewall filter print` (mirá el índice)
> y después, en otra línea limpia, `/ip firewall filter remove 3`.
> Si la regla está marcada con `I` (invalid, ej. `in-interface=*8` de una interfaz
> que ya no existe) se puede borrar sin problema: no está haciendo nada.

> 📌 El puerto **UDP 1234** es el del **VPS**: el router es el **cliente** y sale
> hacia `5.161.88.42:1234`, así que no hace falta abrirlo en `input`. La regla
> que sí importa es la de `established,related` (por ahí vuelven los paquetes del
> hub) y el `accept` de `in-interface=wg1`.

### 3.1 "El túnel anda pero no veo las antenas / cámaras"

Síntoma: `/ping 10.50.50.1` responde y WebFig abre por `10.50.50.15`, pero una
antena por su IP de LAN (ej. `10.10.15.20`) no abre.

**Por qué:** las reglas de arriba son de la cadena **`input`**: sirven para
*entrar al router*, no para *atravesarlo*. El tráfico del teléfono hacia la LAN
pasa por la cadena **`forward`**. En la config de fábrica de MikroTik el `drop`
de `forward` solo mira `in-interface-list=WAN`, así que normalmente **no** hace
falta nada; pero si tu `forward` tiene un `drop` general, esto es lo que falta:

```routeros
/ip firewall filter print where chain=forward
/ip firewall filter add chain=forward action=accept in-interface=wg1 place-before=0 comment="StarkGo forward wg1"
/ip firewall filter add chain=forward action=accept out-interface=wg1 connection-state=established,related place-before=0 comment="StarkGo forward vuelta"
```

- La 1ª deja pasar lo que llega del túnel hacia tu LAN (teléfono → antena).
- La 2ª es la vuelta (antena → teléfono) si tu `forward` no tiene ya la regla de
  `established,related`.
- Si usás **netmap** (§4.1) las dos siguen siendo necesarias.



## 4. Rutas: lo que tiene que existir (y lo que NO)


`10.50.50.0/24` ya es una ruta **conectada** por tener la IP en `wg1`: con eso el
router alcanza el hub (`10.50.50.1`) y devuelve a los teléfonos. No hay que
agregar nada más para eso.

```routeros
# ¿Qué rutas tenés? (mirá las que empiezan con 10.10 / 10.50.50)
/ip route print
/ip address print where interface=wg1
```

| Tu modo | Qué hacer con las rutas |
|---|---|
| **Normal** (tu red local = la subred del túnel, ej. `10.10.15.0/24` las dos) | **Nada**: tu LAN es `connected`. Una ruta `10.10.15.0/24 → wg1` de más puede romper el acceso local. |
| **Normal con subred distinta** (tu red `10.10.15.0/24`, túnel `10.10.16.0/24`) | No sirve ninguna ruta: arreglá la subred en la app y volvé a registrar (queda `10.10.16.0/24` → `10.10.15.0/24`). |
| **Netmap** | **No** agregues ruta: se traduce con NAT (§4.1). Borrá la ruta `10.10.X.0/24 → wg1` si la habías agregado. |

### 4.1 Regla netmap (solo si usás netmap)

Traduce las IP "virtuales" del túnel (misma última octeta) a tu red real.
⚠️ **Tiene que ser la red COMPLETA** (`.0`–`.255`): con el rango de hosts
(`.1`–`.254`) RouterOS v7 responde
*`failure: netmap action requires to-address be whole network`*.

```routeros
/ip firewall nat add chain=dstnat in-interface=wg1 dst-address=10.10.16.0-10.10.16.255 action=netmap to-addresses=10.10.15.0-10.10.15.255 place-before=0 comment="StarkGo netmap"
/ip firewall nat print
```

Con eso: `10.10.16.20` → tu antena `10.10.15.20`, y `10.10.16.1` → tu router
(`10.10.15.1`). Igual el router siempre se abre por `10.50.50.15`.

> Si borrás la ruta vieja que apuntaba a `wg1` (`/ip route remove [find where dst-address="10.10.15.0/24"]`),
> revisá dos veces antes de ejecutar: si te equivocás podés perder la LAN. Mejor
> mirá primero `/ip route print` y borrá por número.

---

## 5. Pruebas de conectividad (de adentro hacia afuera)

```routeros
# 1) ¿El router llega al hub del VPS? (lo más importante)
/ping 10.50.50.1 count=5

# 2) ¿Llega al TELÉFONO por el túnel? (poné la IP del teléfono de la tabla del §0)
/ping 10.50.50.20 count=5

# 3) ¿Llega a una antena de tu red local? (prueba la LAN, no el túnel)
/ping 10.10.15.20 count=3

# 4) ¿El router alcanza el VPS por el túnel? (baja el índice del servicio)
/tool fetch url="http://10.50.50.1:3000/" mode=http dst-path=starkgo-test.tmp
/file remove starkgo-test.tmp

# 5) Contadores del firewall mientras probás desde el teléfono
/ip firewall filter print stats

# 6) Mientras tocás la tarjeta WebFig en el teléfono: ¿llega la conexión?
/ip firewall connection print

# 7) (opcional) ver los paquetes que entran por wg1 al puerto 80
/tool sniffer quick interface=wg1 port=80
```

Cómo se lee:

| Resultado | Significa |
|---|---|
| (1) responde | El túnel está arriba: peer, claves y ruta del hub OK |
| (1) 100% loss | El peer no está subiendo → revisá `public-key` del servidor, `endpoint`, `allowed-address=10.50.50.0/24` y que el router tenga internet |
| (2) responde | El teléfono está conectado y el enrutado entre ambos anda |
| (4) `status: finished` | El router sale por el túnel hacia el VPS (WebFig debería abrir) |
| (5) sube el `drop` de `input` | La regla `StarkGo wg1` no está antes del `drop` → `place-before=0` |
| (6) aparece `10.50.50.X → 10.50.50.15:80` | Los paquetes del teléfono **llegan** al router: si no ves WebFig, el problema es el servicio `www` (§2), no el túnel |
| (6) no aparece nada | El tráfico no está saliendo del teléfono o el VPS no lo reenvía → verificá `allowedIps` de `vpn_config` y `/wg/diag` en el VPS |

---

## 6. Tabla rápida: WebFig no abre

| Síntoma | Causa | Arreglo |
|---|---|---|
| `/ping 10.50.50.1` da 100% loss | Peer del túnel mal o sin internet | §1 bloque PEER; claves/endpoint |
| El ping al hub funciona, WebFig no | Servicio `www` en `disabled=yes` | Pegá el bloque completo de §2 (`/ip service set www disabled=no port=80`) |
| Con WinBox/8291 entrás pero el panel web (80/443) no abre | `www`/`www-ssl` apagados: WinBox es otro servicio | §2, bloque completo |
| `www` habilitado pero la conexión se corta | `address` del servicio no incluye el túnel | `address=10.50.50.0/24` (§2) |
| Sigue sin abrir y en `print stats` sube el `drop` | El `accept` de `wg1` está después del `drop` | `/ip firewall filter add ... place-before=0` |
| Abre por `10.50.50.15` pero no por `10.10.15.1` | Es lo esperado sin netmap: esa IP es de tu LAN, el túnel no la enruta | Usá `10.50.50.15` o activá netmap (§4.1) |
| No podés abrir el panel ni desde la LAN | WebFig deshabilitado en el router | `/ip service set www disabled=no` y probá desde la PC |
| `www-ssl` no se deja habilitar | Falta el certificado | §2 (crear y firmar el certificado) |

---

### 6.1 Handshake OK pero el ping al hub da 100% loss → la IP no coincide

Es el caso clásico y **no es el firewall**: WireGuard hace el handshake con
cualquier peer conocido, pero **descarta los datos** cuyo IP de origen no esté
en los `AllowedIPs` de ese peer (`10.50.50.15/32, <subred>` en el VPS).

Síntoma típico en el router:

```text
/ip address print
2 10.50.50.14/24    10.50.50.0    wg1      ← el router usa .14
/interface wireguard peers print detail
  ... rx=10.7KiB tx=23.8KiB last-handshake=5s   ← el túnel está VIVO
/ping 10.50.50.1 count=3
    sent=3 received=0 packet-loss=100%          ← y sin embargo no pasa nada
```

La app/VPS lo tienen registrado como **`10.50.50.15`**
(`config_mikrotik.mikrotikTunelIp`), así que los paquetes salen con origen
`.14` y el VPS los tira. **Arreglo: que el router use la IP que registró la app.**

```routeros
# 1) Confirmá la IP que espera el VPS (la de la app / config_mikrotik.mikrotikTunelIp)
#    y poné ESA en el router:
/ip address remove [find where address="10.50.50.14/24"]
/ip address add address=10.50.50.15/24 interface=wg1

# 2) Verificá
/ip address print where interface=wg1
/ping 10.50.50.1 count=3
```

- ✅ Debe responder `3 received, 0% packet loss` (el hub está en `10.50.50.1`).
- Si al revés preferís dejar el router en `.14`: en la app *Configurar VPN* →
  **Generar IP del túnel** → **Registrar el MikroTik** (el VPS pasa a esperar
  `.14`), pero es más rápido el cambio en el router.

> 🧠 Regla de oro: **la IP de `wg1` en el MikroTik tiene que ser exactamente la
> misma** que muestra la app en *Configurar VPN → "IP del túnel del MIKROTIK"*.

---

## 7. Bloque "dejar el panel listo" (mínimo, una sola vez)

Deja abierto **todo** lo que usa la app: WebFig por HTTP (80) y HTTPS (443) y la
API (8728/8729), permitiendo el origen del túnel y tu red local. Es el mismo
bloque de §2 más el firewall.

```routeros
# 1) Servicios del panel: WebFig (www/www-ssl) + API (api/api-ssl)
#    ⚠️ 10.10.15.0/24 = reemplazala por TU red local (/ip address print)
/ip service set www     disabled=no port=80
/ip service set www-ssl disabled=no port=443
/ip service set api     disabled=no port=8728
/ip service set api-ssl disabled=no port=8729
/ip service set www     address=10.50.50.0/24,10.10.15.0/24
/ip service set www-ssl address=10.50.50.0/24,10.10.15.0/24
/ip service set api     address=10.50.50.0/24,10.10.15.0/24
/ip service set api-ssl address=10.50.50.0/24,10.10.15.0/24

# 2) Firewall: aceptar el túnel ANTES de cualquier drop
/ip firewall filter add chain=input action=accept in-interface=wg1 place-before=0 comment="StarkGo wg1"
/ip firewall filter add chain=input action=accept connection-state=established,related place-before=0 comment="StarkGo establecido"

# 3) Revisar que quedó bien
/ip service print where name~"www|api"
/ip firewall filter print where comment~"StarkGo"
/ping 10.50.50.1 count=3
```

> 🛠️ **El script de la app ya trae el paso 1 y el 2**: esto es sólo para
> hacerlo a mano. Si ya pegaste el script de *Guía de configuración* o de
> *Configurar VPN → Ver script*, no hace falta repetirlo.

Después, desde el teléfono: **VPN · Antenas** → tarjeta **MikroTik — WebFig**
(debe mostrar `10.50.50.15 · por el túnel`). Usuario/clave: los de
`config_mikrotik.mikrotikUser` / `mikrotikPass`.

> 🔁 Si además querés crear pines/vouchers por el túnel: *Config. MikroTik →
> Conexión Local* → botón **"Usar IP del túnel · 10.50.50.15"**; el servicio
> `api` (8728) ya queda habilitado con el bloque de arriba (§2).


---

## 8. Bloque único: crear **o** corregir todo de una vez (idempotente)

> Este es el bloque para un router **nuevo** o para **reparar** uno que no
> handshakea. Es el mismo molde del script que genera la app
> (`MikrotikTunelScript`), con dos diferencias: **corrige** el peer si ya existe
> (no solo lo crea) y **imprime la Public Key** al final.
>
> Reglas para que no falle:
> 1. **RouterOS v7+** (en v6 no existe `/interface wireguard`).
> 2. **Pegar TODO de una vez** (un solo Ctrl+V) en *Winbox → New Terminal*.
> 3. **Sin `\`** y **sin `;`**: una orden por línea, los `#` solos en su línea.
> 4. Cambiá **solo** `IP_TUNEL` (y el nombre de la interfaz si querés otra).

Reemplazá `IP_TUNEL` por la IP que muestra la app (*Configurar VPN → "IP del
túnel del MIKROTIK"*, ej. `10.50.50.17`) y pegá:

```routeros
# ══════════════════════════════════════════════════════════════
#  StarkGo · MikroTik wg1 → VPS  (RouterOS v7+)
#  Idempotente: se puede volver a pegar sin duplicar nada.
# ══════════════════════════════════════════════════════════════

# 1) Interfaz wg1 (se crea SOLO si no existe)
:if ([:len [/interface wireguard find name=wg1]] = 0) do={
  /interface wireguard add name=wg1 listen-port=13231
}

# 2) IP del MikroTik dentro del túnel (crea la ruta conectada 10.50.50.0/24)
:if ([:len [/ip address find interface=wg1 address="IP_TUNEL/24"]] = 0) do={
  /ip address add address=IP_TUNEL/24 interface=wg1
}

# 3) Peer hacia el VPS: se crea si falta y se CORRIGE si ya existe
:if ([:len [/interface wireguard peers find interface=wg1]] = 0) do={
  /interface wireguard peers add interface=wg1 public-key="j5U85kIUiw6lQTUYly37lMRuWhCPiNJ6BQv4Rk2c2Rs=" endpoint-address=5.161.88.42 endpoint-port=1234 allowed-address=10.50.50.0/24 persistent-keepalive=25s
}
:if ([:len [/interface wireguard peers find interface=wg1]] > 0) do={
  /interface wireguard peers set [find interface=wg1] public-key="j5U85kIUiw6lQTUYly37lMRuWhCPiNJ6BQv4Rk2c2Rs=" endpoint-address=5.161.88.42 endpoint-port=1234 allowed-address=10.50.50.0/24 persistent-keepalive=25s disabled=no
}

# 4) Firewall: aceptar el túnel ARRIBA de cualquier drop
:if ([:len [/ip firewall filter find comment="StarkGo wg1"]] = 0) do={
  /ip firewall filter add chain=input in-interface=wg1 action=accept comment="StarkGo wg1"
  /ip firewall filter move [/ip firewall filter find comment="StarkGo wg1"] destination=0
}
:if ([:len [/ip firewall filter find comment="StarkGo wg1 13231/udp"]] = 0) do={
  /ip firewall filter add chain=input protocol=udp dst-port=13231 action=accept comment="StarkGo wg1 13231/udp"
  /ip firewall filter move [/ip firewall filter find comment="StarkGo wg1 13231/udp"] destination=0
}
:if ([:len [/ip firewall filter find comment="StarkGo establecido"]] = 0) do={
  /ip firewall filter add chain=input connection-state=established,related action=accept comment="StarkGo establecido"
  /ip firewall filter move [/ip firewall filter find comment="StarkGo establecido"] destination=0
}

# 5) Panel del router: WebFig (www/www-ssl) y API (api/api-ssl) al túnel.
#    Sin esto el ping contesta pero la app NO abre el panel.
#    ⚠️ 10.10.15.0/24 = reemplazala por TU red local (/ip address print)
/ip service set www     disabled=no port=80
/ip service set www-ssl disabled=no port=443
/ip service set api     disabled=no port=8728
/ip service set api-ssl disabled=no port=8729
/ip service set www     address=10.50.50.0/24,10.10.15.0/24
/ip service set www-ssl address=10.50.50.0/24,10.10.15.0/24
/ip service set api     address=10.50.50.0/24,10.10.15.0/24
/ip service set api-ssl address=10.50.50.0/24,10.10.15.0/24

# 6) Resultado: copiá la Public Key y pasala por la app
:put "================ RESULTADO ================"
:put ("Public Key de wg1: " . [/interface wireguard get [find name=wg1] public-key])
/ip address print where interface=wg1
/interface wireguard peers print detail

# 7) ¿Ya hay túnel? (0 % loss = sí)
/ping 10.50.50.1 count=3
```

### Qué hacer con la salida

| Salida | Significa | Acción |
|---|---|---|
| `Public Key de wg1: …` | la clave real del router | si **no** es la que tiene registrada la app, pegala en *Configurar VPN → "PUBLIC KEY DE TU MIKROTIK (wg1)"* → **Registrar el MikroTik en el VPS** |
| `/ping 10.50.50.1` → `3 received, 0%` | **el túnel está arriba** ✅ | nada más |
| `/ping … 100%` pero `print detail` muestra `rx/tx > 0` | clave distinta o IP distinta | registrar la Public Key en la app |
| `/ping … 100%` y `rx/tx = 0` | no sale nada | verificar default route / `/ping 8.8.8.8` |
| `no such item` en el paso 1 | RouterOS v6 (no hay WireGuard) | actualizar RouterOS |

> ⚠️ Si `wg1` ya tenía **otra** IP (por ejemplo `.14` cuando la app espera `.17`),
> agregar la nueva deja las dos y el VPS descarta los paquetes (§6.1). Borrá la
> vieja antes:
>
> ```routeros
> /ip address print where interface=wg1
> /ip address remove [find interface=wg1 address!="IP_TUNEL/24"]
> ```


