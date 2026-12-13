# 🔑 API Keys y estado del túnel: cómo revisarlo EN EL VPS

> Este documento contesta una sola pregunta: **"¿mi API Key quedó bien en el
> VPS y mi MikroTik está realmente conectado?"**.
> Para configurar el túnel, ver `CONFIGURAR_VPN.md`; para el registro desde la
> app, `VPN_INSTRUCCIONES.md`.

---

## 0. Sin entrar al VPS (10 segundos, desde tu PC)

```bash
# a) ¿Qué versión corre y qué endpoints trae? (no necesita key)
curl -s http://5.161.88.42:3000/
# ✅ {"status":"StarkGo API v3.0","endpoints_wireguard":["/wg/info","/wg/diag",...]}
# ❌ si dice v2.5/2.6/2.7 o NO aparece "/wg/diag" → falta subir index.js (ver §7)

# b) ¿Tu API Key es válida en el VPS y cómo está tu MikroTik?
curl -s "http://5.161.88.42:3000/wg/diag?apikey=sg_6m8FH1H0_437511"
# ✅ 200 → tu key está OK (y te dice si el peer está aplicado, si hay handshake, etc.)
# ❌ 401 → esa key NO está en `config_mikrotik.vpsApiKey` de NINGUNA empresa
# ❌ 404 → el VPS tiene un index.js viejo (no conoce /wg/diag)
```

### Qué te devuelve `/wg/diag` (solo de tu cuenta, nunca de otra empresa)

| Campo | Qué significa |
|---|---|
| `apikeyValida` | El VPS encontró tu key en Firestore → la autenticación funciona |
| `apikeyEnCache` | Ya estaba en la memoria del VPS. Si es `false` pero `apikeyValida` es `true`, el VPS la refrescó en ese mismo momento |
| `uid` | La cuenta dueña de la key (tiene que ser la tuya) |
| `mikrotik.tunelIp` | La IP de tu MikroTik dentro del túnel (ej. `10.50.50.15`) |
| `mikrotik.publicKey` | Tu Public Key de `wg1` (enmascarada) + si tiene formato válido |
| `mikrotik.registradoEn` | Cuándo se registró. **Lo escribe el VPS, no la app** |
| `mikrotik.peerEnWg0StaticConf` / `peerEnWg0Conf` | Si tu peer quedó escrito en los archivos de WireGuard del VPS |
| `redAntenas` | La subred de antenas del túnel (la que resolvió el VPS) |
| `wg.corriendo` / `wg.peerAplicado` | Si `wg0` está arriba y tu peer está aplicado **en vivo** en la interfaz |
| `wg.handshakeSegundos` | Hace cuántos segundos habló tu MikroTik (`null` = nunca) |
| `wg.endpoint` | IP:puerto desde donde se conectó tu MikroTik (`null` = todavía no) |
| `wg.rutaSubred` | La ruta de la subred de antenas por `wg0` en el VPS |
| `peersDinamicos` | Cuántos teléfonos/técnicos hay registrados |
| `revisar` | **La lista de causas probables ya interpretadas: leé esto primero** |

> 🔎 Si `revisar` trae `✅ Todo en orden` y `wg.handshakeSegundos` es un número
> chico (< 180), el VPS está bien y el problema está **del lado del MikroTik**
> (o del teléfono). Ese caso se diagnostica en `CONFIGURAR_VPN.md` §8.

## 1. Dónde vive la API Key (las dos copias)

La clave **no** está guardada en un archivo del VPS: el VPS la lee de Firestore.
Hay dos lugares donde "existe":

| Dónde | Qué es | Cómo se actualiza |
|---|---|---|
| Firestore `config_mikrotik/{uid}.vpsApiKey` | **La verdad.** La escribe la app al tocar **Guardar** en *Config. MikroTik* | La app (o vos, desde Firestore) |
| Memoria del VPS (`apikeysValidas`) | Cache en RAM que se llena al arrancar con **todas** las `vpsApiKey` de `config_mikrotik` | Arranque del servicio, cada **5 min**, y **al instante** si llega una key que no está (máx. 1 refresco cada 10 s) |

