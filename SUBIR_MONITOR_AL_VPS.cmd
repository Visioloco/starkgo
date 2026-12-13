@echo off
setlocal
rem ═══════════════════════════════════════════════════════════════════
rem  Sube al VPS los 3 archivos del monitor 24/7:
rem    index.js (cron + endpoint), monitor_worker.js y monitor_mikrotik.js
rem  Verifica la sintaxis, reinicia pm2 y comprueba que la API responda.
rem  Se abre con DOBLE CLIC desde Windows (NO desde el SSH del VPS).
rem  Pide la contraseña de root del VPS una o dos veces.
rem ═══════════════════════════════════════════════════════════════════

set "REPO=%~dp0"
set "VPS=root@5.161.88.42"
set "DEST=/opt/starkgo"
set "FICHEROS=index.js monitor_worker.js monitor_mikrotik.js"

echo ==========================================================
echo  StarkGo - subir el monitor del MikroTik al VPS
echo  Archivos: %FICHEROS%
echo  Carpeta local: %REPO%functions
echo ==========================================================
echo.

for %%F in (%FICHEROS%) do (
  if not exist "%REPO%functions\%%F" goto sinarchivos
)

if exist "%SystemRoot%\System32\tar.exe" goto contrar

echo --- Subiendo con scp (3 pedidos de contrasena) ---
for %%F in (%FICHEROS%) do (
  scp -P 443 "%REPO%functions\%%F" %VPS%:%DEST%/%%F
  if errorlevel 1 goto error
)
goto verificar

:contrar
echo --- Subiendo los 3 archivos en un solo viaje (1 contrasena) ---
tar -cf - -C "%REPO%functions" %FICHEROS% | ssh -p 443 %VPS% "mkdir -p /tmp/starkgo_subida && tar -xf - -C /tmp/starkgo_subida && mv -f /tmp/starkgo_subida/*.js %DEST%/ && rmdir /tmp/starkgo_subida && ls -l %DEST%/index.js %DEST%/monitor_worker.js %DEST%/monitor_mikrotik.js"
if errorlevel 1 goto error

:verificar
echo.
echo --- Reiniciando pm2 y verificando la API (otra contrasena) ---
ssh -p 443 %VPS% "cd %DEST% && node --check index.js && node --check monitor_worker.js && node --check monitor_mikrotik.js && echo --- RUTA QUE USA PM2: && pm2 describe starkgo | grep -iE 'script path|exec cwd|script args' && pm2 restart starkgo && sleep 6 && pm2 ls && echo --- API: && curl -s -o /dev/null -w 'GET / -> %%{http_code}\n' http://127.0.0.1:3000/ && curl -s http://127.0.0.1:3000/ | head -c 250 && echo && echo --- ULTIMOS ERRORES: && pm2 logs starkgo --err --lines 15 --nostream | tail -n 15"
if errorlevel 1 goto error

echo.
echo ==========================================================
echo  LISTO. Arriba tiene que decir: status online, restarts sin
echo  subir y "GET / -> 200". Despues, en un minuto, mirar el
echo  ciclo con:
echo    ssh -p 443 root@5.161.88.42 "pm2 logs starkgo --lines 40 --nostream ^| grep -a MONITOR"
echo  Tiene que tardar MENOS de 60 s (antes: 259 s).
echo ==========================================================
goto fin

:sinarchivos
echo *** ERROR: falta alguno de estos en "%REPO%functions" : %FICHEROS%
echo.
goto fin

:error
echo.
echo *** ALGO FALLO. Copia TODO el texto de esta ventana y mandalo. ***

:fin
echo.
pause
