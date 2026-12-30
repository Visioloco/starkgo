# Ráfagas (burst): por qué no cambian en el MikroTik y cómo arreglarlo

## Diagnóstico (12/30/2026)

Síntoma: al editar un cliente desde **Detalle cliente**, la subida/bajada SÍ
cambia en el MikroTik, pero `burst-limit` / `burst-threshold` / `burst-time`
no cambian (o no aparecen).

**Causa: el VPS sigue con el `functions/cola.js` VIEJO.** Hasta esta versión,
`cola.js` **sacaba la ráfaga a propósito** (`_colaBaseQueue` sólo armaba
`target=... max-limit=subida/bajada`) porque antes RouterOS cortaba el
`/import` completo ("expected value of download-burst-time"). Por eso el
router recibe únicamente el `max-limit`: los megas cambian y la ráfaga no.

Prueba de que el problema es sólo el archivo del VPS (no la app):

| Qué | Estado |
|---|---|
| `stark_go/.../detalle_cliente_widget.dart:646` | llama a `VpsService.clienteCreado()` |
| `vps_service.dart:272-274` | `clienteCreado` lee la ráfaga con `obtenerRafaga()` y la suma al body del `POST /limitar` |
| `vps_service.dart:511-518` | `encolar()` hace lo mismo para cualquier `limitarMegas` |
| `functions/index.js:276 / 295` | `/limitar` ya recibe y reenvía los 5 campos + `ordenVelocidad` (sin cambios: `index.js` es el mismo de siempre) |
| `functions/cola.js` | **acá está el cambio**: `_colaBurst()` + `rosTiempo()` + `rosBps()` y la línea nueva en `construirComandos()` |

`git diff -- functions/cola.js` muestra que en `HEAD` (lo que está corriendo
en el VPS) la ráfaga NO se emite. `functions/cola.js` (local, 30/12 11:20) sí
la emite, en una línea APARTE y con `:do { } on-error={ }`:

```
:if ([:len [/queue simple find name="CLIENTE"]] > 0) do={ /queue simple set [find name="CLIENTE"] target=192.168.88.50/32 max-limit=5M/10M } else={ /queue simple add name="CLIENTE" target=192.168.88.50/32 max-limit=5M/10M }
:do { :if ([:len [/queue simple find name="CLIENTE"]] > 0) do={ /queue simple set [find name="CLIENTE"] burst-limit=10M/20M burst-threshold=3M/6M burst-time=8/8 } } on-error={ :log warning "StarkGo: no se pudo aplicar ráfaga CLIENTE" }
```

(visto con `cola.encolar()` + `cola.construirComandos()` para 5M/10M con
ráfaga 10M/20M, umbral 3M/6M y tiempo 8 s).

---

## Paso 1 — Subir `cola.js` al VPS (desde esta PC, PowerShell)

SSH del VPS escucha en el **puerto 443** (el 22 está cerrado) y pide
contraseña: no hay clave cargada en esta PC.

Primero, averiguar la carpeta real y el nombre del proceso en pm2:

```powershell
ssh -p 443 root@5.161.88.42 "ls -l /opt/starkgo/cola.js /root/starkgo/functions/cola.js 2>/dev/null; pm2 list"
```

Subir el archivo a la carpeta que exista (lo normal hoy es `/opt/starkgo`):

```powershell
cd C:\Users\FABI\Downloads\stark_go

# opción A (lo más probable)
scp -P 443 functions/cola.js root@5.161.88.42:/opt/starkgo/cola.js

# opción B (sólo si el `ls` de arriba la mostró)
scp -P 443 functions/cola.js root@5.161.88.42:/root/starkgo/functions/cola.js
```

## Paso 2 — Verificar sintaxis y reiniciar

```powershell
ssh -p 443 root@5.161.88.42 "cd /opt/starkgo && node --check cola.js && node --check index.js && pm2 restart starkgo && pm2 save"
```

> Si `pm2 list` mostró otro nombre (`starkgo-api`, `starkgo_go`, …), usar ese.
> Si el `index.js` del VPS fuera más viejo que `functions/index.js` (12/12),
> subirlo también: `scp -P 443 functions/index.js root@5.161.88.42:/opt/starkgo/index.js`.

## Paso 3 — Instalar la APK nueva en el teléfono

Las pruebas tienen que hacerse con **`StarkGo-v2.6.5+40.apk`** (raíz del
repo): es la que valida la ráfaga con las mismas reglas que el VPS
(`burst-limit ≥ velocidad`, `0 < umbral < burst-limit`, `tiempo` 1..3600).

## Paso 4 — Verificar SIN tocar el router (opcional pero rápido)

1. En la app: *Config. MikroTik → Tu clave de acceso* → copiar `sg_...`.
2. Editar la velocidad de un cliente (o crear uno) y, **dentro de los
   siguientes segundos**, pedir el diagnóstico:

```powershell
curl.exe "http://5.161.88.42:3000/cola/diag?apikey=sg_TU_CLAVE"
```

En `pendientes[].comando` (o en `enVuelo.rsc`) tiene que aparecer
`burst-limit=` / `burst-threshold=` / `burst-time=8/8`.
Si aparece **sólo** `max-limit`, entonces la ráfaga no se está mandando desde
la app (revisar Firestore: `velocidades/{uid}.perfiles["5M/10M"]` debe tener
`burstSubida`, `burstBajada`, `umbralSubida`, `umbralBajada`, `tiempo`).

## Paso 5 — Verificar EN el MikroTik

La cola la baja el scheduler del router (1 a 5 min): esperar un ciclo.

```routeros
/log print where message~"StarkGo"
/queue simple print detail where name~"CLIENTE"
```

- `burst-limit=10M/20M`, `burst-threshold=3M/6M`, `burst-time=8s/8s` y el
  `max-limit` normal ⇒ **listo**.
- Si en `/log` aparece `StarkGo: no se pudo aplicar ráfaga CLIENTE`, el router
  rechazó la línea (la cola igual quedó con sus megas). Probar a mano para ver
  el error exacto:

```routeros
/queue simple set [find name="CLIENTE"] burst-limit=10M/20M burst-threshold=3M/6M burst-time=8/8
```

  Y si ese comando manual funciona, pegar el `rsc` completo de `/cola/diag`
  (función → New Terminal) para ver en qué línea se corta.

## Nota

Apagar el switch de ráfaga **no borra** los `burst-*` de las Simple Queues que
ya existen (RouterOS conserva los atributos que no se le envían). Limpieza
manual, una vez por cliente:

```routeros
/queue simple set [find name="CLIENTE"] burst-limit=0/0 burst-threshold=0/0
```
