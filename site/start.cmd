@echo off
cd /d "%~dp0.."
where python >nul 2>nul
if errorlevel 1 goto trypy
set "PY=python"
goto run
:trypy
where py >nul 2>nul
if errorlevel 1 (
  echo Python not found. See README.
  pause
  exit /b 1
)
set "PY=py -3"
:run
start "reflection-server" /min cmd /c "%PY% -m http.server 8080 -d site"
timeout /t 1 /nobreak >nul
start "" "http://localhost:8080/"
