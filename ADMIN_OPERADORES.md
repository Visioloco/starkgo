# 🧑‍💼 Operadores — renovar membresía por plan y eliminar cuenta

Documento de las **dos acciones de administrador** que viven en la pantalla
**Lista operadores** (`stark_go/lib/pages/lista_operadores/lista_operadores_widget.dart`):

| Acción | Qué hace | Dónde corre |
|---|---|---|
| **Renovar membresía** | Suma meses al operador eligiendo **su plan** (App completa o Solo Vouchers) | Firestore, directo desde la app |
| **Eliminar** | Borra **todos los datos** del operador (Firestore + Firebase Authentication) | `POST /admin/eliminar-operador` del VPS |

> ⚠️ Ninguna de las dos acciones **cobra dinero**: son manuales (acuerdo por
> fuera de la app). La app lo dice en la tarjeta: *"Renovación manual · no se le
> cobra nada al operador"*.

---

## 1. Renovar membresía (con selector de plan)

### 1.1. Cómo se usa

1. **Home → menú lateral → Administración → Lista operadores**.
2. En la tarjeta del operador, botón **Renovar membresía**.
3. Se abre el selector con **dos pestañas** (las mismas que la pantalla de activación):
   - **App completa** → `kPlanes` (`1m`, `3m`, `6m`, `1a`)
   - **Solo Vouchers** → `kPlanesVouchers` (`v1m`, `v3m`, `v6m`, `v1a`)

   Abre directamente en la pestaña del **plan actual del operador** (si es
   "Solo Vouchers", abre en esa; si se desconoce, en "App completa").
4. Tocás el plan → diálogo **Confirmar renovación** con el resumen:
   plan, tiempo nuevo, desde cuándo cuenta, nuevo vencimiento y
   *"Cobro: Manual · no se cobra"*.
5. **Confirmar** → se escribe en Firestore y la tarjeta se refresca sola
   (el `StreamBuilder` escucha `user` con `rol == 'operador'`).

### 1.2. Cómo se calcula la fecha nueva

| Situación del operador | Fecha base |
|---|---|
| Todavía tiene membresía (vence en el futuro) | Su `fechaVencimiento` (se **acumula**) |
| Ya venció, o nunca tuvo fecha | **Hoy** |

Luego se suman **meses reales**, no días fijos:
`DateTime(base.year, base.month + plan.meses, base.day, ...)`.
Así *"1 Año"* son **12 meses exactos** y no se desfasa en meses de 28/30/31 días.
Es **la misma cuenta** que hace la activación por pago (`activarMembresia` en
`functions/index.js`), para que no haya dos criterios distintos.

### 1.3. Qué escribe en `user/{uid}` (mismo formato que el pago)

```js
{
  fechaVencimiento: <Timestamp>,      // base + meses
  planMembresia:    '3m',             // id del plan elegido (o 'v3m', 'v1a', ...)
  mesesMembresia:   3,
  activo:           true,
  ultimaRenovacion: <serverTimestamp>,
  plan: {
    tipo:            'completo',      // 'completo' | 'vouchers'
    id:              '3m',
    nombre:          '3 Meses',
    meses:           3,
    precio:          39,              // USD del catálogo (informativo)
    actualizado:     <serverTimestamp>,
    renovadoPorAdmin: true            // marca: renovó el dueño, no una pasarela
  }
}
```

Se escribe con `set(..., { merge: true })`: **nunca** se pisan `nombre`,
`correo`, `rol`, `admin` ni lo que ya tenga el perfil.
El campo `plan.tipo` es el que lee el Home para decidir si el operador ve toda
la app o sólo el módulo MikroTik Local (Perfiles + Fichas/Vouchers + Hotspot).

### 1.4. Planes disponibles (los mismos de la activación)