Consecuencias prácticas:

- Si cambiás la key en Firestore y **no** reiniciás el VPS, igual funciona:
  el primer request con la key nueva fuerza el refresco.
- Si el VPS **no** puede leer Firestore (credenciales vencidas, sin red), su
  cache queda viejo y **todas** las keys empiezan a fallar con 401.
- El formato que genera la app es `sg_<8 primeros del uid>_<7 dígitos>`
  (ej. `sg_6m8FH1H0_437511` → cuenta `6m8FH1H0vONXiJrwJEWqDTZnjXG2`).

---

## 2. Entrar al VPS y ver la versión + el log

```bash
ssh root@5.161.88.42

# ¿Está corriendo y hace cuánto?
pm2 list
# 👀 "starkgo-api" tiene que estar "online" y con pocos restarts.

# Últimas líneas (versión + cache de claves + registros del MikroTik)
pm2 logs starkgo-api --lines 200 --nostream

# Solo lo importante: autenticación y WireGuard
pm2 logs starkgo-api --lines 500 --nostream | grep -E "\[Auth\]|\[WG\]"
```

Lo que tenés que ver:

| Línea en el log | Qué significa |
|---|---|
| `StarkGo API puerto 3000 v3.0 - lista` | El servicio arrancó con el `index.js` nuevo |
| `[Auth] N apikeys validas en cache` | El VPS leyó Firestore y tiene N claves distintas (una por empresa). Si dice `0` → **no pudo leer Firestore** (credenciales) |
| `[WG] MikroTik registrado uid=… ip=10.50.50.15 red=10.10.15.0/24` | Tu registro del MikroTik **llegó y se aplicó**. Esta línea solo la escribe el endpoint `/wg/register-mikrotik` |
| `[WG] Comando falló: wg set wg0 peer …` | El peer se guardó en el archivo pero **no** se aplicó en vivo (interfaz caída): ver §4 |
| `[Auth] Error actualizando cache: …` | El VPS no está llegando a Firestore: las keys van a empezar a dar 401 |

Para reiniciar después de subir un `index.js` nuevo:

```bash
pm2 restart starkgo-api && pm2 logs starkgo-api --lines 20 --nostream
```

## 3. Ver TODAS las API Keys guardadas (desde el VPS)

El VPS tiene el `serviceAccountKey.json` de Firebase, así que puede leer
`config_mikrotik` (la fuente de verdad de las keys). Con esto ves de una todas
las empresas, sus keys, su IP de túnel y su subred:

