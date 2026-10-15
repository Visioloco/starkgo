# 📌 IPs del MikroTik (leases DHCP) — ver la IP de la antena sin entrar a WinBox

Cuando conectás una antena, el MikroTik le asigna una IP por **DHCP**. Para
registrar el cliente necesitás **esa IP** (el campo *IP QUE LIMITA MEGAS* →
`clientes.ipatn`) y antes había que entrar a WinBox a buscarla.

Ahora la ves **desde la app**, la buscás, la usás al crear el cliente y la podés
dejar **fija y marcada** en el router.

---

## 1. Cómo usarlo

**Desde VPN · Antenas → tarjeta «IPs del MikroTik»** (antes estaba en el menú ☰;
se movió ahí porque es parte del trabajo con el router y las antenas).

1. Se abre la lista de equipos que el router tiene en el DHCP, con:
   - **IP**, **MAC**, **nombre del equipo** (`host-name`), **D** (dinámica) / **F** (fija),
   - y **quién la usa según la app**: *Cliente: Juan*, *Sectorial: Base 1* o *Sin registrar*.
2. **Buscador** (arriba): escribís la IP, la MAC o el nombre (ej. `ubnt`, `192.168.10.57`)
   y filtra al instante. Chips de filtro: *Dinámicas · Sin registrar · Estáticas · Stark · Todas*.
3. Botón **«Usar esta IP»** → te lleva a **Crear cliente** con la IP ya cargada
   (si esa IP ya es de un cliente, te avisa antes).
4. Botón **«Marcar StarkGo»** → le pone nombre, y el lease queda:
   - **ESTÁTICO** (la antena **no cambia** de IP),
   - comentario `StarkGo <nombre>` en el MikroTik,
   - la IP en la **address-list `starkgo`**.

**Desde el alta de cliente:** en *Red y Equipos*, debajo del campo de la IP,
hay un botón **«No sé la IP de la antena · buscarla en el MikroTik»** → abre la
misma lista; al tocar *Usar esta IP* **vuelve y la deja cargada** en el campo.

**Automático:** al guardar un cliente nuevo, la app **marca sola** el lease de
esa IP (estático + comentario con el nombre del cliente + lista `starkgo`). Así
el router queda identificable y la antena conserva su IP sin que hagas nada.

---

## 2. Por dónde lee (y por dónde escribe)

| Situación | Camino | Velocidad |
|---|---|---|
| Panel local conectado (misma red o por el túnel) | **Directo al router** (API 8728/8729): `/ip dhcp-server lease` | Instantáneo |
| Sin panel local | **Por el VPS** (`GET /mikrotik/leases`), que habla REST con el router | 1-3 s |

El "marcar" usa el mismo criterio: primero directo al router y, si no se puede,
por el VPS (`POST /mikrotik/lease/marcar`). Si el REST tampoco puede, el VPS
**encola** la acción `marcarLease` y el MikroTik la aplica en el próximo ciclo
del scheduler (1-5 min). En la app siempre te dice qué pasó.

### 2.1 ¿A qué IP y por qué puerto habla el VPS? (importante)

El VPS **no está en la red del usuario**, así que al router solo llega por el
**túnel WireGuard**:

| Dato | Valor | Detalle |
|---|---|---|
| IP | **`config_mikrotik.mikrotikTunelIp`** (`10.50.50.Y`) | El VPS la prefiere **siempre** (`ipMikrotikParaVps()`); usa `mikrotikIp` (la IP local) solo si la empresa todavía no tiene túnel |
| Puerto | **443 primero, 80 después** | `mikrotikRest()` intenta HTTPS 443 (`www-ssl`) y, si no contesta, HTTP 80 (`www`). La guía de la app habilita **`www` (80)**, así que sin ese fallback fallaba todo |
| Usuario/clave | `mikrotikUser` / `mikrotikPass` | Los mismos del router |

> ⚠️ Con la IP local (`10.10.15.1`, `192.168.1.1`…) el VPS nunca llega y la app
> mostraba *«No pude leer los equipos del MikroTik»* aunque el túnel estuviera
> perfecto. Desde la v2.8 el VPS usa la IP del túnel en **todos** sus llamados
> REST (leases, perfiles, fichas, dashboard y tracking de consumo).

---

## 3. Qué escribe exactamente en el router

```routeros
# 1) El lease pasa a ESTÁTICO (para que el DHCP no le cambie la IP)
/ip dhcp-server lease make-static <id del lease>

# 2) Comentario identificable
/ip dhcp-server lease set <id> comment="StarkGo Juan Pérez"

# 3) Queda en una address-list propia (para tus reglas de firewall)
/ip firewall address-list add list=starkgo address=192.168.10.57 \
    comment="StarkGo Juan Pérez"
```

Todo es **idempotente**: si ya era estática no la vuelve a convertir, y si la IP
ya está en la lista no la duplica.

---

## 4. Requisitos

