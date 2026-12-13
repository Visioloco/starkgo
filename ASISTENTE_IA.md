# Zeus — el asistente IA de StarkGo (chat de ayuda dentro de la app)

Chat que responde dudas del operador **dentro de la app** ("Menú ☰ → Zeus · Asistente IA").
El asistente **se llama Zeus** y se presenta como *"Soy Zeus, el asistente de StarkGo"*
(la identidad está en `PROMPT_SISTEMA`, en `functions/asistente.js`).
Conoce todas las pantallas y flujos de StarkGo (clientes, cobros,
MikroTik, VPN/WireGuard, vouchers, facturación, planes, Starlinks) y además
responde con los **datos reales de la cuenta** (plan, IP fija del túnel, si ya
tiene API Key, etc.).

Se apoya en **DeepSeek** (API compatible con OpenAI). La clave de DeepSeek
**nunca viaja en el APK**: vive en el VPS y la usa `functions/index.js`.

> ⚠️ Si el VPS no está actualizado con `index.js` v3.0 el chat responde
> *404 / "El servidor todavía no tiene el asistente"*.

---

## 1. Cómo funciona

```
App  ──POST /asistente──▶  VPS (index.js)  ──▶  https://api.deepseek.com/chat/completions
 │        apikey (vpsApiKey)   │  + prompt de sistema (asistente.js)
 │        mensaje + historial  │  + clave y ajustes de config_ia/asistente
 │        contexto de la cuenta│    (Firestore; respaldo: DEEPSEEK_API_KEY)
 │        contexto de la cuenta│
 ◀──────  { ok, respuesta }  ───┘
```

| Pieza | Archivo | Qué hace |
|---|---|---|
| Pantalla del chat | `stark_go/lib/pages/asistente/asistente_page.dart` | Burbujas, sugerencias, "pensando…", botón Soporte por WhatsApp |
| Cliente HTTP | `stark_go/lib/services/asistente_service.dart` | Arma la petición, maneja errores y lee el contexto de Firestore |
| Endpoint + clave | `functions/index.js` → `POST /asistente`, `GET /asistente/estado` | Valida la `vpsApiKey`, limita el uso y llama a DeepSeek |
| "Cerebro" (lo que sabe) | `functions/asistente.js` → `PROMPT_SISTEMA` | Mapa completo de la app (29 pantallas), flujos paso a paso, datos fijos de la VPN, problemas frecuentes y modo guía |
| Tests | `functions/asistente.test.js` | `cd functions && npm test` |

**Por qué a través del VPS y no directo desde la app:**

1. la API key no se puede extraer del APK,
2. se puede enseñar/actualizar al asistente sin publicar una versión nueva,
3. se controla el gasto (tope por cuenta y por minuto),
4. la autenticación usa la **misma `vpsApiKey`** que ya existe en
   `config_mikrotik/{uid}`: no hay que configurar nada nuevo del lado del operador.

---

## 2. Activación en el VPS (una sola vez)

> 🚑 **Si la app dice "No se pudo conectar con el servidor", primero comprobá
> que el servidor esté vivo (desde tu PC, no desde el VPS):**
>
> ```bash
> curl -m 10 http://5.161.88.42:3000/
> ```
>
> - **Connection refused** → el proceso de Node está **caído** (no es la app ni
>   la clave). En el VPS: `pm2 logs starkgo --lines 50` y mirá el error.
>   Causa más común: subir `index.js` **sin** `asistente.js`.
>   (El nombre del proceso sale de `pm2 list`: en este VPS es `starkgo`.)
> - **`{"status":"StarkGo API v3.0",…}`** → el servidor está bien; el problema
>   es la clave (`/asistente/estado` → `{"activo":false}`) o la `vpsApiKey`.

1. Crear la clave en <https://platform.deepseek.com> → **API keys** → *Create*.
2. Subir los archivos nuevos al VPS (`index.js` **y** `asistente.js`, en la
   misma carpeta: en este VPS es `/opt/starkgo/`).
3. Guardar la clave en **Firebase** (§2.1), que es lo recomendado: se cambia
   desde la consola, sin entrar al VPS ni reiniciar PM2. Si preferís no usar
   Firebase, va la §2.2 (variable de entorno).

### 2.1 Guardar la clave en Firebase (recomendado)

La clave vive en Firestore, en el documento **`config_ia/asistente`**. El VPS
la relee cada 60 s (`ASISTENTE_TTL_SEG`), así que **cambiarla no requiere
reiniciar nada**.

