# Diagnóstico: "cambio los megas y el MikroTik no los aplica"

## 1. Dónde está el problema (comprobado)

La app **sí** manda el comando al VPS. Lo que fallaba es la **aplicación en el
router**. Prueba: el propio VPS reporta (GET `http://5.161.88.42:3000/`):

```json
"colas_activas":  { "sg_6m8FH1H0_": 0, "sg_y9uLCZqC_": 0, ... },
"colas_en_vuelo": { "sg_tLuSPzF3_": 7, "sg_y9uLCZqC_": 61 }
```

* `colas_activas` = comandos todavía **sin bajar**. Estaba en 0.
* `colas_en_vuelo` = comandos que el MikroTik **ya bajó y nunca confirmó**
  (`/cola/ack`). Había **68 atascados**.

Traducido: el router descargó el `.rsc` y el `/import` **nunca terminó bien**
(por eso no llega la confirmación), así que **no se aplicó nada**: ni la Simple
Queue (megas) ni la address-list `morosos`.

### Por qué se corta el `/import`

RouterOS corta el archivo **completo** en la **primera línea que falla**. Los
comandos secundarios que se encolaban junto a los megas dependían de
subsistemas que tu router puede no tener:

| Comando | Depende de | Si falta → |
|---|---|---|
| `hotspot-desbloquear` / `hotspot-bloquear` | paquete **hotspot** | error → corta TODO |
| `pppoeCrear` | **`pool-pppoe`** y `/ppp` | error → corta TODO |
| `marcarLease` | `/ip dhcp-server` | error → corta TODO |

Y esos comandos se encolan **siempre** (al crear/editar un cliente se manda la
Simple Queue **y** el `ip-binding bypassed` **y** el marcado del lease). Con
que uno solo falle, los megas y el corte por mora se pierden también.

## 2. Cómo ver los comandos que se le mandan al router

**Opción A — desde la app:** Config. MikroTik → tarjeta **Cola del VPS** →
botón **"Ver los comandos que se le mandan al router"**.

**Opción B — desde el navegador / terminal** (con tu API Key, la ves en
**Config. MikroTik → "Tu clave de acceso"**):

```powershell
# Windows PowerShell
(Invoke-WebRequest "http://5.161.88.42:3000/cola/diag?apikey=TU_APIKEY" -UseBasicParsing).Content
```

```bash
# Linux/macOS
curl "http://5.161.88.42:3000/cola/diag?apikey=TU_APIKEY"
```

Devuelve:

```json
{
  "pendientes": [ { "accion": "limitarMegas", "ip": "192.168.1.50", "comando": ":if (...) do={ /queue simple set ... max-limit=20M/50M ... }" } ],
  "enVuelo": { "comandos": 3, "entregas": 7, "edadSegundos": 42, "rsc": "..." },
  "historial": [ { "comandos": 3, "entregas": 7, "confirmado": false, "confirmadoEn": null } ],
  "ultimaConfirmacion": "2026-09-30T19:45:31.205Z"
}
```

### Cómo leerlo

| Lo que ves | Qué significa |
|---|---|
| `enVuelo: null` y `pendientes` con datos | El router **todavía no pidió** la cola → revisá el scheduler `starkgo-scheduler` |
| `entregas` sube y `historial.confirmado = false` | El router baja el lote y **el `/import` falla** (mirá `/log print`) |
| `historial.confirmado = true` y `ultimaConfirmacion` reciente | Todo llegó y se aplicó: el problema está en el **nombre/IP de la cola** o en una regla de firewall |

El `rsc` se puede copiar y pegar **tal cual** en WinBox → *New Terminal*: el
RouterOS va a marcar la línea con error (en la terminal o en `/log print`).

## 3. Qué se corrigió (esta versión)

1. **Un comando malo ya no borra todo el lote.** Los comandos que dependen de
   subsistemas opcionales (hotspot, PPPoE, lease) van envueltos en
   `:do { ... } on-error={ :log warning "StarkGo: no se pudo aplicar X" }`.
   El resto del lote se aplica igual y el error queda en el log del router.
   Los comandos **críticos** (`limitarMegas`, `bloquear`, `desbloquear`) siguen
   sin envolver: si fallan, el VPS reintenta en vez de perderlos.