```bash
# 1) ¿Dónde está el index.js? (esa es la carpeta con serviceAccountKey.json)
pm2 info starkgo-api | grep -i "script path"
cd /root/starkgo/functions        # ← la carpeta que devolvió el comando anterior

# 2) Crear el script de revisión (se borra al final)
cat > ver-keys.js <<'EOF'
const admin = require('firebase-admin');
admin.initializeApp({
  credential: admin.credential.cert(require('./serviceAccountKey.json')),
});
const db = admin.firestore();

const args = process.argv.slice(2);
const full = args.includes('--full');
const iBuscar = args.indexOf('--buscar');
const buscar = iBuscar >= 0 ? args[iBuscar + 1] : null;

const mostrar = (k) => (!k ? '(vacía)' : full ? k : `${k.slice(0, 5)}…${k.slice(-4)}`);
const fecha = (t) => {
  if (!t) return 'NO registrado';
  return t.toDate ? t.toDate().toISOString() : String(t);
};

(async () => {
  const cfg = await db.collection('config_mikrotik').get();
  const vpn = await db.collection('vpn_config').get();
  const redDe = {};
  vpn.docs.forEach((d) => { redDe[d.id] = (d.data() || {}).redAntenas || '—'; });

  console.log(`\nconfig_mikrotik: ${cfg.size} empresas\n`);
  console.log(
    'UID'.padEnd(30), 'API KEY'.padEnd(16), 'IP túnel'.padEnd(14),
    'subredLocal'.padEnd(18), 'redAntenas'.padEnd(18), 'registrado'
  );
  cfg.docs.forEach((d) => {
    const c = d.data() || {};
    console.log(
      d.id.padEnd(30),
      mostrar(c.vpsApiKey).padEnd(16),
      String(c.mikrotikTunelIp || '—').padEnd(14),
      String(c.subredLocal || '—').padEnd(18),
      String(redDe[d.id] || '—').padEnd(18),
      fecha(c.mikrotikRegistradoEn)
    );
  });

  const peers = await db.collection('wg_peers').get();
  console.log(`\nwg_peers (teléfonos/técnicos): ${peers.size}`);
  peers.docs.forEach((d) => {
    const p = d.data() || {};
    console.log(' ', String(p.nombre || '—').padEnd(20), String(p.ip || '—').padEnd(14), p.propietarioUid);
  });

  if (buscar) {
    const dueno = cfg.docs.find((d) => (d.data() || {}).vpsApiKey === buscar);
    console.log(`\n--buscar ${mostrar(buscar)}`);
    console.log(
      dueno
        ? `  OK Existe → uid ${dueno.id}`
        : '  NO existe: ninguna empresa tiene esa API Key en config_mikrotik.vpsApiKey'
    );
  }
  process.exit(0);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
EOF

# 3) Correrlo
node ver-keys.js
node ver-keys.js --full                       # claves completas (para comparar con la app)
node ver-keys.js --buscar sg_6m8FH1H0_437511  # ¿existe ESTA key? ¿de qué uid?

# 4) Borrarlo cuando terminás (tiene la ruta del service account)
rm ver-keys.js
```

Salida esperada (ejemplo):

```text
config_mikrotik: 2 empresas

UID                            API KEY          IP túnel        subredLocal        redAntenas         registrado
6m8FH1H0vONXiJrwJEWqDTZnjXG2   sg_6m…7511       10.50.50.15     10.10.15.1/24      10.10.15.0/24      2026-09-22T14:50:15.000Z
otraEmpresaUid1234567890abcd   sg_ot…1234       10.50.50.6      —                  10.10.20.0/24      —

wg_peers (teléfonos/técnicos): 3
```

Lectura rápida del resultado:

- **Tu fila existe** → la key está bien guardada y el VPS la va a aceptar.
- **`registrado` con fecha** → el registro del MikroTik llegó al VPS
  (ese campo lo escribe el servidor, no la app).
- **`subredLocal` ≠ `redAntenas`** → en Firestore quedó tu red escrita a mano
  (ej. `10.10.15.1/24`) y el VPS usa la **dirección de red** (`10.10.15.0/24`).
  La que manda para WireGuard y las rutas es `redAntenas`.
- **`IP túnel` vacía** → todavía no tocaste **Generar IP del túnel** en la app.

## 4. ¿El MikroTik quedó aplicado en WireGuard?

Los peers fijos (tu MikroTik) viven en dos archivos — ver `CONFIGURAR_VPN.md` §5.2:

| Archivo | Qué tiene |
|---|---|
| `/etc/wireguard/wg0.interface.conf` | El `[Interface]` del hub (se crea una vez con `POST /wg/init`) |
| `/etc/wireguard/wg0.static.conf` | Los peers fijos: tu MikroTik |
| `/etc/wireguard/wg0.conf` | **Regenerado** = interface + estáticos + peers de `wg_peers` |