| Campo | Tipo | Para qué |
|---|---|---|
| `deepseekApiKey` | texto | **La clave** (`sk-...`). Es lo único obligatorio |
| `activo` | booleano | `false` = apaga el chat **sin** borrar la clave |
| `modelo` | texto | `deepseek-flash` (def.) o `deepseek-v4-pro` |
| `limitePorMinuto` | número | Preguntas por cuenta y minuto (def. 20) |

Los campos que no pongas se toman del respaldo (variables de entorno) o de
los valores por defecto, así que el documento puede empezar sólo con la clave.

**Opción A — desde la consola de Firebase (a mano):**

1. <https://console.firebase.google.com> → tu proyecto → **Firestore Database**.
2. **Iniciar colección** → ID de la colección: `config_ia` → *Siguiente*.
3. ID del documento: `asistente` → *Guardar*.
4. **Agregar campo** → nombre `deepseekApiKey`, tipo **string**, valor `sk-...`
   → *Guardar*.

**Opción B — desde el VPS, en un solo comando** (usa el `serviceAccountKey.json`
que ya está en esa carpeta):

```bash
cd /opt/starkgo      # la carpeta donde está index.js
node -e "const a=require('firebase-admin');a.initializeApp({credential:a.credential.cert(require('./serviceAccountKey.json'))});a.firestore().collection('config_ia').doc('asistente').set({deepseekApiKey:process.argv[1],modelo:'deepseek-flash',limitePorMinuto:20,actualizado:a.firestore.FieldValue.serverTimestamp()},{merge:true}).then(()=>{console.log('guardado en config_ia/asistente');process.exit(0)}).catch(e=>{console.error('ERROR:',e.message);process.exit(1)})" 'sk-TU_CLAVE'
```

> `merge: true` **no** borra lo que ya esté (por ejemplo `activo:false`).
> Volvé a correr este comando cuando rotes la clave o cambies de modelo.

Comprobar (sin reiniciar nada):

```bash
curl -s http://5.161.88.42:3000/asistente/estado
# ✅ {"instalado":true,"activo":true,"modelo":"deepseek-flash","fuente":"firestore","limitePorMinuto":20}
# si acabás de cambiar el documento esperá hasta 60 s (la config está en caché)
```

| `fuente` en la respuesta | Significa |
|---|---|
| `firestore` | la clave salió de `config_ia/asistente` |
| `entorno` | no hay clave en Firestore: se usa la variable de entorno del VPS |

> 🔒 **Reglas de Firestore:** `config_ia` guarda un secreto. Asegurate de que
> las reglas **no** permitan leerla desde la app (el VPS usa el Admin SDK, que
> ignora las reglas). Agregá:
>
> ```js
> match /config_ia/{doc=**} { allow read, write: if false; }
> ```

### 2.2 Respaldo: variable de entorno (sin Firebase)

Si el documento no existe o no tiene `deepseekApiKey`, el VPS usa lo que haya
en el entorno. Sirve para arrancar rápido o si Firestore falla:

```bash
cd /opt/starkgo
export DEEPSEEK_API_KEY=sk-xxxxxxxxxxxxxxxx
pm2 restart starkgo --update-env
# para que sobreviva a un reboot:
pm2 save
```

> 💡 Sin variables de entorno: `"DEEPSEEK_API_KEY": "sk-..."` en
> `credenciales.local.json` (está en `.gitignore`, igual que las claves de pago).

> ⚠️ **¿Con comillas o sin comillas?** Depende de dónde la pegues. El servidor
> limpia solo comillas, `Bearer` y espacios, pero **la clave nunca va dentro de
> `index.js`**: `credencial('DEEPSEEK_API_KEY')` recibe el **nombre** de la
> variable, no la clave. Si escribís `credencial('sk-...')` el servidor cree que
> no hay clave y `/asistente` responde **503** aunque la clave sea correcta (y
> además la filtra en git).
>
> | Dónde | Cómo se escribe |
> |---|---|
> | Firestore → `config_ia/asistente` → `deepseekApiKey` | `sk-abc123` — **tal cual**: es el valor del campo, no un JSON |
> | `export` en el VPS | `export DEEPSEEK_API_KEY=sk-abc123` — las comillas son opcionales (`="sk-abc123"` también vale: el shell las quita) |
> | `credenciales.local.json` | `"DEEPSEEK_API_KEY": "sk-abc123"` — **sí, con comillas: es JSON** |
> | `ecosystem.config.js` (PM2) | `env: { DEEPSEEK_API_KEY: 'sk-abc123' }` |
>
> Si ya habías pegado la clave dentro de `index.js`, **rotala** en
> <https://platform.deepseek.com> → *API keys* → borrar y crear otra: ese
> archivo sí se sube a git.

### 2.3 Verificar