| Pestaña | id | Duración | Meses | Precio USD |
|---|---|---|---|---|
| App completa | `1m` | 1 Mes | 1 | 15 |
| App completa | `3m` | 3 Meses | 3 | 39 |
| App completa | `6m` | 6 Meses | 6 | 69 |
| App completa | `1a` | 1 Año | 12 | 120 |
| Solo Vouchers | `v1m` | 1 Mes | 1 | 3 |
| Solo Vouchers | `v3m` | 3 Meses | 3 | 8 |
| Solo Vouchers | `v6m` | 6 Meses | 6 | 15 |
| Solo Vouchers | `v1a` | 1 Año | 12 | 30 |

> 📌 Si cambiás precios o agregás planes, se cambia **sólo** en
> `stark_go/lib/plan_model.dart`: la lista de operadores y la pantalla de
> activación comparten el mismo catálogo.

### 1.5. Detalles de la UI

- Mientras hay una renovación en curso, **todos** los botones de la lista se
  bloquean y sólo la tarjeta afectada muestra el spinner.
- Los avisos salen por `SnackBar`: verde al renovar, rojo si Firestore falla
  (por ejemplo `permission-denied` por reglas).
- La renovación **no** toca órdenes, pasarelas ni `pagos`: es una escritura
  directa del administrador autenticado.

### 1.6. Filtros y búsqueda de arriba (Activos / Pronto / Vencidos)

Arriba de la lista están los **4 contadores**, y ahora son **botones de filtro**
(antes eran sólo informativos):

| Chip | Al tocarlo muestra | Color |
|---|---|---|
| **Total** | todos los operadores (quita el filtro) | azul |
| **Activos** | los que vencen en **más de 30 días** | verde |
| **Pronto** | los que vencen **en 30 días o menos** | ámbar |
| **Vencidos** | los que ya vencieron o **no tienen fecha** | rojo |

- El chip activo se marca **más fuerte** (fondo y borde del color), así se ve de
  un vistazo qué filtro está puesto.
- **Tocar el chip activo otra vez** (o tocar **Total**) quita el filtro.
- Los contadores siempre muestran los totales **reales** (no cambian con el
  filtro): sirven para saber cuántos hay de cada estado.
- Cuando hay un filtro puesto aparece la línea
  `Mostrando 3 de 12 · Vencidos   [Limpiar]` justo debajo del buscador; el botón
  **Limpiar** borra el filtro **y** el texto del buscador.
- El filtro de estado **se combina** con el buscador (por nombre o correo).
- Si no hay resultados, el mensaje cambia según el caso
  ("No hay operadores activos", "No hay operadores vencidos", …) y ofrece un
  botón **Quitar filtros**.

> 🐞 **Arreglado:** la **"x" del buscador no borraba el texto** (sólo quitaba el
> filtro interno, porque el `TextField` no tenía `TextEditingController`). Ahora
> es un `IconButton` que limpia el controlador y la búsqueda.
>
> 🎯 También se agrandó el área de toque de la **"x" del selector de plan**
> (era un icono de 22 px sin padding, muy difícil de acertar) y se agregó un
> botón **Cancelar** abajo del selector, para salir sin elegir plan.

---

## 2. Eliminar operador (borrado total)

### 2.1. Cómo se usa

1. **Lista operadores → Eliminar** (botón rojo de la tarjeta).
2. El diálogo explica qué se pierde y **obliga a escribir `ELIMINAR`** (en
   mayúsculas) para habilitar el botón rojo *"Eliminar todo"*. Mientras el texto
   no coincida, el botón está deshabilitado.
3. La app pide un **token fresco** de Firebase (`getIdToken(true)`) y llama a
   `POST /admin/eliminar-operador` con `{ uid, confirmar: true }`.
4. Al terminar muestra `"<nombre> eliminado · N documentos borrados"` y la
   tarjeta **desaparece sola**: al borrarse `user/{uid}` sale de la consulta
   `user.rol == 'operador'`.

### 2.2. Qué borra exactamente

Todos los datos del operador en Firestore, su portal del VPS y su cuenta de
Authentication (`admin.auth().deleteUser(uid)`):

