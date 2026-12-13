# 🚑 El túnel WireGuard del VPS se cayó — cómo levantarlo (sin SSH)

> **Fecha del diagnóstico:** 07/11/2026.
> **Síntoma reportado:** *"se cayó WireGuard, ya no abren los TikTok y no puedo
> entrar al servidor"*.
> **Este documento es el runbook de recuperación.** Los otros documentos
> (`VPS_REVISAR_KEYS.md`, `CONFIGURAR_VPN.md`) sirven cuando el túnel está
> arriba; este sirve cuando está **abajo**.

---

## 1. Qué encontré (medido, no supuesto)

Todo esto se comprobó **desde tu PC**, sin entrar al VPS:

| Prueba | Resultado | Qué significa |
|---|---|---|
| `ping 5.161.88.42` | ✅ responde | El VPS está **encendido** |
| `curl http://5.161.88.42:3000/` | ✅ `"status":"StarkGo API v3.0"` + todos los `endpoints_*` | El API Node (`pm2`) **está corriendo** y al día |
| `curl /wg/info?apikey=…` | ⚠️ `"serverPublicKey":""` | `wg show wg0` **no devuelve nada** → **la interfaz `wg0` NO existe** (está abajo) |
| `curl /wg/diag?apikey=…` | ⚠️ `wg.corriendo:false`, `handshakeSegundos:null`, `rutaSubred:null`, `ipForward:"1"` | Los **archivos** están bien, la **interfaz** está caída |
| `wg/diag → mikrotik.peerEnWg0StaticConf` | ✅ `true` | El peer del MikroTik **sigue escrito** en `wg0.static.conf` (no se perdió nada) |
| `wg/diag → mikrotik.peerEnWg0Conf` | ✅ `true` | También está en el `wg0.conf` regenerado |
| `wg/diag → peersDinamicos` | `7` | Los 7 peers de teléfonos/técnicos siguen en Firestore |
| `Test-NetConnection …:22` | ❌ **cerrado** | **No se puede entrar por SSH** (también probé 2022, 2200, 2222, 22022) |
| `Test-NetConnection …:3000` | ✅ abierto | El API sí se alcanza |
| Llaves SSH en tu PC (`~/.ssh`) | ❌ no hay `id_rsa`/`id_ed25519` | El SSH lo hacés **por contraseña**, no por llave |

### Conclusión

1. **El VPS y la base de datos están bien.** No se perdió ningún peer, ni
   `wg0.interface.conf`, ni `wg0.static.conf`: `peerEnWg0StaticConf` y
   `peerEnWg0Conf` dan `true`.
2. **El único problema real es que la interfaz `wg0` no está levantada.**
   Mientras `wg0` esté abajo: el MikroTik no tiene handshake, los teléfonos no
   llegan al hub (`10.50.50.1`) ni a las antenas, y todo lo que depende del
   túnel (panel del router, hotspot, leases, la salida de los equipos por el
   VPS) queda muerto → *"no abren los TikTok"*.
3. **El puerto 22 está cerrado**, así que no podés arreglarlo por SSH. Esto es
   casi seguro parte de *"lo que hice mal ayer"* (una regla de `ufw`/firewall, un
   `sshd_config` tocado, o una política de firewall del panel del proveedor).
   Un reinicio del VPS también explica las dos cosas a la vez: `wg0` no vuelve
   sola si el servicio no está `enabled` (ver §4).

---

## 2. Paso 0 — Entrar al VPS **sin SSH** (consola web del proveedor)

El puerto 22 cerrado **no** te deja afuera del VPS: todos los proveedores tienen
una consola por el panel web (VNC), que no usa SSH ni el puerto 22.

**Hetzner Cloud** (la IP `5.161.x.x` es Hetzner Cloud):

1. <https://console.hetzner.cloud> → elegí el proyecto.
2. **Servers** → tu servidor → botón **`>_` / Console** (consola VNC en el
   navegador).
3. Esperá el prompt `login:` → usuario `root` → **tu contraseña de root**
   (la del panel; si no la tenés, **Reset** de contraseña de root en el mismo
   panel, son 2 minutos).

**DigitalOcean** (si tu VPS es de ahí):

1. <https://cloud.digitalocean.com> → **Droplets** → tu droplet → **Access** →
   **Launch Droplet Console**.

> 💡 Si la consola VNC no carga (algunos navegadores bloquean WebSocket),
> probá en Chrome/Edge en una ventana de incógnito. El *Rescue System* de
> Hetzner **no hace falta** para esto: solo hay que levantar un servicio.

### Si preferís rescatar el SSH de una

Solo si el panel tiene firewall en la nube (**Hetzner → Firewalls**, o
**DigitalOcean → Networking → Firewalls**): abrí **TCP 22** desde tu IP en ese
firewall. Eso es independiente del `ufw` del sistema y se hace sin entrar por
SSH. Si con eso el 22 vuelve a responder, ya no necesitás la consola VNC para
nada más que para levantar `wg0` (§3, que también se puede hacer por SSH).

---

## 3. Paso 1 — Levantar `wg0` (pegá esto en la consola VNC, como `root`)

```bash
# ── 0) Foto del estado ANTES de tocar nada ────────────────────────────────
wg show                      # (vacío o "Unable to access interface" = está abajo)
systemctl status wg-quick@wg0 --no-pager
ls -l /etc/wireguard/

# ── 1) Copia de seguridad de los 3 archivos del túnel ─────────────────────
cp -a /etc/wireguard /root/wireguard.bak.$(date +%F-%H%M)
ls -l /root/wireguard.bak.*        # confirmá que la copia existe

# ── 2) Levantar la interfaz (mirá si imprime algún error) ─────────────────
systemctl start wg-quick@wg0
# Si falla, el error concreto está acá:
journalctl -xeu wg-quick@wg0 --no-pager | tail -30

# ── 3) Que sobreviva a reinicios del VPS (esto es lo que faltó) ───────────
systemctl enable wg-quick@wg0

# ── 4) Rutas de las subredes de antenas + forwarding ──────────────────────
#    Con Table=off, wg-quick NO agrega estas rutas solas.
#    Tu subred de antenas (la que dice /wg/diag) es 10.10.16.0/24.
sysctl -w net.ipv4.ip_forward=1
ip route replace 10.10.16.0/24 dev wg0
#    ⚠️ Si hay más empresas con su propia subred de antenas (10.10.X.0/24),
#       repetí la línea `ip route replace 10.10.X.0/24 dev wg0` por cada una.

# ── 5) Si el peer está en el archivo pero no aplicado en vivo ─────────────
wg-quick strip wg0 > /tmp/wg0.strip && wg syncconf wg0 /tmp/wg0.strip

# ── 6) Verificación ───────────────────────────────────────────────────────
wg show wg0                    # ahora SÍ: "interface: wg0" + public key + peers
ip route show dev wg0          # tiene que aparecer 10.10.16.0/24
ss -lunp | grep 1234           # wg0 escuchando en el 1234
```

**Qué esperar:** en `wg show wg0` aparece `interface: wg0`, la `public key` del
servidor y la lista de peers. El peer del MikroTik (`8uIsK09k…lXQ=`) puede
tardar hasta **25 s** en mostrar `latest handshake` (es el `PersistentKeepalive`).

