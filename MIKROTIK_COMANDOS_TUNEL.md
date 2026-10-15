# 🛠️ Comandos para revisar el túnel y WebFig EN EL MIKROTIK

> Pegá estos bloques en **Winbox → New Terminal** (o por SSH) en tu MikroTik.
> Están pensados para tu caso: router con **`10.50.50.15/24` en `wg1`**, hub en
> `5.161.88.42:1234` (el VPS es `10.50.50.1`) y la subred de antenas que te
> asignó el VPS. Si algún valor cambia, reemplazalo.
>
> ⚠️ **WireGuard existe desde RouterOS v7.** En v6 no hay `/interface wireguard`.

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
| **SERVICIOS** | `www` con `port=80` y `disabled=no` | `www` en `disabled=yes` → WebFig no responde (paso 2) |
| **wg1** | `name=wg1`, tiene `private-key` y `public-key` | No existe `wg1` → falta crear la interfaz (Guía, paso 1) |
| **PEER** | `public-key` = la del servidor, `endpoint-address=5.161.88.42`, `endpoint-port=1234`, `allowed-address=10.50.50.0/24`, `persistent-keepalive=10s` | Si `allowed-address` está vacío o `last-handshake` nunca aparece → el túnel no sube |
| **PEER (conexión)** | `last-handshake: 5s` / `current-endpoint-address` con la IP del VPS, `rx`/`tx` > 0 | Sin `last-handshake` → no hay handshake (ver §5) |
| **IPs** | `10.50.50.15/24` en `wg1` **y esa misma IP en la app** (`config_mikrotik.mikrotikTunelIp`) | Si el router tiene **otra** IP (ej. `.14`) el VPS descarta sus paquetes: el handshake anda pero el ping al hub da 100% loss → **§6.1** |
| **RUTAS** | Solo lo que necesites (§4) | Una ruta `10.10.X.0/24` de más puede romper la LAN |
| **PING al hub** | `3 packets transmitted, 3 received, 0% packet loss` | 100% loss → el peer no está arriba |
| **FIREWALL INPUT** | Hay un `accept` para `in-interface=wg1` **antes** de cualquier `drop` | Si el `drop` está arriba → WebFig y el API quedan bloqueados (§3) |

## 2. Habilitar WebFig (el "www") y el API

WebFig es el servicio **`www`** (puerto 80). El que suele venir deshabilitado o
con restricción de origen. Ojo: **el teléfono entra desde `10.50.50.x`**, así que
si el servicio tiene un "Available From" limitado, hay que incluir el túnel.

```routeros
# 1) Ver qué hay configurado hoy (name / port / address / disabled)
/ip service print where name~"www|api|ftp|winbox"

# 2) Habilitar WebFig por HTTP (puerto 80) y permitir el origen del túnel + tu LAN
/ip service set www disabled=no port=80 address=10.50.50.0/24,10.10.15.0/24

# 3) API (lo usa "Conexión Local" para crear pines/vouchers por el túnel)
/ip service set api disabled=no port=8728 address=10.50.50.0/24,10.10.15.0/24

# 4) FTP (solo si subís la página del hotspot desde la app)
/ip service set ftp disabled=no address=10.50.50.0/24,10.10.15.0/24

# 5) Verificar y probar
/ip service print
/tool fetch url="http://10.50.50.15/" dst-path=starkgo-webfig.tmp
/file remove starkgo-webfig.tmp
```

Notas:

- `address` es una **lista de orígenes permitidos**: `10.50.50.0/24` es el túnel
  (todos tus teléfonos), `10.10.15.0/24` es tu red local. Si querés permitir
  cualquier origen, poné `address=""` (vacío) — menos seguro.
- Si preferís **solo** WebFig y no el resto del tráfico, en el firewall alcanza
  con abrir el puerto 80 (§3, regla "WebFig").
- **`www-ssl` (443)** requiere un certificado. Si lo querés:
  ```routeros
  /certificate add name=starkgo common-name=10.50.50.15 days-valid=3650 key-usage=tls-server
  /certificate sign starkgo
  /ip service set www-ssl certificate=starkgo disabled=no
  ```
  Si `sign` te pide una CA, creala antes:
  `/certificate add name=starkgo-ca common-name=starkgo-ca key-usage=ca` →
  `/certificate sign starkgo-ca` → `/certificate sign starkgo ca=starkgo-ca`.
  La app prueba primero `http://10.50.50.15` y después `:8085`: con `www` (80)
  ya alcanza, no es obligatorio el 443.
- En RouterOS **v6** los nombres son los mismos (`/ip service set www disabled=no`).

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
/ip firewall filter add chain=input action=accept in-interface=wg1 place-before=0 comment="StarkGo tunel"
/ip firewall filter add chain=input action=accept connection-state=established,related place-before=0 comment="StarkGo established"
/ip firewall filter add chain=input action=accept protocol=udp dst-port=13231 place-before=0 comment="StarkGo wg1 listen"
```

Alternativa **más cerrada** (solo WebFig + API desde el túnel):

```routeros
/ip firewall filter add chain=input action=accept protocol=tcp dst-port=80,443,8085 in-interface=wg1 place-before=0 comment="StarkGo WebFig"
/ip firewall filter add chain=input action=accept protocol=tcp dst-port=8728,8729 in-interface=wg1 place-before=0 comment="StarkGo API"
/ip firewall filter add chain=input action=accept connection-state=established,related place-before=0 comment="StarkGo established"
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
| (5) sube el `drop` de `input` | La regla `StarkGo tunel` no está antes del `drop` → `place-before=0` |
| (6) aparece `10.50.50.X → 10.50.50.15:80` | Los paquetes del teléfono **llegan** al router: si no ves WebFig, el problema es el servicio `www` (§2), no el túnel |
| (6) no aparece nada | El tráfico no está saliendo del teléfono o el VPS no lo reenvía → verificá `allowedIps` de `vpn_config` y `/wg/diag` en el VPS |

---

## 6. Tabla rápida: WebFig no abre

| Síntoma | Causa | Arreglo |
|---|---|---|
| `/ping 10.50.50.1` da 100% loss | Peer del túnel mal o sin internet | §1 bloque PEER; claves/endpoint |
| El ping al hub funciona, WebFig no | Servicio `www` en `disabled=yes` | `/ip service set www disabled=no` |
| `www` habilitado pero la conexión se corta | `address` del servicio no incluye el túnel | `address=10.50.50.0/24` |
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

## 7. Bloque "dejar WebFig listo" (mínimo, una sola vez)

```routeros
# 1) WebFig por HTTP, permitido desde el túnel y tu LAN
/ip service set www disabled=no port=80 address=10.50.50.0/24,10.10.15.0/24

# 2) Firewall: aceptar el túnel ANTES de cualquier drop
/ip firewall filter add chain=input action=accept in-interface=wg1 place-before=0 comment="StarkGo tunel"
/ip firewall filter add chain=input action=accept connection-state=established,related place-before=0 comment="StarkGo established"

# 3) Revisar que quedó bien
/ip service print where name~"www"
/ip firewall filter print
/ping 10.50.50.1 count=3
```

Después, desde el teléfono: **VPN · Antenas** → tarjeta **MikroTik — WebFig**
(debe mostrar `10.50.50.15 · por el túnel`). Usuario/clave: los de
`config_mikrotik.mikrotikUser` / `mikrotikPass`.

> 🔁 Si además querés crear pines/vouchers por el túnel: *Config. MikroTik →
> Conexión Local* → botón **"Usar IP del túnel · 10.50.50.15"**, y habilitá el
> servicio `api` (§2).