| Grupo | Colecciones | Cómo se borran |
|---|---|---|
| El **id del documento es el uid** | `config_mikrotik`, `configuracion_local`, `vpn_config`, `config_empresa`, `velocidades`, `hotspot_design`, `hotspot_snapshots`, `usuarios`, `dispositivos` | `db.recursiveDelete(col/{uid})` → incluye **subcolecciones** (ej. `usuarios/{uid}/fichas_generadas`, `usuarios/{uid}/configuracion_vps`) |
| Tienen **`propietarioUid`** | `clientes`, `planes`, `equipos`, `starlinks`, `starlink_clientes_pago`, `finanzas`, `reportepago`, `pppoe_clientes`, `sectoriales`, `fichas_vauches`, `planes_precio`, `consumo_mensual`, `consumo_diario`, `consumo_snapshots`, `wg_peers` | `where('propietarioUid','==',uid)` en lotes de 400 |
| Tienen **`uid`** | `whatsapp_instances` (Evolution API) | `where('uid','==',uid)` |
| Portal del VPS | `portal_vps/{vpsApiKey}` | Se lee `config_mikrotik/{uid}.vpsApiKey` **antes** de borrar la config y se borra ese documento |
| Perfil | `user/{uid}` | `recursiveDelete` → incluye subcolecciones (ej. `user/{uid}/bienvenida`) |
| Authentication | cuenta del operador | `admin.auth().deleteUser(uid)` |

Notas:
- Las colecciones que no existen para ese operador simplemente **no devuelven
  documentos**: no hay error ni costo extra.
- Si una colección falla, **no frena** el resto: se anota en `errores[]` y sigue.
- El borrado de `user/{uid}` y de la cuenta de Authentication es lo que hace que
  el operador **ya no pueda entrar** con ese correo.

### 2.3. Qué NO borra (a propósito)

| Colección | Por qué se conserva |
|---|---|
| `config_ultramsg/*` | Instancias UltraMsg **globales**: los documentos no tienen `uid` ni `propietarioUid`, así que no se puede saber cuáles son de este operador. Se borran a mano desde **Config. UltraMsg** si hace falta |
| `mp_ordenes`, `epayco_ordenes`, `paypal_ordenes`, `rapid_ordenes` | Órdenes de pago: **historial / auditoría contable**, se conserva |
| `config_pagos`, `config_precios`, `config_publica` | Configuración global de pasarelas y precios (no es del operador) |
| Todo lo que vive en **su MikroTik** (fichas, pines, `ip-binding`, queues) | Está en el router del operador, no en la nube: la nube no lo alcanza sin su túnel |
| Los datos del **dueño** (`user/{tu-uid}`, `config_mikrotik/{tu-uid}`, ...) | El endpoint prohíbe borrarse a sí mismo |

### 2.4. Seguridad (la valida el servidor, no la app)

| Validación | Respuesta si falla |
|---|---|
| Token de Firebase válido (`Authorization: Bearer <idToken>`) | `401 No autorizado` |
| Quien llama es el **dueño**: `user/{tu-uid}.admin === true` | `403 Sólo el administrador puede eliminar operadores` |
| No puede borrarse a sí mismo | `400 No podés eliminar tu propia cuenta` |
| Hay que mandar `uid` | `400 Falta: uid` |
| Hay que mandar `confirmar: true` (anti-dedazo) | `400 Falta confirmar: true` |

La app, además, exige escribir `ELIMINAR` en el diálogo. La validación real es
la del servidor: aunque alguien llame al endpoint a mano, sin ser el dueño
`admin` no pasa.

### 2.5. Contrato del endpoint

**Petición**

```http
POST /admin/eliminar-operador HTTP/1.1
Host: 5.161.88.42:3000
Content-Type: application/json
Authorization: Bearer <idToken del dueño de la app>

{ "uid": "UIDdelOperador", "confirmar": true }
```

**Respuesta OK (200)**

```json
{
  "ok": true,
  "uid": "UIDdelOperador",
  "auth": true,
  "resumen": { "clientes": 42, "reportepago": 17, "config_mikrotik": 1, "user": 1, "portal_vps": 1 },
  "errores": []
}
```