> 🔒 **NO corras** `wg-quick down wg0` "para probar", ni `POST /wg/init`, ni
> borres `wg0.conf` / `wg0.static.conf`: los archivos están **bien** y son los
> que tienen los peers. Si algo sale mal, se restaura con la copia del paso 1:
> ```bash
> cp -a /root/wireguard.bak.AAAA-MM-DD-HHMM/. /etc/wireguard/
> systemctl restart wg-quick@wg0
> ```

---

## 4. Paso 2 — Recuperar el SSH (puerto 22)

> ✅ **RESUELTO (medido en este VPS):** el `sshd` **no escucha en el 22**, escucha
> en **443**, **80** y **99** (`sshd -T` → `port 443 / port 80 / port 99`, y
> `ss -tlnp` muestra `sshd` en `:443` y `:99`). Verificado desde afuera:
> `banner 443: SSH-2.0-OpenSSH_9.6p1 Ubuntu`. O sea **el SSH nunca estuvo roto**,
> solo cambiado de puerto. Se entra así, sin VNC:
>
> ```bash
> ssh -p 443 root@5.161.88.42      # o  ssh -p 99 root@5.161.88.42
> ```
>
> Si no sabés la contraseña de `root`, en la consola VNC: `passwd root` y ya
> entrás (`permitrootlogin yes` + `passwordauthentication yes` están activos).
> Si además querés el 22 de vuelta, agregá `Port 22` en
> `/etc/ssh/sshd_config` (o un drop-in en `/etc/ssh/sshd_config.d/`) y
> `systemctl restart ssh`; `ufw` ya tiene `22/tcp` y `22` permitidos.

Ya adentro por la consola, averiguá **cuál** de las tres cosas lo cerró:

```bash
# a) ¿El sshd está vivo y en qué puerto?
sshd -t ; echo "sshd -t → $?"      # 0 = la config es válida
systemctl status ssh --no-pager
sshd -T 2>/dev/null | grep -iE '^(port|listenaddress|permitrootlogin|passwordauthentication)'
ss -tlnp | grep -E ':22\b|sshd'

# b) ¿El firewall del sistema lo está bloqueando?
ufw status verbose
iptables -S INPUT | head -20
nft list ruleset 2>/dev/null | head -40

# c) ¿Qué dice el log?
journalctl -u ssh --no-pager | tail -40
```

**Según lo que veas:**

| Lo que muestra | Qué pasó | Arreglo |
|---|---|---|
| `sshd -t` ≠ 0 (error) | Editaste `sshd_config` y el servicio no arranca | Corregí `/etc/ssh/sshd_config`, `sshd -t` hasta que dé 0, después `systemctl restart ssh` |
| `sshd -T` → `port 2222` (u otro) | Cambiaste el puerto | Usá ese puerto: `ssh -p 2222 root@5.161.88.42` |
| `ss` no muestra nada en 22 | El sshd está parado | `systemctl start ssh && systemctl enable ssh` |
| `ufw` activo y sin regla para 22 | Una regla nueva te dejó afuera | `ufw allow 22/tcp` (o tu puerto) y `ufw reload` |
| Todo bien por dentro, pero el 22 sigue cerrado desde afuera | Firewall **del proveedor** | Abrí TCP 22 en el panel (Hetzner → Firewalls / DO → Networking) |

Para que no vuelva a pasar: `systemctl enable ssh` · `ufw allow 22/tcp` ·
guardá las reglas (`netfilter-persistent save` si usás `iptables-persistent`) y
dejá el firewall de la nube del proveedor con una regla de SSH para tu IP.

---

## 5. Paso 3 — Verificar desde tu PC (sin SSH, en 20 segundos)

Con `wg0` ya levantada, estos dos comandos te dicen si quedó todo bien **sin
entrar al servidor**:

```powershell
# 1) ¿La interfaz está arriba? serverPublicKey tiene que venir CON valor
curl.exe -s "http://5.161.88.42:3000/wg/info?apikey=sg_6m8FH1H0_437511"

# 2) ¿El MikroTik está conectado y hay ruta?
curl.exe -s "http://5.161.88.42:3000/wg/diag?apikey=sg_6m8FH1H0_437511"
```

**Resultado esperado (el túnel sano):**

| Campo | Tiene que decir | Si dice otra cosa |
|---|---|---|
| `wg.corriendo` | `true` | `false` → `wg0` sigue abajo: repetí §3 |
| `wg.peerAplicado` | `true` | `false` → paso 5 de §3 (`wg syncconf`) |
| `wg.handshakeSegundos` | un número **< 180** | `null` → el MikroTik no llega: revisá §6 |
| `wg.endpoint` | una IP pública `:puerto` | `null` → el router no marcó nunca |
| `wg.rutaSubred` | `10.10.16.0/24 dev wg0 …` | `null` → falta el `ip route replace` de §3.4 |
| `revisar` | `["✅ Todo en orden"]` | leé la lista: viene la causa ya interpretada |

> 📌 El aviso de `wg/diag` sobre *"`subredLocal` guardada (10.10.15.1/24) no es
> igual a la subred de antenas (10.10.16.0/24)"* es **viejo y no es la causa**
> de la caída: está explicado en `VPS_REVISAR_KEYS.md` §6. Se ve igual con el
> túnel funcionando.

---

## 6. Paso 4 — Si `handshakeSegundos` sigue en `null`

Con `wg.corriendo: true` y `peerAplicado: true`, lo que falta ya no es el VPS:
es el **router**. En **Winbox → New Terminal** (los bloques completos, de una
sola vez — ver `MIKROTIK_COMANDOS_TUNEL.md`):

```routeros
/wireguard/peer/print
#  Endpoint            = 5.161.88.42:1234
#  Allowed Address     = 10.50.50.0/24
#  Public Key          = la del servidor (vpn_config.peerPublicKey)
#  Persistent Keepalive= 25

/interface/wireguard/print      # wg1 existe y está arriba
/ip/address/print               # 10.50.50.15/24 en wg1
/ping 10.50.50.1 count=3        # el hub tiene que responder
```

Si el `ping 10.50.50.1` responde pero el VPS no ve handshake nuevo: probá
reiniciar el peer en el router (`/interface/wireguard/peers/disable` +
`enable`) y volvé a mirar `/wg/diag`.

---

### 6.1 Si el túnel ya está arriba y **TikTok sigue sin abrir**

Con `wg.corriendo: true` + `peerAplicado: true` + handshake OK, el túnel ya está
sano: lo que falte es **salida a internet desde el VPS**. En la consola:

```bash
# 1) ¿El VPS tiene internet y resuelve nombres?
ping -c 3 1.1.1.1
ping -c 3 tiktok.com          # si esto falla, es DNS
cat /etc/resolv.conf

# 2) ¿Está el NAT/MASQUERADE para lo que sale del túnel?
iptables -t nat -S | grep -iE 'masq|10\.50\.50|10\.10\.'

# 3) ¿Hay rutas raras o la tabla principal vacía?
ip route
sysctl -n net.ipv4.ip_forward     # tiene que ser 1
```