| Para… | Hace falta |
|---|---|
| Leer/marcar **por el VPS** | El router con el servicio **`www` (80)** o **`www-ssl` (443)** habilitado, permitiendo `10.50.50.0/24` (el túnel) — el VPS prueba 443 y después 80 |
| Leer/marcar **por el VPS** | **El túnel arriba** (`wg show wg0` con handshake en el VPS) y la IP del router en `wg1` **igual** a `config_mikrotik.mikrotikTunelIp` |
| Leer/marcar **directo** | El panel local conectado (API `8728`, o `8729` con SSL) |
| Escribir en el router | Que el usuario del MikroTik tenga permiso sobre `/ip/dhcp-server/lease` y `/ip/firewall/address-list` (con `admin` alcanza) |
| Leer/marcar | La **API Key** del VPS cargada (`config_mikrotik/{uid}.vpsApiKey`) |

Comandos de verificación en el **MikroTik**:

```routeros
/ip service print where name~"www"      # www (80) en disabled=no y address=10.50.50.0/24,...
/ip firewall filter print where comment~"StarkGo"
/ping 10.50.50.1 count=3                # el VPS (hub) tiene que responder
```

Y en el **VPS** (para ver qué IP/puerto está usando):

```bash
pm2 logs starkgo-api --lines 200 --nostream | grep -E "\[MIKROTIK\]|\[LEASES\]"
# [MIKROTIK] 10.50.50.15:443 no respondió (…) → probando :80    ← fallback de puerto
# [LEASES] Error leyendo leases: …                              ← el detalle del fallo
```


---

## 5. Endpoints nuevos del VPS

| Método | Ruta | Para qué |
|---|---|---|
| GET | `/mikrotik/leases?apikey=…` | Lista los leases del DHCP del router (normalizados) |
| POST | `/mikrotik/lease/marcar` | `{apikey, ip, nombre}` → estático + comentario + address-list |
| — | acción de cola `marcarLease` | Respaldo: el router lo aplica en el próximo ciclo |

Archivos:

| Parte | Archivo |
|---|---|
| App · pantalla | `stark_go/lib/pages/leases_mikrotik/leases_mikrotik_widget.dart` |
| App · servicio | `stark_go/lib/services/mikrotik_leases_service.dart` |
| App · router local | `stark_go/lib/services/mikrotik_local_api.dart` (`obtenerLeasesDhcp`, `marcarLeaseDhcp`) |
| App · VPS | `stark_go/lib/services/vps_service.dart` (`obtenerLeases`, `marcarLease`) |
| Alta de cliente | `stark_go/lib/pages/crear_usuario/crear_usuario_widget.dart` (precarga + botón) |
| Entrada en la app | `stark_go/lib/pages/vpn/vpn_widget.dart` (tarjeta **«IPs del MikroTik»** en *VPN · Antenas*) |
| VPS | `functions/index.js` (`/mikrotik/leases`, `/mikrotik/lease/marcar`, acción `marcarLease`) |

---

## 6. Problemas típicos

| Síntoma | Causa / solución |
|---|---|
| «No pude leer los equipos del MikroTik» | El VPS no llega al router. Probá desde el panel local (directo). El texto de error dice qué camino falló |
| …y **el túnel está arriba** (WebFig entra) | El VPS hablaba con la **IP local** (`10.10.15.1`): desde la v2.8 usa la del túnel (`10.50.50.15`). Subí `functions/index.js` y `pm2 restart starkgo-api` |
| …y el log del VPS dice `:443 no respondió … → probando :80` | Normal si tenés `www` (80) y no `www-ssl` (443). Si igual falla, revisá que `www` permita `10.50.50.0/24` |
| `El MikroTik (10.50.50.15) respondió 401` | Usuario o clave del router mal en `config_mikrotik` (o el usuario no tiene permisos) |
| `El MikroTik (…) respondió 404` | Ruta REST inexistente en esa versión de RouterOS, o falta el paquete hotspot |
| La lista sale vacía | El router no tiene leases todavía (las antenas se conectan y aparecen), o estás filtrando por *Dinámicas* y son fijas |
| «Esa IP ya está en uso» | Esa IP figura como cliente/sectorial en la app: revisá antes de usarla |
| No queda **estática** | El usuario del MikroTik no tiene permiso para `make-static`, o el REST falló: la app igual encola el comando (revisá la cola) |
| Se marcó pero la antena cambió de IP | Pasó a estática **después** de que el DHCP ya había reasignado: volvé a marcarla con la IP nueva |

---

## 7. Relacionado

| Tema | Documento |
|---|---|
| Antenas y VPN (abrir airOS, IPs de antenas) | `CONFIGURAR_VPN.md` / `VPN_INSTRUCCIONES.md` |
| Cola del VPS (por qué a veces tarda 1-5 min) | `VPS_INSTRUCCIONES.md` (§5) |
| Portal de morosos (usa la address-list y `ip-binding`) | `PORTAL_MOROSOS.md` |