`resumen` trae **cuántos documentos se borraron por colección** (la app suma
esos números y muestra *"N documentos borrados"*). `errores` es la lista de
fallos por colección (texto `"coleccion: mensaje"`); si viene con contenido, la
app lo manda al log con `debugPrint`, pero **el borrado se considera exitoso**.

**Errores**

| HTTP | Cuerpo | Cuándo |
|---|---|---|
| `400` | `{"error":"Falta: uid"}` | No vino el uid |
| `400` | `{"error":"Falta confirmar: true"}` | Falta el flag de confirmación |
| `400` | `{"error":"No podés eliminar tu propia cuenta"}` | El uid es el del solicitante |
| `401` | `{"error":"No autorizado"}` | Sin `Authorization: Bearer` o sin `req.user` |
| `403` | `{"error":"Sólo el administrador puede eliminar operadores"}` | El solicitante no es `user/{uid}.admin === true` |
| `404` | (HTML del Express) | **El VPS tiene un `index.js` viejo**: subirlo y `pm2 restart starkgo-api` |
| `500` | `{"error":"Se borraron los datos, pero la cuenta de Authentication no se pudo eliminar (...)", ...}` | Firestore se limpió pero Authentication falló → **volver a intentar** |

### 2.6. Idempotencia y errores parciales

- Se puede **volver a llamar sin daño** (otra vez el botón sobre el mismo uid, o
  un reintento después de un timeout).
- Si el perfil `user/{uid}` ya no existe → se limpia igual lo que quede y se
  borra la cuenta de Authentication si todavía está.
- Si Authentication responde `auth/user-not-found` → **no es error** (ya estaba
  fuera).
- La app espera hasta **180 s** (son muchos lotes). Si se pasa el tiempo avisa
  *"El servidor tardó demasiado... volver a intentar no hace daño"*.

---

## 3. Desplegar en el VPS (una sola vez)

