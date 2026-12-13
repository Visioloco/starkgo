# Play Console — versión 2.5.0 (versionCode 34)

## Datos del build

| Dato | Valor |
|---|---|
| `versionName` | **2.5.0** |
| `versionCode` | **34** (anterior en Play: 33 / 2.4.1) |
| Archivo | `stark_go/build/app/outputs/bundle/release/StarkGo-2.5.0-34.aab` |
| Copia original | `stark_go/build/app/outputs/bundle/release/app-release.aab` (idéntica) |
| Tamaño | 64.837.533 bytes (~61,8 MB) |
| Compilado | 21/10/2026 16:34 |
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
Nuevo script de configuración del MikroTik (wg1) generado desde la app y listo
para pegar en RouterOS 7: crea la interfaz, la IP del túnel, el peer al VPS y
las reglas de firewall de forma idempotente (no duplica nada al repetirlo).
Guía de VPN actualizada: sin rutas hacia tu red local y explicación del netmap.
Correcciones de estabilidad y textos.
```

## Checklist de subida

1. Play Console → **Producción** (o Prueba interna) → **Crear nueva versión**.
2. Subir `StarkGo-2.5.0-34.aab`.
3. Pegar las novedades de arriba.
4. Confirmar que el `versionCode` que muestra Play es **34** y que no pide revisar
   la clave de carga (la firma es la misma que la 33).
5. Revisar → Iniciar implementación.

## Notas

- El AAB está firmado con la **clave de carga real** (no debug). Play lo acepta
  sin pedir "App Signing" nueva.
- Si Play rechaza por tamaño de página de 16 KB: el proyecto ya trae
  `wireguard tunnel 1.0.20250531` para release y `jniLibs.useLegacyPackaging = false`.
- El `versionCode` solo puede subir: si hay que rehacer el build, cambiá
  `version: 2.5.0+34` en `pubspec.yaml` a `2.5.0+35` (y así sucesivamente).
