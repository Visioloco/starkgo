@echo off
setlocal
rem ===================================================================
rem  COMPLETA el deploy del arreglo de "morosos" garantizando que el
rem  servidor ARRANQUE.
rem
rem  Por que hace falta: el index.js nuevo hace, al cargar,
rem    require('./cola')              <- ya subido
rem    require('./monitor_worker')    <- necesita monitor_mikrotik.js
rem    require('./mensajes')          <- arranca el puerto 3001
rem  Si alguno de esos .js falta o es viejo, pm2 reinicia en bucle y
rem  la API queda caida (el tipico "Cannot find module").
rem
rem  Este script sube los 7 modulos de una vez, verifica sintaxis,
rem  reinicia y COMPRUEBA la senal de arranque en el log.
rem  Se abre con DOBLE CLIC desde Windows (NO desde el SSH del VPS).
rem  Pide la contrasena de root del VPS una o dos veces.
rem ===================================================================

set "REPO=%~dp0"
set "VPS=root@5.161.88.42"
set "PUERTO=443"
set "DEST=/opt/starkgo"
set "FICHEROS=cola.js index.js mensajes.js monitor_worker.js monitor_mikrotik.js epayco_estado.js asistente.js"
set "MODULOS=asistente epayco_estado mensajes monitor_mikrotik monitor_worker cola index"

echo ==========================================================
echo  StarkGo - completar deploy (modulos que index.js exige)
echo  Archivos: %FICHEROS%
echo  Destino:  %VPS%:%DEST%
echo ==========================================================
echo.

for %%F in (%FICHEROS%) do (
  if not exist "%REPO%functions\%%F" goto sinarchivos
)

if not exist "%SystemRoot%\System32\tar.exe" goto sinscp

echo --- 1) Subiendo los 7 modulos en un solo viaje (1 contrasena) ---
tar -cf - -C "%REPO%functions" %FICHEROS% | ssh -p %PUERTO% %VPS% "mkdir -p /tmp/deploystarkgo && tar -xf - -C /tmp/deploystarkgo && mv -f /tmp/deploystarkgo/*.js %DEST%/ && rm -rf /tmp/deploystarkgo && ls -l %DEST%/*.js"
if errorlevel 1 goto error
goto verificar

:sinscp
echo --- 1) Subiendo con scp (pide la contrasena varias veces) ---
for %%F in (%FICHEROS%) do (
  scp -P %PUERTO% "%REPO%functions\%%F" %VPS%:%DEST%/%%F
  if errorlevel 1 goto error
)

:verificar
echo.
echo --- 2) Sintaxis de cada modulo EN EL VPS ---
ssh -p %PUERTO% %VPS% "cd %DEST% && for f in %MODULOS%; do node --check $f.js && echo OK $f.js || echo SINTAXIS_MAL $f.js; done"
if errorlevel 1 goto error
echo.
echo   Todos deben decir OK. Si alguno dice SINTAXIS_MAL, pare y avise.

echo.
echo --- 2b) Paquetes npm que el codigo necesita (deben decir OK) ---
ssh -p %PUERTO% %VPS% "cd %DEST% && for m in express firebase-admin mercadopago node-cron; do [ -d node_modules/$m ] && echo OK $m || echo FALTA $m; done && ls -1 serviceAccountKey.json cola.js"
echo.
echo   Si algo dice FALTA, corra en el VPS:  cd %DEST% && npm install --omit=dev
echo   (o avise antes de reiniciar: el proceso no arrancara).

echo.
echo --- 3) Estado actual y FECHA del error viejo de firebase ---
ssh -p %PUERTO% %VPS% "date && pm2 ls && echo --- fecha del log de errores: && stat -c '%%y  %%n' /root/.pm2/logs/starkgo-error.log && echo --- codigo que da la API ahora: && curl -s -m 5 -o /dev/null -w 'GET / -> %%{http_code} (000 = no responde)\n' http://127.0.0.1:3000/"
echo.
echo   Si la fecha del log de errores es ANTERIOR a hoy, el error de
echo   firebase-functions era de una version vieja del index.js y no
echo   tiene nada que ver con el archivo actual.

echo.
echo --- 4) Reiniciando pm2 y esperando 10 s ---
ssh -p %PUERTO% %VPS% "cd %DEST% && (pm2 restart starkgo || pm2 restart starkgo-api) && pm2 save && sleep 10 && pm2 ls && echo --- SENALES DE ARRANQUE EN EL LOG: && grep -nE 'lista|MENSAJES' /root/.pm2/logs/starkgo-out.log | tail -n 4 && echo --- API: && curl -s -m 5 -o /dev/null -w 'GET / -> %%{http_code}\n' http://127.0.0.1:3000/ && echo --- ultimas lineas de error: && tail -n 20 /root/.pm2/logs/starkgo-error.log"
if errorlevel 1 goto error

echo.
echo --- 5) Diagnostico automatico: si la API NO responde, muestra el error ---
ssh -p %PUERTO% %VPS% "CODE=$(curl -s -m 5 -o /dev/null -w '%%{http_code}' http://127.0.0.1:3000/); echo API=$CODE; [ x$CODE = x200 ] || { echo *** LA API NO RESPONDE ***; tail -n 40 /root/.pm2/logs/starkgo-error.log; }"

echo.
echo ==========================================================
echo  LISTO. Lo que tiene que ver arriba:
echo    - status online y uptime ^> 0 (no en bucle de reinicios)
echo    - la ultima linea de SENALES DE ARRANQUE debe ser de HOY:
echo         StarkGo API puerto 3000 ... lista
echo         [MENSAJES] Servidor de mensajes automaticos ... 3001
echo    - GET / -^> 200
echo    - API=200
echo.
echo  Despues: registre un pago de un cliente moroso y en el MikroTik
echo  corra  /ip firewall address-list print where list=morosos
echo  (su IP ya no debe estar, y debe volver el ip-binding bypassed).
echo ==========================================================
goto fin

:sinarchivos
echo *** ERROR: falta alguno de estos en "%REPO%functions":
echo     %FICHEROS%
echo.
goto fin

:error
echo.
echo *** ALGO FALLO. Copie TODO el texto de esta ventana y mandelo. ***

:fin
echo.
pause
