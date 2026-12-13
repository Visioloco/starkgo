# Play Console — versión 2.6.2 (versionCode 37)

## Datos del build

| Dato | Valor |
|---|---|
| `versionName` | **2.6.2** |
| `versionCode` | **37** (anterior en Play: 36 / 2.6.1) |
| Archivo | `stark_go/build/app/outputs/bundle/release/StarkGo-2.6.2-37.aab` |
| Copia original | `stark_go/build/app/outputs/bundle/release/app-release.aab` (idéntica) |
| Tamaño | _pendiente_ |
| Compilado | _pendiente_ |
| package | `com.starkgo.net.cardenCode` |
| minSdk / targetSdk | 24 / **36** |
| Firma | keystore `starkgo` (alias `starkgo`), `C:\Users\FABI\starkgo\keystore.jks` |
| SHA-256 del certificado | `BA:82:6A:2F:38:F6:A1:EB:50:37:52:F3:E1:ED:3D:E7:E9:47:95:D6:20:DE:CA:70:EE:A3:85:28:8C:8C:6D:1D` |

Comando usado (desde `stark_go/`):

```powershell
flutter build appbundle --release
```

## Novedades para pegar en Play Console (es-419, máx. 500 caracteres)

```
El panel del router ahora se abre solo: el script de configuración del MikroTik
incluye el bloque completo que habilita WebFig (puertos 80 y 443) y la API
(8728 y 8729) sólo desde el túnel y tu red local, en comandos cortos que no se
cortan al pegarlos en RouterOS. La Guía de VPN suma el paso "Abrir el panel del
router" con ese bloque listo para copiar y la explicación de por qué el panel no
abría aunque el túnel figurara conectado. Correcciones de textos y diagnóstico.
```

## Checklist de subida

1. Play Console → **Producción** (o Prueba interna) → **Crear nueva versión**.
2. Subir `StarkGo-2.6.2-37.aab`.
3. Pegar las novedades de arriba.
4. Confirmar que el `versionCode` que muestra Play es **37** y que no pide revisar
   la clave de carga (la firma es la misma que la 36).
5. Revisar → Iniciar implementación.

## Qué cambió en esta versión (para el changelog interno)

- **Script del túnel** (`lib/services/mikrotik_tunel_script.dart`): nuevo paso
  **5) Panel del router** con `www` 80, `www-ssl` 443, `api` 8728 y `api-ssl`
  8729 (`disabled=no` + `address=10.50.50.0/24` y, si está declarada, la subred
  local). Netmap pasó a paso 6 y las comprobaciones a 7. Nueva API pública
  `MikrotikTunelScript.comandosServicios({redLocal})` (8 comandos ≤ 70 chars,
  idempotentes) usada también por la guía dentro de la app.
- **Guía de VPN en la app** (`lib/pages/vpn/guia_vpn_page.dart`): el aviso de
  WebFig pasó a ser el **paso 10 "Abrir el panel del router"**, con el bloque
  ya rellenado con la subred local del cliente.
- **Docs**: `MIKROTIK_COMANDOS_TUNEL.md` §2/§7, `CONFIGURAR_VPN.md` y
  `RECUPERAR_TUNEL_CAIDO.md` con el bloque completo y el aviso de por qué **no**
  se puede pegar en un solo renglón (`bad command name service` por el corte a
  ~74 caracteres del terminal de RouterOS y porque no existen comodines).
- **Tests**: `test/mikrotik_tunel_script_test.dart` (25 casos) cubre el bloque y
  la validación del CIDR.

## Notas

- El AAB está firmado con la **clave de carga real** (no debug). Play lo acepta
  sin pedir "App Signing" nueva.
- Si Play rechaza por tamaño de página de 16 KB: el proyecto ya trae
  `wireguard tunnel 1.0.20250531` para release y `jniLibs.useLegacyPackaging = false`.
- El `versionCode` solo puede subir: si hay que rehacer el build, cambiá
  `version: 2.6.2+37` en `pubspec.yaml` a `2.6.2+38` (y así sucesivamente) y
  volvé a compilar.