| Síntoma | Causa | Arreglo |
|---|---|---|
| `ping 1.1.1.1` anda y `ping tiktok.com` no | DNS del VPS roto | `printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' > /etc/resolv.conf` |
| Los dos pings fallan | El VPS no tiene salida (ruta por defecto / firewall del proveedor) | `ip route` y el firewall del panel |
| Navega desde el VPS pero no desde el teléfono/router | Falta `MASQUERADE` en `wg0` | `iptables -t nat -A POSTROUTING -s 10.50.50.0/24 -o eth0 -j MASQUERADE` (ajustá `eth0` a tu interfaz real) y `iptables -A FORWARD -i wg0 -j ACCEPT` |

> ⚠️ El teléfono usa **split tunnel** (`allowedIPs = 10.50.50.0/24, 10.10.X.0/24`,
> ver `CONFIGURAR_VPN.md` §4): el tráfico de TikTok **no** va por el túnel salvo
> que los equipos salgan a internet por el VPS. Si el problema es solo TikTok y
> el resto de la red anda, mirá también el DNS que entrega el MikroTik
> (`/ip dns print`, `/ip dhcp-server network print`).

---

### 6.2 Si hay handshake pero **no llegás al router** por el túnel

El tráfico **teléfono `10.50.50.x` → router `10.50.50.Y`** tiene que ser
**reenviado** (FORWARD) por el VPS entre dos peers del mismo `wg0`. En este VPS
`ufw status verbose` dice **`Default: … deny (routed)`** → el `FORWARD` está en
`DROP`, y los paquetes peer→peer se tiran aunque el handshake esté perfecto.

```bash
# ¿el VPS llega al router?
ping -c 2 10.50.50.16
ip route get 10.50.50.16

# ¿qué hace el FORWARD?
iptables -S FORWARD | head -20
grep -i ^DEFAULT_FORWARD_POLICY /etc/default/ufw
```

| Lo que ves | Arreglo |
|---|---|
| `ping 10.50.50.16` 100 % loss | Ese peer no está arriba → volvé a §6 |
| `ping` OK desde el VPS pero el teléfono no abre `http://10.50.50.16` | `FORWARD` en DROP → las 3 líneas de abajo |
| `DEFAULT_FORWARD_POLICY="ACCEPT"` y `ping` OK | No es esto: es el firewall del propio MikroTik (`MIKROTIK_COMANDOS_TUNEL.md` §3) |

```bash
WAN=$(ip route show default | awk '{print $5; exit}')
iptables -C FORWARD -i wg0 -o wg0 -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -i wg0 -o wg0 -j ACCEPT
[ -n "$WAN" ] && { iptables -C FORWARD -i wg0 -o "$WAN" -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -i wg0 -o "$WAN" -j ACCEPT; }
iptables -S FORWARD | head -3      # verificación
```

Para que **sobreviva al reinicio**, esas 3 líneas van dentro del `wg-rutas.sh`
de §7 (se ejecuta en cada arranque de `wg0`).

> 📌 **Caso real (07-11-2026):** `wg show wg0` mostraba el peer `10.50.50.16` con
> `latest handshake: 48 seconds ago` y `ping 10.50.50.16` **desde el VPS** daba
> `0% packet loss`, pero desde el celular no abría nada. Ese patrón —**el VPS sí
> llega, el cliente no**— es `FORWARD`, no el router: el `ping` del VPS sale por
> `OUTPUT` y nunca pasa por el `FORWARD` que ufw tiene en `DROP`.

---



---

## 7. Paso 5 — Que no se vuelva a caer solo **y que el túnel enrute de verdad**

Dos problemas de fondo, y el segundo es el que te dejó "el MikroTik arriba pero
no carga nada":

1. Con `Table = off`, cada vez que `wg0` sube (reinicio, `systemctl restart`,
   caída) las rutas `10.10.X.0/24` se pierden; y si `wg-quick@wg0` no está
   `enabled`, ni siquiera sube.
2. **El API no escribe `MASQUERADE` ni reglas de `FORWARD`** (no hay una sola
   `MASQUERADE` en `functions/index.js`) y `ufw` trae `Default: … deny (routed)`
   → el tráfico **peer → peer** (teléfono → router) y el que **sale del túnel a
   internet** se tira aunque el handshake esté perfecto. El `ping` del VPS al
   peer funciona igual porque sale por `OUTPUT`, no por `FORWARD`: por eso el
   diagnóstico "desde el servidor" parece sano.

Este script arregla las dos cosas en cada arranque de `wg0` (es idempotente).

### 7.1 Script que reaplica rutas + forwarding + FORWARD + NAT

```bash
cat > /usr/local/bin/wg-rutas.sh <<'EOF'
#!/bin/bash
# wg-rutas.sh [wg0] — deja el VPS enrutando el tunel. Idempotente.
IFACE="${1:-wg0}"
EXTRA=/etc/wireguard/subredes.txt

# 0) interfaz de salida (WAN)
WAN=$(ip route show default 2>/dev/null | awk '/^default/{print $5; exit}')

# 1) forwarding
sysctl -q -w net.ipv4.ip_forward=1

# 2) una ruta por CADA subred declarada en los AllowedIPs de los peers (todo lo
#    que no sea /32) -> los MikroTik nuevos quedan cubiertos solos.
subredes() {
  wg show "$IFACE" allowed-ips 2>/dev/null \
    | awk 'NF>1 {for(i=2;i<=NF;i++) if ($i !~ /\/32$/) print $i}' | sort -u
}
aplicar() { [ -n "${1:-}" ] && ip route replace "$1" dev "$IFACE" && echo "ruta OK: $1"; }
subredes | while read -r red; do aplicar "$red"; done

# 1) las rutas salen de los AllowedIPs de cada peer (ver subredes() arriba)
#    → así, cada MikroTik NUEVO queda cubierto solo, sin editar ningún archivo.

# 2b) subredes extra a mano (opcional; una por línea, '#' = comentario)
if [ -f "$EXTRA" ]; then
  while read -r red; do
    red="$(printf '%s' "$red" | tr -d '[:space:]')"
    case "$red" in ''|'#'*) continue ;; esac
    aplicar "$red"
  done < "$EXTRA"
fi

# 3) FORWARD: dejar pasar el tunel en los dos sentidos (esto es lo que faltaba)
fw() { c="$1"; shift; iptables -C "$c" "$@" 2>/dev/null || iptables -I "$c" 1 "$@"; }
fw FORWARD -i "$IFACE" -j ACCEPT
fw FORWARD -o "$IFACE" -j ACCEPT
echo "forward OK: $IFACE <-> $IFACE"

# 4) NAT: lo que sale del tunel por la WAN se enmascara
if [ -n "${WAN:-}" ]; then
  { echo 10.50.50.0/24; subredes; } | while read -r red; do
    iptables -t nat -C POSTROUTING -s "$red" -o "$WAN" -j MASQUERADE 2>/dev/null \
      || iptables -t nat -A POSTROUTING -s "$red" -o "$WAN" -j MASQUERADE
  done
  echo "nat OK: 10.50.50.0/24 + subredes -> $WAN"
fi
EOF
chmod +x /usr/local/bin/wg-rutas.sh

# ⚠️ YA NO hace falta mantener una lista a mano: las rutas salen de los peers.
#    subredes.txt queda solo para redes que NO estén en ningún AllowedIPs.
#    Si querés, dejalo vacío/inexistente y listo.
```