```bash
# 1) ¿Está el peer del MikroTik en el archivo estático?
grep -n -B1 -A3 "PublicKey" /etc/wireguard/wg0.static.conf
# Esperado:
#   # MikroTik
#   [Peer]
#   PublicKey = 8uIsK09kmg+...
#   AllowedIPs = 10.50.50.15/32, 10.10.15.0/24
#   PersistentKeepalive = 25

# 2) ¿Quedó también en el wg0.conf regenerado?
grep -n "8uIsK09kmg" /etc/wireguard/wg0.conf

# 3) ¿Está APLICADO en la interfaz (no solo escrito en el archivo)?
wg show wg0
# peer: 8uIsK09kmg+...
#   endpoint: 181.x.x.x:13231          ← tu MikroTik se conectó (vacío = nunca conectó)
#   allowed ips: 10.50.50.15/32, 10.10.15.0/24
#   latest handshake: hace N segundos   ← si no aparece, nunca hubo handshake
#   transfer: 1.2 KiB received, 3.4 KiB sent

# 4) Ruta hacia la subred de antenas + reenvío de paquetes
ip route show dev wg0
#   10.10.15.0/24 dev wg0 scope link   ← sin esta línea, el teléfono no llega a las antenas
sysctl -n net.ipv4.ip_forward          # tiene que decir 1

# 5) Si el peer está en el archivo pero NO en "wg show":
wg syncconf wg0 <(wg-quick strip wg0)
```

> 💡 Lo mismo que estos 5 pasos, en un solo JSON: `curl
> "http://5.161.88.42:3000/wg/diag?apikey=TU_KEY"` (campos `mikrotik.*` y `wg.*`).

---

## 5. Tabla de diagnóstico rápida

| Lo que ves | Qué significa | Qué hacer |
|---|---|---|
| `/wg/diag` → **401** | El VPS no reconoce esa key: no está en ninguna `config_mikrotik.vpsApiKey` | Copiar la key de *Config. MikroTik → Tu clave de acceso*, **Guardar** y reintentar |
| `/wg/diag` → **404** | `index.js` viejo en el VPS | Subir `functions/index.js` + `pm2 restart starkgo-api` (ver §7) |
| `[Auth] 0 apikeys validas en cache` | El VPS no pudo leer Firestore | Revisar `serviceAccountKey.json`, la fecha/hora del server y la salida a internet |
| `/wg/diag` → 200 pero `mikrotik.publicKey: null` | El MikroTik nunca se registró | *Configurar VPN* → **Generar IP del túnel** → **Registrar el MikroTik en el VPS** |
| `peerEnWg0StaticConf: false` | El registro no llegó al VPS (o falló a mitad de camino) | Reintentar desde la app y mirar qué error devuelve (401/404/409/500) |
| `peerEnWg0Conf: false` (con el static OK) | El `wg0.conf` no se regeneró | Volver a registrar; si sigue, el `index.js` del VPS está viejo |
| `peerAplicado: false` (con el peer en el archivo) | La interfaz estaba caída cuando se registró | `wg syncconf wg0 <(wg-quick strip wg0)` o `wg-quick down wg0 && wg-quick up wg0` |
| `handshakeSegundos: null` | El router nunca habló con el hub | En el MikroTik: `wg1` → **Endpoint** `5.161.88.42:1234`, **Public Key del servidor**, **Allowed Addresses** `10.50.50.0/24`, **Keepalive 25**; y que tenga internet |
| `handshakeSegundos` > 180 | El router está apagado o sin internet | Revisar el router / su salida a internet |
| Handshake OK pero `transferenciaRx: 0` | El túnel levanta pero no pasa tráfico | Revisar `AllowedIPs` en los dos lados y el firewall del VPS (`ip_forward` / `iptables`) |
| `rutaSubred: null` | Falta la ruta de la subred de antenas | `ip route replace 10.10.15.0/24 dev wg0` (el VPS la agrega al registrar) |
| `redAntenas: null` | El VPS todavía no asignó subred de antenas | Registrar de nuevo desde la app |
| La app dice *"La subred … ya está en uso por otra empresa"* | Otra empresa declaró la misma red | Declarar otra red o activar **netmap** |
| `subredLocal` ≠ `redAntenas` | Quedó guardada tu IP con `/24` en vez de la dirección de red | En la app escribir la **red** (`10.10.15.0/24`) y **Guardar**; el túnel igual usa `redAntenas` |