2. **Reactivar un cliente ya no lo "desbloquea" sin querer.** El comando
   `desbloquear` sacaba la IP de **todas** las address-list (`morosos`,
   `starkgo`, `starkgo_admin`); ahora sólo de `morosos`.
3. **Crear/editar un cliente ya no manda un `desbloquear`.** Sólo crea el
   `ip-binding bypassed` (`hotspot-desbloquear`), no toca la lista `morosos`.
4. **Fallos visibles en vez de silenciosos.** Si la "IP antena" del cliente no
   es una IPv4 válida, o la velocidad no está en formato RouterOS (`10 Megas`
   en vez de `10M`), el VPS responde **400** y la app te avisa, en lugar de
   encolar un comando que no hacía nada (o dejaba la cola en `1M/1M`).
5. **Mismo nombre de cola al crear y al editar** (`nombreCola`): antes el crear
   usaba `"Juan "` (con espacio) y el editar `"Juan"`, y el router creaba una
   **segunda** cola: la vieja seguía limitando.
6. **Se puede suspender sin WhatsApp.** Antes, si no tenías Evolution API
   configurada, la app **abortaba** el poner en mora (el cliente seguía
   navegando). Ahora suspende igual y sólo avisa que no salió el mensaje.
7. **Nuevo `GET /cola/diag`** + botón en la app para ver el comando exacto.
8. **La ráfaga (burst) volvió, pero OPCIONAL y en su propia línea** (ver el
   apartado siguiente). Sin ráfaga configurada, el comando es exactamente el
   mismo de antes.

### Ráfagas (burst): cómo quedaron (aditivo, a prueba de `/import`)

* La ráfaga **ya no viaja dentro del mismo `set` que el `max-limit`**. La
  línea crítica `/queue simple set ... max-limit=subida/bajada` queda
  **idéntica** a como estaba; sólo si la velocidad tiene ráfaga se agrega
  **una segunda línea**, envuelta en `:do { } on-error={ :log warning ... }`.
  Si el router la rechaza (versión vieja, valores raros), se pierde la ráfaga
  pero **nunca** los megas, la address-list `morosos` ni los bindings.
* `burst-time` se manda **`N/N`** (subida/bajada). El bug original era
  `burst-time=8`: RouterOS pedía "expected value of download-burst-time" y eso
  cortaba el `/import` **completo**. Ahora se valida `1..3600` entero, sin
  unidad, y se repite en los dos lados.
* `burst-limit` y `burst-threshold` son `subida/bajada` igual que `max-limit`,
  y se descartan si no cumplen lo que exige RouterOS:
  `burst-limit ≥ max-limit` y `0 < umbral < burst-limit`.
* La ráfaga es **por velocidad**: Firestore `velocidades/{uid}` →
  `perfiles["2M/10M"] = { burstSubida, burstBajada, umbralSubida, umbralBajada, tiempo }`
  (mismo formato de la versión anterior, así que las ráfagas viejas se leen).
  Una velocidad sin perfil = cola sólo con `max-limit`.
* En la app: **Config. MikroTik → Velocidades MikroTik** tiene el switch
  *Ráfaga (burst) de esta velocidad* al agregar y al editar. Los valores se
  validan contra la velocidad que se está guardando (mismos límites que el
  VPS), y la tarjeta de cada velocidad muestra la ráfaga aplicada o
  *"Sin ráfaga"*.


## 4. Pasos para probarlo

1. Subir `functions/index.js` y `functions/cola.js` al VPS y reiniciar el
   servicio (`pm2 restart starkgo`). Ojo: al reiniciar se limpian los 68
   comandos atascados (están en memoria).
2. En la app: cambiar la velocidad de un cliente en **Detalle cliente** →
   **Guardar**.