```bash
curl -s http://5.161.88.42:3000/ | grep -o 'StarkGo API v3.0'
curl -s http://5.161.88.42:3000/ | grep -o '/asistente'
curl -s http://5.161.88.42:3000/asistente/estado
# ✅ {"instalado":true,"activo":true,"modelo":"deepseek-flash","fuente":"firestore","limitePorMinuto":20}
# ❌ {"instalado":true,"activo":false,…} → no hay clave:
#    revisá `config_ia/asistente → deepseekApiKey` (§2.1) o el respaldo (§2.2)
#    y mirá:  pm2 logs starkgo --lines 30 | grep -i asistente
```

### 2.4 Prueba de punta a punta

Con una API Key real de un operador (se copia de *Config. MikroTik VPS* en la app):

```bash
curl -s -X POST http://5.161.88.42:3000/asistente \
  -H "Content-Type: application/json" \
  -d '{"apikey":"sg_XXXXXXXX_XXXXXX","mensaje":"¿Cómo genero vouchers?"}'
# ✅ {"ok":true,"respuesta":"1) ...","modelo":"deepseek-flash"}
```

### Variables opcionales

| Variable | Default | Para qué |
|---|---|---|
| `DEEPSEEK_MODELO` | `deepseek-flash` | Modelo a usar (`deepseek-v4-pro` si querés más calidad y más costo) |
| `DEEPSEEK_URL` | `https://api.deepseek.com/chat/completions` | Cambiar de proveedor compatible (OpenAI, etc.) |
| `DEEPSEEK_TIMEOUT_MS` | `45000` | Corte de la espera al modelo |
| `ASISTENTE_MAX_POR_MIN` | `20` | Preguntas por cuenta por minuto (control de gasto) |
| `ASISTENTE_TTL_SEG` | `60` | Cada cuántos segundos se relee `config_ia/asistente` (es lo que tarda en aplicarse un cambio hecho en Firebase) |

> Los campos del documento `config_ia/asistente` (`modelo`, `limitePorMinuto`)
> tienen prioridad sobre `DEEPSEEK_MODELO` y `ASISTENTE_MAX_POR_MIN`; si el
> documento no los trae, mandan estas variables.

### Costos

- Cada pregunta manda el prompt de sistema (~3.600 tokens) + historial
  (máx. 12 mensajes) + la respuesta (`max_tokens: 700`, `temperature: 0.3`).
- Con `ASISTENTE_MAX_POR_MIN=20` una sola cuenta no puede disparar el gasto.
- Si querés bajar el costo: recortá `PROMPT_SISTEMA` o bajá `max_tokens`.

---

## 3. Enseñarle algo nuevo al asistente

Todo lo que "sabe" está en `functions/asistente.js` → `PROMPT_SISTEMA`.
Para ampliarlo:

1. Editá ese texto (nuevas pantallas, pasos, problemas frecuentes, textos de
   error que conviene reconocer…).
2. `node --check functions/asistente.js && npm test` (en `functions/`) → los
   tests avisan si se borró alguna sección clave.
3. Subí el archivo al VPS y `pm2 restart starkgo`.

**No hace falta publicar la app**: el mismo APK recibe el conocimiento nuevo.

Reglas que conviene mantener en el prompt:

- Solo habla de StarkGo; si no sabe, **lo dice** y deriva a Tutorial o WhatsApp
  (+57 313 775 6497).
- Nunca pide contraseñas, API Keys ni claves privadas de WireGuard.
- No inventa botones ni precios ni promete reembolsos.
- Respuestas cortas, con la **ruta exacta del menú**.

### 3.1 Qué cubre hoy (mapa completo de la app)

Zeus **no adivina**: todo lo que dice sale de `PROMPT_SISTEMA`. El prompt está
armado en cuatro bloques y cada pantalla de la app aparece en el bloque 2:

| Bloque | Contenido | Para qué |
|---|---|---|
| **CÓMO RESPONDES** | identidad ("Soy Zeus…"), idioma, formato, **modo guía de la mano** (ruta → pasos numerados → cómo comprobar → pregunta para seguir), qué no hacer (no pide claves, no promete reembolsos, no inventa pantallas) | que la respuesta se sienta como un técnico acompañando, no como un buscador |
| **MAPA DE LA APP** | las 29 entradas del menú ☰ **en orden** (Membresía va aparte: no está en el menú, se abre desde Inicio → Mejorar Plan), con lo que hace cada una: Inicio, Clientes, Planes, Clientes PPPoE, Equipos, Starlinks, Mis Starlinks · Cobros, Informes (Financiero/Clientes/Planes/Consumo), Mis Finanzas, Tutorial, Zeus · Asistente IA · Crear operador, Lista operadores (`Admin`) · Conexión Local, Perfiles, Fichas, Hotspot (diseño del portal WiFi), Blindaje, IPs del MikroTik, Portal de morosos · VPN · Antenas, Config. MikroTik VPS, Velocidades MikroTik · WhatsApp · Evolution, Facturación & Mensajes, Mensaje masivo · Mi Perfil, Membresía, Cerrar sesión | que sepa **dónde está cada cosa** y qué hay dentro de cada pantalla |
| **DATOS FIJOS DE LA VPN + FLUJOS PASO A PASO** | lo que se genera **una sola vez** (IP del túnel, claves, API Key) y los recorridos que más se preguntan: crear cliente, registrar pago, suspender/reactivar, cambiar megas, conectar el MikroTik local, generar vouchers, sacar la IP de una antena, publicar el portal de morosos, límite de 2 teléfonos, recuperar contraseña, precios/tasa (TRM) y pasarelas por país, cola del VPS | **guía de la mano** con botones y campos reales |
| **PROBLEMAS FRECUENTES** | "No autorizado", wg1 mal configurada, la cola que no aplica, no conecta local, fichas que no salen, antenas que no se ven (netmap), el moroso que no ve el portal, "Límite de teléfonos alcanzado", "No se pudo conectar con el servidor" | que reconozca el **texto exacto del error** y dé la causa |

Los tests de `functions/asistente.test.js` recorren una lista de funciones
reales (portal de morosos, leases/IPs, blindaje, operadores, PPPoE, vouchers,
consumo, pasarelas, TRM, cola, teléfonos, contraseña…) y **fallan si alguien
borra una del prompt**. También avisan si el prompt pasa de 20.000 caracteres
(viaja en cada pregunta, así que el tamaño es plata).

> 💡 Al agregar una pantalla nueva a la app: agregala al `MAPA DE LA APP` y
> sumá su nombre a la lista del test. Así el chat nunca queda "viejo".

**Tamaño actual:** ~14.400 caracteres (~3.600 tokens) en cada pregunta.

---

## 4. Qué datos de la cuenta se envían

`AsistenteService.contextoDeLaCuenta()` lee Firestore y manda **solo lo que el
operador ya ve en pantalla**:

| Origen | Datos |
|---|---|
| `user/{uid}` | `plan`, `membresiaVence`, `cuentaActiva` |
| `config_mikrotik/{uid}` | `ipFijaTunelMikrotik` (`mikrotikTunelIpAsignada`), `tieneApiKeyVps` (sí/no), `redLocal`, `ipDelRouter`, `usaNetmap` |
| `vpn_config/{uid}` | `vpnConfigurada`, `ipDelTelefonoEnElTunel`, `redAntenas` |

**Nunca se envía**: la `vpsApiKey`, claves privadas/públicas de WireGuard,
contraseñas, correo, teléfono ni el uid. El servidor, además, recorta y
sanea el contexto (`contextoDeCuenta()` en `asistente.js`).

---

## 5. Dónde aparece en la app

- **Menú ☰ → Zeus · Asistente IA** (badge *Nuevo*), debajo de *Tutorial*.
- La pantalla se titula **ZEUS** y saluda *"¡Hola! 👋 Soy Zeus, tu asistente
  de StarkGo"*. (Cambiar esas dos frases pide recompilar la app; la identidad
  real la da el VPS.)
- Al abrir muestra 6 preguntas sugeridas (vouchers, IP fija, VPN caída,
  velocidades, pago no acreditado, API Key).
- Al pie: aviso *"Respuestas generadas por IA…"* y botón **Soporte** que abre
  WhatsApp con el saludo ya escrito (`SoporteService`).

---

## 6. Errores típicos