## 6. Tu caso: registro del 22/09 a las 9:50

Los datos que quedaron en `config_mikrotik/6m8FH1H0vONXiJrwJEWqDTZnjXG2`:

| Campo | Valor | Lectura |
|---|---|---|
| `vpsApiKey` | `sg_6m8FH1H0_437511` | Formato correcto: `sg_` + los 8 primeros del uid (`6m8FH1H0`) + 7 dígitos |
| `propietarioUid` | `6m8FH1H0vONXiJrwJEWqDTZnjXG2` | Es tu cuenta → la key es tuya y el VPS la reconoce |
| `mikrotikTunelIp` | `10.50.50.15` | IP del router dentro del túnel, correcta (pool `.2`–`.250`) |
| `mikrotikPublicKey` | `8uIsK09k…lXQ=` | **Este campo solo lo escribe el VPS** |
| `mikrotikRegistradoEn` | 22/09 9:50:15 | **También lo escribe el VPS** (y es posterior a los 3 pasos de WireGuard) |
| `subredLocal` | `10.10.15.1/24` | ⚠️ Es tu **IP**, no la red. Debería ser `10.10.15.0/24` (`ipLocal` `10.10.15.1` está bien) |
| `ipLocal` | `10.10.15.1` | Puerta de enlace del MikroTik en tu red local, correcto |
| `usarNetmap` | `false` | Modo normal (tu red local es única) |

**Conclusión:** el registro **sí llegó al VPS y la API Key es válida**. El
endpoint `/wg/register-mikrotik` escribe `mikrotikPublicKey` +
`mikrotikRegistradoEn` **al final** (después de `wgUpsertEstatico`,
`wgRegenerarConf`, `wg set` y la ruta), así que esos campos no pueden existir si
el alta hubiera fallado. Con `vpsApiKey` correcta y esa fecha, "no se actualizó"
no es un problema de keys: hay que mirar el **handshake** y la **ruta**.

Qué correr ahora (con tu key real, en la PC o en el VPS):

```bash
# 1) Estado completo del túnel (lo más rápido de todo)
curl -s "http://5.161.88.42:3000/wg/diag?apikey=sg_6m8FH1H0_437511"
#    Mirar: apikeyValida, mikrotik.peerEnWg0StaticConf, wg.peerAplicado,
#    wg.handshakeSegundos, wg.endpoint, wg.rutaSubred y la lista "revisar"

# 2) (en el VPS) ¿el router está hablando? ¿hay ruta?
wg show wg0 | grep -A4 "8uIsK09k"
ip route show dev wg0
```

Y en el **MikroTik** (es el 90% de los casos con "registró pero nada"):

```text
/wireguard/peer/print        # Endpoint = 5.161.88.42:1234, Allowed Address = 10.50.50.0/24
                             # Public Key = la del servidor (vpn_config.peerPublicKey)
                             # Persistent Keepalive = 25
/interface/wireguard/print   # wg1 con listen-port y la Private Key
/ip/address/print            # 10.50.50.15/24 en wg1
```

Si `wg.handshakeSegundos` es un número y `rutaSubred` está, el VPS está impecable:
el problema es el lado MikroTik o el teléfono (§8 de `CONFIGURAR_VPN.md`).

### 6.1 La captura de "VPN · Antenas" explica el "no me entra al MikroTik"

Qué muestra la app y qué significa:

| En la app | Valor | Lectura |
|---|---|---|
| Estado | **Conectado** | El túnel del **teléfono** está arriba (no dice nada del router) |
| MikroTik — WebFig | `10.10.15.1` | Es la IP del router en **su red local**: el túnel no la enruta → "no entra" |
| Antenas (badge) | `10.10.16.0/24` | La subred que el VPS le asignó al túnel (`vpn_config.redAntenas`) |
| Sin antenas | — | No hay `clientes.ipatn` ni `sectoriales` con IP registrados |

