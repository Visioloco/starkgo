@echo off
setlocal
rem ═══════════════════════════════════════════════════════════════════
rem  Sube al VPS SOLO el arreglo de "morosos" (el pago desbloquea):
rem    cola.js   → borra de la lista `morosos` por `comment` cuando la
rem                IP falta o cambió, y por IP cuando está.
rem    index.js  → /desbloquear SIEMPRE encola el desbloqueo.
rem  Verifica la sintaxis, muestra las marcas del arreglo en el
rem  servidor, reinicia pm2 y comprueba que la API responda.
rem  Se abre con DOBLE CLIC desde Windows (NO desde el SSH del VPS).
rem  Pide la contraseña de root del VPS una o dos veces.
rem ═══════════════════════════════════════════════════════════════════

set "REPO=%~dp0"
set "VPS=root@5.161.88.42"
set "PUERTO=443"
set "DEST=/opt/starkgo"
set "FICHEROS=cola.js index.js"

echo ==========================================================
echo  StarkGo - subir el arreglo del pago (lista morosos)
echo  Archivos: %FICHEROS%
echo  Carpeta local: %REPO%functions
echo  Destino: %VPS%:%DEST%
echo ----------------------------------------------------------
echo  Si el paso 3 muestra otra "script path", edite arriba
echo  set "DEST=..." y vuelva a correrlo (variante vieja:
echo  /root/starkgo/functions).
echo ==========================================================
echo.

for %%F in (%FICHEROS%) do (
  if not exist "%REPO%functions\%%F" goto sinarchivos
)

if not exist "%SystemRoot%\System32\tar.exe" goto sinscp

echo --- 1) Subiendo los 2 archivos en un solo viaje (1 contrasena) ---
tar -cf - -C "%REPO%functions" %FICHEROS% | ssh -p %PUERTO% %VPS% "mkdir -p /tmp/fixmorosos && tar -xf - -C /tmp/fixmorosos && mv -f /tmp/fixmorosos/*.js %DEST%/ && rmdir /tmp/fixmorosos && ls -l %DEST%/cola.js %DEST%/index.js"
if errorlevel 1 goto error
goto verificar

:sinscp
echo --- 1) Subiendo con scp (2 pedidos de contrasena) ---
for %%F in (%FICHEROS%) do (
  scp -P %PUERTO% "%REPO%functions\%%F" %VPS%:%DEST%/%%F
  if errorlevel 1 goto error
)

:verificar
echo.
echo --- 2) Sintaxis y MARCAS del arreglo en el servidor ---
ssh -p %PUERTO% %VPS% "cd %DEST% && node --check cola.js && node --check index.js && echo --- cola.js (respaldo por comment): && grep -n 'porNombre' cola.js | head -n 3 && echo --- index.js (aviso sin IP): && grep -n 'bypass del hotspot NO restaurado' index.js | head -n 3"
if errorlevel 1 goto error
echo.
echo   Si arriba NO aparecen esas lineas, el arreglo NO quedo en el VPS.

echo.
echo --- 3) Reiniciando pm2 y verificando la API (otra contrasena) ---
ssh -p %PUERTO% %VPS% "cd %DEST% && echo --- RUTA QUE USA PM2: && ((pm2 describe starkgo || pm2 describe starkgo-api) | grep -iE 'script path|exec cwd') && (pm2 restart starkgo || pm2 restart starkgo-api) && sleep 6 && pm2 ls && echo --- API: && curl -s -o /dev/null -w 'GET / -> %%{http_code}\n' http://127.0.0.1:3000/ && echo --- ULTIMOS ERRORES (si el proceso es starkgo): && (pm2 logs starkgo --err --lines 15 --nostream | tail -n 15 || pm2 logs starkgo-api --err --lines 15 --nostream | tail -n 15)"
if errorlevel 1 goto error

echo.
echo ==========================================================
echo  LISTO. Arriba tiene que decir: status online, "GET / -^> 200"
echo  y las MARCAS del arreglo (porNombre / bypass del hotspot NO
echo  restaurado). Despues: registre un pago de un cliente moroso
echo  y en el MikroTik corra  /ip firewall address-list print
echo  where list=morosos   ^(su IP ya no debe estar^).
echo ==========================================================
goto fin

:sinarchivos
echo *** ERROR: falta cola.js o index.js en "%REPO%functions"
echo.
goto fin

:error
echo.
echo *** ALGO FALLO. Copie TODO el texto de esta ventana y mandelo. ***

:fin
echo.
pause