| Lo que ve el operador | Causa | Solución |
|---|---|---|
| "El servidor todavía no tiene el asistente" (404) | El VPS tiene un `index.js` viejo | Subir `index.js` v3.0 y reiniciar |
| `/asistente/estado` → `{"instalado":false}` | El VPS no tiene `functions/asistente.js` (o es una versión vieja, sin `normalizarClaveDeApi`) en la carpeta del `index.js` | Subir `asistente.js` a esa carpeta y `pm2 restart starkgo`. La API sigue funcionando; solo el asistente da 503 |
| "El asistente todavía no está activado: falta la clave de DeepSeek" (503) | No hay `deepseekApiKey` en `config_ia/asistente` ni `DEEPSEEK_API_KEY` en el VPS | Guardar la clave en Firebase (§2.1) y esperar ≤60 s; o `export` + `pm2 restart starkgo --update-env` (§2.2) |
| "El asistente está desactivado por el operador" (503) | `config_ia/asistente` → `activo = false` | Ponerlo en `true` (o borrar el campo) y esperar ≤60 s. La clave sigue guardada |
| "Tu API Key no es válida o cambió" (401) | `vpsApiKey` vieja en el cache del VPS | Guardar de nuevo en *Config. MikroTik VPS* (el VPS refresca solo) |
| "Demasiadas preguntas seguidas" (429) | Más de N preguntas en 1 minuto | Esperar; o subir `limitePorMinuto` en Firebase (o `ASISTENTE_MAX_POR_MIN`) |
| "El asistente no respondió (HTTP 402)" (502) | Saldo agotado en DeepSeek | Recargar en platform.deepseek.com |
| "El asistente tardó demasiado" (504) | Modelo lento / red | Reintentar; subir `DEEPSEEK_TIMEOUT_MS` |
| "Sin conexión con el servidor" | Sin internet **o el proceso de Node está caído** (típico si se subió `index.js` sin `asistente.js`) | Desde tu PC: `curl -m 10 http://5.161.88.42:3000/`. Si dice *Connection refused* → el servidor está apagado: en el VPS `pm2 logs starkgo --lines 50` |

Los logs del VPS muestran `[Asistente] ok · cuenta=sg_xxxxxxxx` o el error
exacto de DeepSeek: `pm2 logs starkgo --lines 50`.

### 6.1 "No se pudo conectar con el servidor de StarkGo" (el chat no responde)

Ese texto **no lo manda el servidor**: es el `catch` de la app
(`asistente_service.dart` → `_enviarAlServidor`). Significa que la petición
**no completó** a nivel de red: servidor caído, puerto 3000 cerrado, firewall,
IP equivocada o el proceso reiniciándose justo en ese momento.

> En la versión nueva de `index.js` cada intento deja **dos líneas** en el log:
> ```
> [Asistente] → POST /asistente · ip=190.x.x.x
> [Asistente] ← 200 · 3210 ms
> ```
> Si al usar el chat **no aparece la línea `→`, la petición nunca llegó al VPS**
> (es red/firewall, no el código). Si aparece `→` pero no `←`, el servidor se
> colgó en medio de la petición.

Orden de pruebas (de dentro hacia fuera):

```bash
# 1) ¿El proceso escucha en el puerto 3000?
ss -lntp | grep 3000

# 2) ¿Responde el propio VPS? (si esto falla, el problema es del servidor)
curl -s -m 5 http://127.0.0.1:3000/ | head -c 300; echo
curl -s -m 5 http://127.0.0.1:3000/asistente/estado; echo

# 3) ¿Responde por la IP pública? (pasa por el firewall del VPS y de DigitalOcean)
curl -s -m 5 http://5.161.88.42:3000/asistente/estado; echo

# 4) ¿Hay firewall cerrando el 3000?
ufw status verbose | head -20
iptables -S INPUT | head -20

# 5) ¿Por qué se reinició el proceso (pm2 muestra ↺ N)?
pm2 describe starkgo | grep -Ei 'uptime|restarts|script path|exec cwd|node'
pm2 logs starkgo --err --lines 40 --nostream
```

Qué significa cada resultado:

| Resultado | Diagnóstico | Qué hacer |
|---|---|---|
| (1) no muestra nada | Nada escucha en 3000 → el `index.js` no arrancó | `pm2 logs starkgo --lines 60` (suele ser `Cannot find module './asistente'` o `'./epayco_estado'`: falta subir ese archivo) |
| (2) falla | El servidor está caído o en bucle de reinicio | Ver el error en `pm2 logs starkgo --err` |
| (2) anda y (3) falla | **Firewall** (ufw / DigitalOcean Cloud Firewall) | Abrir TCP 3000: `ufw allow 3000/tcp` **y** en DigitalOcean → Networking → Firewalls |
| (2) y (3) andan | El servidor está perfecto | Probar desde el **navegador del teléfono**: `http://5.161.88.42:3000/asistente/estado`. Si el teléfono no lo abre → la operadora/red WiFi bloquea el puerto 3000. Si lo abre → el problema es la versión instalada de la app (reinstalar/actualizar) |
| (3) anda pero el chat no | El VPS recibe, pero la respuesta no llega | Mirar si aparece `[Asistente] ← 5xx` y el error de DeepSeek |


---

## 7. Tests

```bash
cd functions
npm test          # cola.test.js + asistente.test.js + mensajes.test.js …

cd ../stark_go
flutter analyze   # sin errores
flutter test      # 129+
```