> ⚠️ **`ufw reload` / `netfilter-persistent` borran las reglas `iptables` sueltas.**
> Para que el `FORWARD` y el `NAT` no se caigan solos, dejá el default de ufw en
> `ACCEPT` (en este VPS el único forwarding es el túnel) y recargá **antes** de
> correr el script:
>
> ```bash
> sed -i 's/^DEFAULT_FORWARD_POLICY=.*/DEFAULT_FORWARD_POLICY="ACCEPT"/' /etc/default/ufw
> ufw reload
> /usr/local/bin/wg-rutas.sh wg0
> ```
>
> Verificación: `iptables -S FORWARD | head -4` tiene que mostrar
> `-A FORWARD -i wg0 -j ACCEPT` y `-A FORWARD -o wg0 -j ACCEPT`, y
> `iptables -t nat -S POSTROUTING | grep MASQUERADE` las reglas de NAT.

### 7.2 Enganchar el script al arranque de `wg0` (sin tocar `wg0.conf`)

```bash
mkdir -p /etc/systemd/system/wg-quick@wg0.service.d
cat > /etc/systemd/system/wg-quick@wg0.service.d/50-rutas.conf <<'EOF'
[Service]
ExecStartPost=/usr/local/bin/wg-rutas.sh wg0
EOF
systemctl daemon-reload
systemctl restart wg-quick@wg0
systemctl status wg-quick@wg0 --no-pager
ip route show dev wg0        # las 5 subredes tienen que volver SOLAS
```

> ✅ Se usa un *drop-in* y **no** `PostUp` en `wg0.interface.conf` a propósito:
> `wg-quick` lee **`wg0.conf`** (el regenerado), así que un `PostUp` en
> `interface.conf` no tiene efecto hasta que el API regenere el `wg0.conf`.
> El drop-in se aplica siempre.

### 7.3 El resto del "no se cae más"

```bash
systemctl enable wg-quick@wg0     # sobrevive al reinicio
systemctl enable ssh              # ídem para SSH
pm2 save                          # guarda la lista de procesos de pm2
pm2 startup systemd -u root --hp /root 2>/dev/null || true
```

---

## 8. Que los equipos YA registrados estén arriba (inventario)

Un solo comando en el VPS para saber **quién está conectado y quién no**, sin
entrar a la app:

```bash
wg show wg0 latest-handshakes | while read -r pk t; do
  ips=$(wg show wg0 allowed-ips | awk -v k="$pk" '$1==k {print $2}')
  if [ "$t" = "0" ] || [ -z "$t" ]; then
    echo "$ips  <-  sin handshake (nunca, o wg0 se reinicio hace <3 min)"
  else
    echo "$ips  <-  hablo hace $(( $(date +%s) - t ))s"
  fi
done | sort -t. -k4 -n
```

> ⚠️ **`wg show` cuenta desde que la interfaz arrancó.** Si acabás de hacer
> `systemctl restart wg-quick@wg0`, **todos** van a salir en `0` hasta que cada
> router renegocie (keepalive 25 s; handshake completo hasta ~180 s). No es que
> "nunca conectaron": esperá 2–3 minutos y volvé a correrlo.

| Resultado | Lectura |
|---|---|
| `10.50.50.15  <-  hablo hace 25s` | El MikroTik de esa empresa está **en línea** |
| `10.50.50.15  <-  hablo hace 4000s` | El router está apagado o **sin internet en el sitio** |
| `10.50.50.X  ←  NUNCA conectó` | El router nunca llegó al VPS: revisar §6 (Endpoint, Public Key, Keepalive, Allowed Address) |
| Los `10.50.50.X/32` de teléfonos sin línea | El celular/técnico no está usando la VPN en este momento (normal) |

Para el detalle por empresa (con la app cerrada) usá
`/wg/diag?apikey=…` de cada una desde tu PC: es el mismo chequeo, ya interpretado.

---

## 9. Seguir registrando MikroTik nuevos (sin volver a caer)

Con `wg0` arriba + `enabled` + el drop-in de §7, **el flujo de la app no cambia**
y cada alta se aplica **en caliente** (sin bajar el túnel, sin reiniciar nada):

1. *Configurar VPN* → **Generar IP del túnel** (una sola vez por cuenta; después
   queda fija y no se puede cambiar).
2. *Configurar VPN* → tarjeta **SCRIPT PARA EL MIKROTIK (wg1)** → pegar el bloque
   completo en **Winbox → New Terminal** (ver `MIKROTIK_COMANDOS_TUNEL.md`: se
   pega de una sola vez o RouterOS tira `syntax error`).
3. *Configurar VPN* → **Registrar el MikroTik en el VPS** → esperar el chip verde.

Qué hace el VPS en ese registro (`POST /wg/register-mikrotik`), en este orden:

| Paso | Efecto |
|---|---|
| `wgUpsertEstatico` | escribe el bloque `[Peer]` en `wg0.static.conf` (`AllowedIPs = IP/32, subredAntenas`) |
| `wgRegenerarConf` | reescribe `wg0.conf` = interface + estáticos + peers de `wg_peers` (persistencia) |
| `wg set wg0 peer … allowed-ips …` | lo aplica **en vivo** en la interfaz |
| `wgGarantizarRutas(subred)` | `ip_forward=1` + `ip route replace <subred> dev wg0` + **`FORWARD`/`NAT`** (v2.9) |
| Firestore | guarda `mikrotikPublicKey` + `mikrotikRegistradoEn` (esto va **al final**: si aparece, el alta terminó bien) |

> 🔑 **Con el `wg-rutas.sh` de §7 ya no tenés que tocar nada** al registrar: la
> subred nueva queda en los `AllowedIPs` del peer y el script la vuelve a poner
> sola en cada arranque de `wg0`.
### 9.1 Qué cambió en el código (v2.9): el alta ya no depende del script

Hasta la **v2.8** el API hacía sólo `ip_forward=1` + la ruta: nunca escribió
`FORWARD` ni `MASQUERADE`. Y como `ufw` trae `DEFAULT_FORWARD_POLICY="DROP"`, el
túnel quedaba "arriba" pero **no pasaba un solo paquete entre peers** (el `ping`
desde el VPS andaba igual porque sale por `OUTPUT`, no por `FORWARD`).

Desde la **v2.9** (`functions/index.js`):

- `wgGarantizarReenvio()` agrega, si faltan y **sin duplicar** (`iptables -C`
  antes de `-I`/`-A`):
  - `iptables -I FORWARD 1 -i wg0 -j ACCEPT`
  - `iptables -I FORWARD 1 -o wg0 -j ACCEPT`
  - `iptables -t nat -A POSTROUTING -s 10.50.50.0/24 -o <WAN> -j MASQUERADE`
  - `iptables -t nat -A POSTROUTING -s <subredAntenas> -o <WAN> -j MASQUERADE`
    (la `<WAN>` sale de `ip route show default`)