El endpoint vive en `functions/index.js`; hasta subirlo, el botón **Eliminar**
devuelve **404** (la app lo detecta y muestra *"El servidor no tiene el
endpoint..."*). La **renovación, en cambio, funciona sin desplegar nada**: es una
escritura directa a Firestore.

```powershell
# 1) Desde tu PC: subir el archivo
cd C:\Users\FABI\Downloads\stark_go
scp functions/index.js root@5.161.88.42:/root/starkgo/functions/index.js

# 2) En el VPS: dependencias (por si cambió algo) y reiniciar
ssh root@5.161.88.42 "cd /root/starkgo/functions && npm install && pm2 restart starkgo-api"
```

**Verificación (marcador de despliegue):** el VPS publica en `/` la lista de
endpoints que tiene cargados. Si aparece `endpoints_admin`, el `index.js` nuevo
está activo:

```bash
curl -s http://5.161.88.42:3000/ | grep -o 'endpoints_admin'           # debe aparecer
curl -s http://5.161.88.42:3000/ | grep -o '/admin/eliminar-operador'  # debe aparecer
```

> 🕓 **Estado al documentar esto:** el VPS responde
> `{"status":"StarkGo API v3.0","endpoints_wireguard":[...],"endpoints_cola":[...]}`
> **sin** `endpoints_admin`, es decir que **todavía corre el `index.js` viejo**:
> faltan los dos pasos de arriba. (El marcador `endpoints_pagos` tampoco aparece
> en esa respuesta.)

---

## 4. Pruebas manuales (checklist)

- [ ] **Renovar un operador VENCIDO** con *1 Mes* → el nuevo vencimiento es
      *hoy + 1 mes* y la tarjeta pasa a *Pronto* / **Activo**.
- [ ] **Renovar un operador ACTIVO** con *3 Meses* → el nuevo vencimiento es
      *vencimiento anterior + 3 meses* (no desde hoy); el diálogo lo muestra en
      "Desde" y "Nuevo vencimiento".
- [ ] **Renovar un "Solo Vouchers"** → la tarjeta queda *"Plan N Meses · Solo
      Vouchers"* y en Firestore `plan.tipo == 'vouchers'`.
- [ ] **Cambiar de plan** al renovar (de Vouchers a App completa y al revés) →
      el tipo del perfil se actualiza.
- [ ] El diálogo **Eliminar** tiene el botón rojo deshabilitado hasta escribir
      `ELIMINAR`.
- [ ] **Eliminar un operador de prueba** → desaparece de la lista, no puede
      volver a iniciar sesión con ese correo y ya no está en **Firebase
      Authentication**. Revisar en Firestore que no queden documentos con su
      `propietarioUid` / `uid`.
- [ ] **Eliminar tu propia cuenta**: el VPS responde 400.
- [ ] **Reintentar** el mismo borrado → responde `200 ok` (idempotente).
- [ ] Con el **`index.js` viejo** en el VPS → el botón avisa del 404 y la
      pantalla sigue funcionando.
- [ ] `flutter analyze lib/pages/lista_operadores/lista_operadores_widget.dart`
      → **0 errores** (sólo quedan los `info` de `withOpacity` que ya tiene todo
      el proyecto).

---

## 5. Problemas frecuentes

| Síntoma | Causa | Solución |
|---|---|---|
| Al eliminar: *"El servidor no tiene el endpoint: subí functions/index.js al VPS y reiniciá"* | `404`: el VPS corre el `index.js` viejo | §3 (subir + `pm2 restart starkgo-api`) y confirmar con el marcador `endpoints_admin` |
| `403 Sólo el administrador puede eliminar operadores` | Tu documento `user/{tu-uid}` no tiene `admin: true` | Marcarlo en Firestore desde la consola |
| `401 No autorizado` | Sesión vencida o falta el `Bearer` | Cerrar y volver a iniciar sesión en la app |
| `400 No podés eliminar tu propia cuenta` | Se intentó borrar el uid del dueño | Es una protección: usá otro uid |
| *"Se borraron los datos, pero la cuenta de Authentication no se pudo eliminar"* | Falló la API de Auth (credenciales/red) | Volver a intentar: es idempotente |
| El operador desaparece de la lista pero **sigue pudiendo entrar** | Se borró Firestore y falló Authentication (o se cortó el proceso) | Volver a intentar el borrado |
| *"El servidor tardó demasiado..."* pero el borrado se hizo | Se pasaron los 180 s de espera | Refrescar la lista: si ya no está, listo; si está, volver a intentar |
| Quedan datos de un operador | `config_ultramsg` (global) y órdenes de pago no se borran | Borrar las instancias a mano y conservar las órdenes como auditoría |
| La renovación no se ve en el Home del operador | El Home lee el perfil en caché | Cerrar sesión y volver a entrar en ese teléfono |

---

## 6. Archivos tocados

| Archivo | Qué se agregó |
|---|---|
| `functions/index.js` | `POST /admin/eliminar-operador` (auth del dueño, borrado por `propietarioUid` / `uid` / id de documento, `portal_vps`, `user/{uid}` recursivo y cuenta de Authentication) + marcador `endpoints_admin` en `/` |
| `stark_go/lib/pages/lista_operadores/lista_operadores_widget.dart` | Botones **Renovar membresía** y **Eliminar**, selector de plan (`_SelectorPlanSheet`), diálogo con confirmación `ELIMINAR` (`_DialogoEliminar`), helpers de plan/estado y llamada HTTP al VPS |
| `stark_go/lib/plan_model.dart` | (Sin cambios) Fuente única de `kPlanes`, `kPlanesVouchers` y `TipoPlan`, que ahora usa también la lista de operadores |

> 💡 `stark_go/lib/pages/plan_model.dart` es una copia vieja del catálogo
> (`Plan` + `kPlanes`, sin `TipoPlan`). **No** se usa para esto: la lista de
> operadores importa `../../plan_model.dart`, que es la versión vigente.