3. **Cola del VPS → Verificar** (debe bajar a 0 en el próximo ciclo del
   scheduler) y **Ver los comandos** (debe listar el `max-limit` nuevo).
4. Si sigue sin aplicarse: copiar el `rsc` y pegarlo en New Terminal del
   MikroTik, o mirar `/log print where message~"StarkGo"`.

## 5. Qué tiene que estar en el MikroTik (comandos exactos)

Reemplazá `TU_APIKEY` por la de **Config. MikroTik → "Tu clave de acceso"**.
Todo esto se pega en **WinBox → New Terminal**.

### Paso 0 — Device-Mode (¡el que rompe todo en silencio!)

```routeros
/system/device-mode/print
```

Si dice `mode: home`, el RouterOS **bloquea el scheduler y el fetch** aunque
todo esté bien escrito. Cambialo (y después **desconectá la energía**, no el
botón reset):

```routeros
# v7.17 o más nuevo
/system/device-mode/update mode=advanced
# v7.0 a v7.16 y v6.49
/system/device-mode/update mode=enterprise
```

### Paso 1 — Script `starkgo-sync` (opcional, sirve para probar a mano)

```routeros
/system script add name=starkgo-sync policy=read,write,policy,test source="/tool fetch url=\"http://5.161.88.42:3000/cola?apikey=TU_APIKEY\" mode=http dst-path=cola.rsc; /import cola.rsc; /file remove cola.rsc; /file remove starkgo-ack.tmp"
```

### Paso 2 — Scheduler `starkgo-scheduler` (esto es lo que baja los comandos)

```routeros
/system scheduler add name=starkgo-scheduler interval=2m on-event="/tool fetch url=\"http://5.161.88.42:3000/cola?apikey=TU_APIKEY\" mode=http dst-path=cola.rsc; /import cola.rsc; /file remove cola.rsc; /file remove starkgo-ack.tmp" start-time=startup comment="StarkGo"
```

### Paso 3 — Regla de firewall (sin esto el moroso sigue navegando)

```routeros
:if ([:len [/ip firewall filter find where comment="Bloqueo a Morosos"]] > 0) do={ /ip firewall filter remove [find where comment="Bloqueo a Morosos"] }
/ip firewall filter add chain=forward src-address-list=morosos action=drop place-before=0 comment="Bloqueo a Morosos"
```

Va con `place-before=0` porque la regla tiene que quedar **arriba** de los
`accept` y de cualquier `fasttrack-connection`; si queda al final de la cadena,
el moroso navega igual.

### Verificación (en este orden)

```routeros
# 1) ¿el router llega al VPS?
/tool fetch url="http://5.161.88.42:3000/" mode=http dst-path=prueba.txt
/file print where name="prueba.txt"      # debe existir y tener ~370 bytes

# 2) ¿el scheduler existe y está habilitado?
/system scheduler print detail where name="starkgo-scheduler"

# 3) forzar un ciclo AHORA (no esperes los 2 minutos)
/system scheduler run starkgo-scheduler
:delay 3s
/file print where name="cola.rsc"        # si NO queda, el import terminó

# 4) ¿qué pasó? (acá sale la línea que falla)
/log print where message~"StarkGo"
/log print where topics~"script"

# 5) ¿se aplicó?
/queue simple print where name~"Juan"
/ip firewall address-list print where list=morosos
```

### Prueba manual línea por línea (la más útil)

```routeros
/tool fetch url="http://5.161.88.42:3000/cola?apikey=TU_APIKEY" mode=http dst-path=cola.rsc
/file print where name="cola.rsc"
/import cola.rsc
```

El `/import` te va a **marcar en pantalla la línea exacta** que falla (y también
queda en `/log print`). Al llegar al final del archivo se ejecuta la línea de
confirmación (`/cola/ack`), así que el VPS deja de reintentar ese lote.

## 6. Tests

```bash
cd functions && npm test      # comandos, cola, ack, ráfagas, validaciones, diagnóstico
cd stark_go && flutter test   # incluye velocidad_utils_test.dart (velocidad + ráfaga)
```