- Se llama desde `wgGarantizarRutas()`, así que corre en **cada alta** y en cada
  *Generar IP del túnel*.
- `/wg/diag` devuelve `wg.reenvio: { wan, forwardEntrada, forwardSalida, natSubred }`
  y agrega el aviso en `revisar` cuando falta el reenvío o el NAT.

Para que quede activo hay que **subir el archivo** y reiniciar el servicio:

```bash
scp -P 443 functions/index.js root@5.161.88.42:/ruta/real/de/stark_go/functions/index.js
ssh -p 443 root@5.161.88.42 'pm2 restart starkgo-api && pm2 save'
```

La ruta real en el VPS: `pm2 describe starkgo-api | grep -i script`.

Comprobación: `curl -s "http://127.0.0.1:3000/wg/diag?apikey=…" | grep -o '"apiVersion":"[^"]*"'`
tiene que decir `v2.9`, y `reenvio.forwardEntrada` / `forwardSalida` venir en
`true`. Si ya corriste `wg-rutas.sh` (§7.1) van a estar en `true` igual: el
código nuevo sólo garantiza que **nunca falten**.



Límites y reglas que no cambian:

- IPs de teléfonos/técnicos: pool **`10.50.50.2` … `10.50.50.250`**, una por uid.
- Cada MikroTik necesita una **IP del túnel única** y una **subred de antenas
  única** (si choca, el VPS responde *"La subred … ya está en uso por otra
  empresa"*).
- **NO** volver a correr `POST /wg/init` ni borrar `wg0.static.conf`: el init es
  solo para el primer split de `wg0.conf`.
- Si registrás un MikroTik y el chip **no** se pone verde, corré
  `/wg/diag?apikey=…`: la lista `revisar` te dice si fue la API Key, el peer o la
  ruta.

### 9.2 Verificación después de cada alta

```bash
# en el VPS
wg show wg0 | grep -A3 "<la public key que te dio el router>"
ip route show dev wg0            # tiene que estar la subred de antenas nueva
```

```powershell
# en tu PC
curl.exe -s "http://5.161.88.42:3000/wg/diag?apikey=<apikey-de-esa-empresa>"
```

**Esperado:** `wg.corriendo:true`, `wg.peerAplicado:true`, `rutaSubred` con la
subred nueva y `handshakeSegundos` pasando a un número menor a 180 en ≤ 25 s.

---

## 10. Inventario verificado (07-11-2026, 23:50)

Salida real de `wg show wg0` con el túnel ya recuperado y el blindaje de §7
funcionando (`journalctl -u wg-quick@wg0 | grep 'ruta OK'` → las 5 subredes):

| IP del túnel | Allowed IPs del peer | Endpoint | Handshake | Estado |
|---|---|---|---|---|
| `10.50.50.15` | `/32, 10.10.16.0/24` | `138.84.53.111:21224` | 46 s | ✅ arriba |
| `10.50.50.16` | `/32, 10.10.15.0/24` | `179.238.1.197:16963` | 48 s | ✅ arriba (ping del VPS 0 % loss, 113 ms) |
| `10.50.50.3` | `/32, 192.168.1.0/24` | `138.84.53.6:16120` | 1 m 45 s | ✅ arriba |
| `10.50.50.17` | `/32, 10.10.17.0/24` | — | nunca | ❌ el router no llega: §6 |
| `10.50.50.11` | `/32, 192.168.88.0/24` | — | nunca | ❌ el router no llega: §6 |
| `10.50.50.2` `.4` `.5` | `/32` | — | nunca | 📱 teléfonos sin la VPN activa (normal) |

Lectura importante:

- **Que el VPS haga `ping` a un peer NO prueba que el cliente llegue.** El `ping`
  del VPS se genera ahí mismo (`OUTPUT`); el tráfico teléfono → router pasa por
  `FORWARD`, que ufw tiene en **`deny (routed)`** (§6.2). Si el VPS responde y el
  celular no, es `FORWARD`, no el router.
- Los peers **sin `endpoint` y sin `latest handshake`** (.11 y .17) son routers
  que nunca llegaron al VPS: eso sí es `§6` (router apagado, sin internet, `wg1`
  inexistente o Public Key cruzada).

### 10.1 Cómo se verifica que el `FORWARD` quedó bien (sin depender de la app)

El único test que sirve es **peer → peer**: desde el MikroTik de una empresa,
pingear la IP del túnel de otra.

```routeros
/ping 10.50.50.15 count=20        # desde el router 10.50.50.16
```

Y en el VPS, que los contadores del peer destino se muevan:

```bash
wg show wg0 transfer              # anotá los bytes, mandá el ping, mirá de nuevo
```

| Qué ves | Lectura |
|---|---|
| el `rx` del destino sube ~2 KB (20 ICMP) | ✅ el `FORWARD` funciona |
| sube ~160 B en 40 s y nada más | no hay tráfico real (solo keepalive): nadie está pingeando |
| 100 % loss en el ping del router | `FORWARD` en `DROP` (§7.1) o el firewall del router **destino** (`/ip firewall filter print stats`) |

> 📌 Medido el 07-11-2026 con `/wg/diag` cada 40 s: `rx 6436 → 6596 (+160)`,
> `tx 1996 → 1996 (+0)`. Eso **no** es un fallo: es un túnel en reposo. Sin
> tráfico de prueba no hay forma de validar el reenvío desde el servidor.

### 10.2 Kit de test rápido (VPS → router → otros peers → celular)

**TEST A — desde el VPS, sin celular (30 s).** Una sola línea para pegar:

```bash
echo "== WG =="; wg show wg0; echo "== FORWARD =="; iptables -S FORWARD | head -4; echo "== NAT =="; iptables -t nat -S POSTROUTING | grep -c MASQUERADE; echo "== PING =="; for ip in 10.50.50.16 10.50.50.15 10.50.50.3; do printf "%s -> " $ip; ping -c2 -W2 $ip >/dev/null 2>&1 && echo OK || echo FALLA; done; echo "== PUERTOS =="; for p in 80 8291; do printf "%s/tcp -> " $p; timeout 4 bash -c "echo > /dev/tcp/10.50.50.16/$p" 2>/dev/null && echo ABIERTO || echo CERRADO; done; echo "== HTTP =="; curl -s -m 6 -o /dev/null -w "codigo %{http_code} en %{time_total}s\n" http://10.50.50.16/
```

*(sin `curl`: `wget -qO- --timeout=6 http://10.50.50.16/ | head -c 200`)*

El VPS habla con el peer por `OUTPUT`, así que este test dice si **el router está
vivo y con WebFig escuchando**. Interpretación:

| Resultado | Significa |
|---|---|
| `ping 10.50.50.16 OK` + `80/tcp ABIERTO` + `codigo 200/401` | el router está **perfecto**: el problema es el celular (peer / `allowedIps` / app) |
| `ping OK` pero `80 CERRADO` | el router responde pero **WebFig apagado o con `address` restringido** → `/ip service print` |
| `ping OK`, `80 CERRADO`, `8291 ABIERTO` | sólo Winbox: el panel está apagado | bloque completo de `MIKROTIK_COMANDOS_TUNEL.md` §2: `www` 80 + `www-ssl` 443 + `api` 8728 + `api-ssl` 8729 con `disabled=no address=10.50.50.0/24,…` |
| `ping FALLA` | el peer `.16` está caído (sin endpoint/handshake fresco) → §6 / §8 |
| `NAT` devuelve menos de 6 | volvé a correr `wg-rutas.sh` (§7.1) |

**TEST B — desde el MikroTik `.16`** (Winbox → New Terminal):

```
/ping 10.50.50.1 count=4        # router → hub  (prueba el túnel)
/ping 10.50.50.15 count=20      # router → otro peer (prueba el FORWARD del VPS)
```

**TEST C — el celular**, con `watch` en el VPS:

```bash
watch -n 2 "wg show wg0 latest-handshakes; echo; wg show wg0 transfer"
```

Abrí `http://10.50.50.16` en el celular y mirá la línea del peer `.16`:
si los bytes **suben**, el `FORWARD` funciona y lo que falla es el firewall del
router destino; si **no se mueve nada**, el celular no está mandando (VPN
desconectada o `allowedIps` sin `10.50.50.0/24`).

### 10.3 El celular: cómo se conecta (botones reales de la app)

El MikroTik puede estar perfecto (HTTP 200 en `10.50.50.16` desde el VPS) y aun
así el teléfono no llega: **el túnel del teléfono lo levanta la app**, no aparece
solo. Mientras el peer del celular (`10.50.50.2`…`.250`) no tenga `endpoint` ni
`latest handshake` en `wg show wg0`, el teléfono **no está dentro del túnel**.

Ruta exacta en la app:

1. Menú **☰** → **VPN · Antenas**.
2. Arriba el chip dice **Desconectado** → tocá el botón grande de estado →
   cartel de consentimiento → **Conectar**.
3. Tiene que quedar en **Conectado**.

Si en el paso 2 aparece:

| Cartel / estado | Qué tocar |
|---|---|
| **"Sin configuración del túnel"** | **Crear configuración** |
| **"No se pudo conectar"** | ⚙️ **Configurar túnel** → **Generar claves** → **Registrar en el VPS (IP dinámica)** → **Guardar configuración** → volver y **Conectar** |
| **"iOS: configuración pendiente"** | el `Network Extension` no está compilado (sólo Android por ahora) |
| queda en **Conectando…** y vuelve a Desconectado | otra VPN activa (WARP / WireGuard oficial) o red bloqueando UDP |

Verificación en el VPS (mientras tocás *Conectar*):

```bash
watch -n 2 'wg show wg0 | grep -E "allowed ips:|endpoint:|latest handshake:"'
```

En ≤ 25 s el bloque del celular tiene que mostrar `endpoint:` y
`latest handshake:`. Recién ahí `http://10.50.50.16` abre.

### 10.4 Prueba desde la PC: ¿el problema es el VPS o el celular?

Convierte a la PC en un "celular" más (WireGuard de Windows ya viene con
`wg.exe`). Si la PC entra al MikroTik, **el VPS está bien** y el problema es la
app / el teléfono. Resultado del último test (peer de prueba `10.50.50.13`):

| Prueba | Resultado |
|---|---|
| PC → `10.50.50.1` (VPS) | ping **111 ms** |
| PC → `10.50.50.16` (MikroTik) | ping **238 ms**, **TTL=63** (un salto = reenviado por el VPS) |
| `http://10.50.50.16/` | **HTTP 200 en 0,449 s** |

```powershell
$wg = 'C:\Program Files\WireGuard\wg.exe'
# 1) claves de prueba
$pri = ((& $wg genkey) -join '').Trim()
[IO.File]::WriteAllText("$env:TEMP\sg.key", $pri)
$pub = ((Get-Content -Raw "$env:TEMP\sg.key" | & $wg pubkey) -join '').Trim()
# 2) registrar en el VPS (devuelve la IP; reutiliza la de la cuenta si ya tenía)
$b = @{ apikey='sg_...'; publicKey=$pub; nombre='TEST-PC' } | ConvertTo-Json
Invoke-RestMethod 'http://5.161.88.42:3000/wg/register' -Method Post `
  -Body $b -ContentType 'application/json'
# 3) conf — NO usar 0.0.0.0/0: sólo el túnel y la red de antenas
$txt = "[Interface]`nPrivateKey = $pri`nAddress = 10.50.50.13/32`n`n[Peer]`n" +
  "PublicKey = j5U85kIUiw6lQTUYly37lMRuWhCPiNJ6BQv4Rk2c2Rs=`n" +
  "AllowedIPs = 10.50.50.0/24, 10.10.16.0/24`n" +
  "Endpoint = 5.161.88.42:1234`nPersistentKeepalive = 25`n"
[IO.File]::WriteAllText("$env:TEMP\starkgo-test.conf", $txt)
# 4) instalar / desinstalar el túnel (pide administrador)
Start-Process 'C:\Program Files\WireGuard\wireguard.exe' `
  -ArgumentList '/installtunnelservice', "$env:TEMP\starkgo-test.conf" -Verb RunAs
Start-Process 'C:\Program Files\WireGuard\wireguard.exe' `
  -ArgumentList '/uninstalltunnelservice','starkgo-test' -Verb RunAs
# 5) probar
ping 10.50.50.16
curl.exe -s -o NUL -w "http=%{http_code}" http://10.50.50.16/
```

⚠️ **Ojo:** `/wg/register` mantiene **un solo peer por cuenta** y **reutiliza la
IP** del celular. Al terminar hay que tocar en el celular
**⚙️ Configurar túnel → Registrar en el VPS (IP dinámica)** para que la cuenta
recupere su IP con la clave del teléfono (el peer de prueba se borra solo).
Borrar `%TEMP%\sg.key` deja ese peer inservible.

### 10.5 Con el celular por USB: qué versión tiene y qué error da

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"   # NO el de C:\WINDOWS
& $adb devices            # activá "Depuración USB" en el celular
& $adb shell dumpsys package com.starkgo.net.cardenCode | Select-String 'versionName|versionCode'
& $adb logcat -c
& $adb logcat | Select-String 'WireGuard|wireguard|VpnController|VpnService|GoBackend'
```

Con el último comando corriendo, tocá **Conectar** en el celular. Qué mirar:

| En el log | Significa |
|---|---|
| `versionName` distinto de `2.6.0` (pubspec) | el APK instalado es viejo: `app-release.apk` es del **8-oct** y el último commit que toca `lib/pages/vpn` es del **15-oct** (+ cambios sin commitear) |
| `GoBackend: Unable to start tunnel…` | el plugin falló: config inválida o permiso VPN denegado |
| `DENIED` / `Permission denied` | rechazaste el diálogo de permiso VPN de Android (Ajustes → Aplicaciones → StarkGo → borrar datos, o reinstalar) |
| **nada** relacionado a WireGuard | el botón *Conectar* no llegó al plugin → app vieja o pantalla vieja |

> Nota: `C:\WINDOWS\adb.exe` es v40 y el server del SDK es v41 → usá siempre el de
> `%LOCALAPPDATA%\Android\Sdk\platform-tools\`, o `adb kill-server` antes.

### 10.6 Diagnóstico 07-11-2026 19:50 — el celular pide handshake y el VPS no contesta

Con el celular por USB (Samsung SM-G991U, app **2.6.0 (35)** instalada ese mismo día 19:44):

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
& $adb shell ip -o addr | Select-String 'tun|wg'                     # tun0 = 10.50.50.6/32  ← IP VIEJA
& $adb shell dumpsys activity services com.starkgo.net.cardenCode    # GoBackend$VpnService vivo + FGS
& $adb logcat -d -t 400 | Select-String 'WireGuard|GoBackend|flutter'
& $adb shell ping -c 2 -W 2 10.50.50.1 ; & $adb shell ping -c 2 -W 2 10.50.50.16
```

Lo que salió (en vivo, cada 5 s):

```
WireGuard/GoBackend/wg0: peer(j5U8…c2Rs) - Sending handshake initiation
WireGuard/GoBackend/wg0: peer(j5U8…c2Rs) - Handshake did not complete after 5 seconds, retrying
I flutter : [Panel] Ciclo con error: El MikroTik (10.50.50.16) no contestó en 12 s
ping 10.50.50.1  → 100% packet loss     ping 10.50.50.16 → 100% packet loss
```

Lectura (esto es el 90 % de los "no responde"):

| Señal | Significa |
|---|---|
| `Sending handshake initiation` (la clave que aparece, `j5U8…c2Rs`, es la **del servidor**) | el celular tiene bien la PublicKey del VPS y el endpoint: **la app está bien**, el problema no es la config |
| `Handshake did not complete` **y** el VPS está sano (MikroTik con handshake) | el VPS **descarta en silencio** el paquete: WireGuard ignora las PublicKey desconocidas → **el peer de esa cuenta no está en `wg0`** (aunque el doc exista en Firestore) |
| el peer **está en `wg0.conf`** pero **no** en la interfaz viva (`wg show wg0 allowed-ips` no lo lista) | el caso real del 07-11: `wg0` se levantó a mano y no cargó los peers del `.conf` → WireGuard descarta el handshake en silencio. Se arregla en 1 s con `wg syncconf wg0 <(wg-quick strip wg0)` |
| `[Panel] … no contestó en 12 s` | consecuencia de lo anterior; el panel y el MikroTik están bien |

**Dos bugs que causaban esto (arreglados en v3.0):**

1. **API — `POST /wg/register`, rama `yaExistia`.** Devolvía `ok:true` **sin tocar `wg0`**. Si el doc
   de `wg_peers` existe pero el peer no está en la interfaz viva (`wg0` levantada sin `wg-quick`,
   peer borrado a mano con `wg set … remove`, redeploy), la app mostraba
   *"✅ Peer registrado en el VPS"* y el túnel nunca handshakeaba. Ahora **re-aplica siempre**
   (`wgRegenerarConf()` + `wgAplicarPeer()`), que es idempotente.
2. **App — `config_vpn_widget._guardar()`.** `necesitaRegistro` era sólo
   `address vacía || clave cambió || sin pública`: con una IP ya guardada **nunca** volvía a
   registrar, así que el celular quedaba pegado a su IP vieja para siempre. Ahora `GET /wg/info`
   devuelve `miIp`, `miPeerEnWg0`, `miPublicKey` y `redAntenas`, y la app **re-registra sola** si el
   VPS tiene otra IP para la cuenta o si perdió el peer.

**Remedio para un celular que quedó así (sin reinstalar nada):**

1. **VPN · Antenas → ⚙️ Configurar túnel**
2. tocá **"Registrar en el VPS · tu IP 10.50.50.6 no cambia"** → tiene que salir
   `✅ Peer registrado en el VPS · IP asignada: 10.50.50.13` (la IP es de la **cuenta**, el VPS
   manda aunque el botón diga que no cambia)
3. **Guardar configuración**
4. **Desconectar → Conectar**

⚠️ En el build instalado, tocar sólo **Guardar configuración** **no** lo arregla (es justo el bug 2):
hasta instalar un APK con la lógica v3.0 hay que usar el botón *Registrar en el VPS*.

#### ✅ Resuelto 07-11-2026 20:05 — la causa real era otra (y más simple)

El diagnóstico en vivo en el VPS (`grep` en `/etc/wireguard/wg0.conf` + `wg show wg0`) mostró que
**el peer `.6` SÍ estaba en el `.conf`** … pero **NO en la interfaz viva**:

```bash
grep -B2 -A2 '10.50.50.6/32' /etc/wireguard/wg0.conf   # → [Peer] PublicKey = uE4Dg7…hjNhQ=  ✅
wg show wg0 allowed-ips | grep '10.50.50.6/'           # → (vacío)  ❌ el problema
wg syncconf wg0 <(wg-quick strip wg0)                  # ← arreglo: recarga sin cortar a nadie
```

Con eso el túnel del celular quedó operativo **al instante** (la app reintenta sola cada 5 s):

```
adb shell ping -c 3 10.50.50.16        → 3/3, ttl=63, ~200 ms
echo -e 'GET / HTTP/1.0\r\n\r\n' | nc -w 8 10.50.50.16 80   → HTTP/1.0 200 OK
adb shell ping -c 2 10.50.50.1         → 2/2 (~120 ms)
```

Moraleja: **`wg0` arriba ≠ `wg0` con peers**. Cuando el `.conf` está bien pero `wg show wg0` no
lista el peer, el handshake se pierde sin ningún log en el VPS. Regla de oro tras cualquier
recuperación manual de la interfaz:

```bash
wg show wg0 allowed-ips        # ¿están TODOS los peers del .conf?
wg syncconf wg0 <(wg-quick strip wg0)   # si falta alguno: recargar (idempotente, no corta sesiones)
```

**Verificar que quedó bien (los 3 comandos, en orden):**

```powershell
& $adb logcat -c ; & $adb logcat | Select-String 'Handshake|handshake'   # debe aparecer "Handshake completed"
& $adb shell ping -c 3 10.50.50.16                                       # TTL 64 = lo contesta el MikroTik
& $adb shell ip -o addr | Select-String 'tun'                            # tun0 = 10.50.50.13/32
curl.exe -s "http://5.161.88.42:3000/wg/diag?apikey=sg_XXXX"             # apiVersion v3.0
```

**Para llevar la API a v3.0** (el `index.js` de este repo ya lo tiene; el VPS corre v2.9).
⚠️ El 07-11 `pm2 describe starkgo-api` devolvió **`[PM2][WARN] starkgo-api doesn't exist`** → la API
**no** está bajo ese nombre en pm2 (o no está en pm2). Primero averiguá quién la corre:

```bash
ss -lntp | grep ':3000'          # → node pid=NNNN
ps -o pid,cmd= -p NNNN           # → ruta real del index.js
ls -l /proc/NNNN/cwd             # → carpeta (…/functions)
pm2 list                         # si aparece acá, usá ESE nombre en vez de starkgo-api
systemctl list-units --type=service --state=running | grep -iE 'starkgo|wg|node'
```

Y después:

```bash
scp -P 443 functions/index.js root@5.161.88.42:<ruta>/functions/index.js
ssh -p 443 root@5.161.88.42 'pm2 restart <nombre-real> && pm2 save'
#   …o si es systemd:  systemctl restart <unidad>
# comprobar:  curl "http://5.161.88.42:3000/wg/diag?apikey=sg_XXXX"  → "apiVersion":"v3.0"
```


---

### 10.7 "No pude conectarme a `10.50.50.X:8728`" = ese router nunca entró al túnel

Pasó el 07-11-2026 20:22 con la cuenta dueña de `10.50.50.17`. La app decía
`[Panel] Ciclo con error: No pude conectarme a 10.50.50.17:8728` y el túnel del
celular estaba perfecto (`ping -I tun0 10.50.50.1` = 0 % loss, handshakes +
keepalives). **El panel apunta a la IP del túnel del router de esa cuenta**: si el
router no está en `wg0`, la conexión falla al instante (el VPS devuelve
*host unreachable*, no timeout — ese es el detalle que distingue los dos casos).

Cómo separar routers de celulares en el inventario (§8) de un vistazo:

```bash
wg show wg0 allowed-ips | sort -k2
```

| `allowed-ips` | Es |
|---|---|
| `x/32` solo | celular/PC (si dice `NUNCA` es normal: no está usando la VPN ahora) |
| `x/32` **+ una subred** (`10.10.X.0/24`, `192.168.x.0/24`) | **router** → si dice `NUNCA`, ese sitio está caído |

Estado 07-11 20:22 (para comparar mañana): routers vivos `.3`, `.15`, `.16` ·
**routers caídos `.11` y `.17`** · 7 celulares/PCs sin sesión activa.

Detalle del peer caído (endpoint vacío + 0 bytes = nunca mandó un paquete):

```bash
wg show wg0 dump | awk -F'\t' '$1=="<PublicKey del router>"{print $3,$5,$6,$7}'
timeout 60 tcpdump -ni any 'udp port 1234'      # mientras prendés el router: ¿llega algo?
```

> ⚠️ El `ping` de `adb shell` **no** va por el túnel (el shell no está atado a la red
> VPN): da 100 % loss aunque todo esté bien. Para probar el túnel desde ADB:
> `adb shell ping -c 2 -I tun0 10.50.50.1`.

Qué debe tener el router (valores de este VPS): IP `10.50.50.X/24` en `wg1`,
`public-key` propia = la registrada en la app, peer al servidor con
`public-key=j5U85kIUiw6lQTUYly37lMRuWhCPiNJ6BQv4Rk2c2Rs=`,
`endpoint-address=5.161.88.42`, `endpoint-port=1234`,
`allowed-address=10.50.50.0/24`, `persistent-keepalive=25s`.

**Si la pública de `wg1` no coincide con la registrada**, no hace falta tocar la
clave privada del router: en la app, *Configurar VPN* → campo **PUBLIC KEY DE TU
MIKROTIK (wg1)** (Winbox → WireGuard → `wg1` → *Public Key*) → **Registrar el
MikroTik en el VPS**. La API borra el peer estático viejo
(`wgEliminarEstatico(pubAnterior)`) y da de alta el del router real → handshake al
toque. `mikrotikPrivateKey` casi nunca está guardada porque **RouterOS generó el
par** al crear la interfaz.

**Sin `persistent-keepalive`** el router queda muerto tras cualquier reinicio de
`wg0`: el VPS no conoce su endpoint y no puede iniciar, y el router sólo sale si
tiene tráfico que enviar → deadlock. Es la diferencia entre `.15`/`.16` (volvieron
en 25 s solos) y `.17` (sigue en `NUNCA`).

#### Orden de comandos en Winbox (seguro, idempotente)

> ⚠️ **No** pegar el bloque de arreglos "a ciegas": `set [find]` sobre una lista
> vacía tira `no such item` (y si hubiera 2 peers tocaría los dos), y `add` de una
> IP que ya existe tira `already have such address`. Además las continuaciones con
> `\` **no** se llevan bien con el pegado multi-línea de Winbox.

Paso 1 — leer (nada cambia):

```routeros
/interface/wireguard print detail where name=wg1
/interface/wireguard/peers print detail where interface=wg1
/ip address print where interface=wg1
/ping 8.8.8.8 count=3
```

Paso 2 — arreglar sólo lo que falte (una línea por comando):

```routeros
/interface/wireguard enable [find name=wg1]
/interface/wireguard set [find name=wg1] listen-port=13231
/interface/wireguard/peers set [find interface=wg1] public-key="j5U85kIUiw6lQTUYly37lMRuWhCPiNJ6BQv4Rk2c2Rs=" endpoint-address=5.161.88.42 endpoint-port=1234 allowed-address=10.50.50.0/24 persistent-keepalive=25s disabled=no
/ip address set [find interface=wg1] address=10.50.50.17/24
```

Si el `print` del paso 1 no mostró **ningún** peer, en vez del `set` va un `add`:

```routeros
/interface/wireguard/peers add interface=wg1 public-key="j5U85kIUiw6lQTUYly37lMRuWhCPiNJ6BQv4Rk2c2Rs=" endpoint-address=5.161.88.42 endpoint-port=1234 allowed-address=10.50.50.0/24 persistent-keepalive=25s
```

Y si no mostró **ninguna** IP, en vez del `set` de `/ip address` va:

```routeros
/ip address add address=10.50.50.17/24 interface=wg1
```

Si `wg1` **no existe** → no se arregla con comandos sueltos: hay que pegar el
script completo de la app (*Configurar VPN* → **SCRIPT PARA EL MIKROTIK (wg1)**).

Paso 3 — verificar en el router (esperar 25-40 s por el keepalive):

```routeros
/interface/wireguard/peers print detail        # last-handshake: 5s · rx/tx > 0
/ping 10.50.50.1 count=3                       # 0 % loss = el túnel está arriba
```

---

## 11. Resumen en 6 líneas

1. El VPS **está vivo** y el API (`:3000`) también: no se perdió nada.
2. Lo que estaba abajo era **la interfaz `wg0`** (`wg.corriendo: false`): ahora
   está arriba y en `enabled`.
3. El SSH nunca estuvo roto: **`sshd` escucha en 443/80/99** →
   `ssh -p 443 root@5.161.88.42`.
4. Las rutas de las 5 subredes las reaplica `/usr/local/bin/wg-rutas.sh` en cada
   arranque de `wg0` (drop-in de systemd, §7.2): verificado en el journal.
5. El "todo bien pero no carga" era **`FORWARD`/NAT**: `ufw` viene con
   `deny (routed)` y el API no escribía esas reglas. Se arregla con
   `wg-rutas.sh` (§7.1) y, desde la **v2.9**, el propio alta del MikroTik ya las
   garantiza (§9.1).
6. Verificación final: `/wg/diag` con `wg.corriendo`, `peerAplicado` y
   `reenvio.forwardEntrada`/`forwardSalida` en `true`, más un **ping peer→peer**
   desde el router (§10.1). `.11` y `.17` siguen sin `endpoint`/handshake: eso se
   resuelve en el sitio, no en el VPS.