El teléfono **sólo** manda por el túnel `10.50.50.0/24` + `10.10.16.0/24` (los
`allowedIps` de `vpn_config`), y el VPS **sólo** enruta hacia tu MikroTik
`10.50.50.15/32` + `10.10.16.0/24`. Con tu red local en `10.10.15.0/24`, nada de
tu red es alcanzable → tampoco el panel del router en `10.10.15.1`.

Arreglo (según lo que quieras hacer ahora):

| Camino | Qué hacer | Resultado |
|---|---|---|
| **A · Entrar al router ya** | Abrí WebFig con la **IP del túnel**: `http://10.50.50.15` (la tarjeta *MikroTik — WebFig* ya la usa sola en esta versión) | Entrás al router sin cambiar nada más |
| **B · Ver las antenas** | *Configurar VPN* → tu red local `10.10.15.0/24` → **Guardar** → **Registrar el MikroTik** de nuevo (el VPS re-valida la subred) | La subred del túnel pasa a `10.10.15.0/24` y las antenas `10.10.15.x` abren directo |
| **B2 · Si la red está tomada** | Si el VPS contesta *"La subred 10.10.15.0/24 ya está en uso por otra empresa"* → activá **netmap** y pegá la regla NAT que da la app | Tu red sigue en `10.10.15.0/24` y las antenas abren como `10.10.16.x` |

Verificación con `/wg/diag`: en el camino **B** debe decir
`redAntenas: "10.10.15.0/24"`; en el **B2**, `10.10.16.0/24` con `usarNetmap`.
En los dos casos `wg.handshakeSegundos` tiene que ser un número chico. Si es
`null`, el router **nunca** levantó su `wg1` → seguí la *Guía de configuración*
de la app (o `CONFIGURAR_VPN.md` §6) para crear la interfaz, la IP del túnel, el
peer, la ruta y la regla de firewall `in-interface=wg1`.

---

## 7. Seguridad de la API Key

- La key llega **hasta el router**: el scheduler `starkgo-scheduler` y el script
  `starkgo-sync` del MikroTik la llevan embebida
  (`/tool fetch url="http://5.161.88.42:3000/cola?apikey=…"`).
- **No la pegues en chats, tickets ni capturas**: cualquiera con esa key puede
  encolar comandos para tu router. Si se filtró, rotala:

```text
1) App → Config. MikroTik → "Tu clave de acceso" → escribir una nueva
   (ej. cambiá el final: sg_6m8FH1H0_902411) → GUARDAR
2) Guardar otra vez para regenerar el script y el comando del scheduler
3) En el MikroTik: borrar el scheduler/script viejos e importar los nuevos
   (el VPS levanta la key nueva al instante: no hace falta reiniciarlo)
4) Verificar: curl "http://5.161.88.42:3000/wg/info?apikey=LA_KEY_NUEVA" → 200
```

- En el VPS, `ver-keys.js` (§3) queda con la ruta del `serviceAccountKey.json`:
  borralo con `rm ver-keys.js` cuando terminés.
- Las keys y el service account **no** están en git (`functions/.gitignore` los
  excluye): si alguien te pasa el repo, no va a tener ninguna credencial.

---

## 8. Para tener `/wg/diag` hay que subir el `index.js` (una vez)

```bash
# 1) En tu PC: subir functions/index.js al VPS (scp / WinSCP / git pull)
scp functions/index.js root@5.161.88.42:/root/starkgo/functions/index.js

# 2) En el VPS: reiniciar y verificar
cd /root/starkgo/functions && npm install && pm2 restart starkgo-api
curl -s http://5.161.88.42:3000/ | grep -o '"status":"[^"]*"'      # v3.0
curl -s http://5.161.88.42:3000/ | grep -o "/wg/diag"               # aparece
```

> 📌 Lo único que cambia con este `index.js` es el **endpoint de diagnóstico
> `/wg/diag`** (solo lectura) y los marcadores de versión: la autenticación, el
> registro del MikroTik y la cola siguen funcionando igual. Si preferís no
> tocarlo, todo lo de §2, §3 y §4 se hace igual por SSH.




