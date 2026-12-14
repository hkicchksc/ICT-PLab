@echo off
setlocal EnableExtensions
title PLab
cd /d "%~dp0web-app"

set "mode=%~1"
if "%mode%"=="" set "mode=prod"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found. Install the current LTS from https://nodejs.org/ and try again.
  pause
  exit /b 1
)

where npm >nul 2>&1
if errorlevel 1 (
  echo npm was not found. Install the current LTS from https://nodejs.org/ and try again.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

if /i "%mode%"=="prod" goto :prod
if /i "%mode%"=="production" goto :prod
if /i "%mode%"=="dev" goto :dev
if /i "%mode%"=="development" goto :dev

echo Usage: %~nx0 [prod^|dev]
echo   prod ^(default^)  build and serve on PORT ^(default 8788^)
echo   dev             Vite on 5178 + API on 8788
pause
exit /b 1

:prod
echo Building PLab...
call npm run build
if errorlevel 1 (
  echo Build failed.
  pause
  exit /b 1
)

if not defined PORT set "PORT=8788"

echo.
echo PLab ^(production^)
echo   http://localhost:%PORT%
echo.
echo The server prints LAN addresses on startup. Press Ctrl+C to stop.
echo.

call npm start
echo.
echo PLab stopped.
pause
exit /b %errorlevel%

:dev
echo.
echo PLab ^(development^)
echo   Controller: http://localhost:5178
echo   API / media / WebSocket: port 8788
echo.
echo The server prints LAN addresses on startup. Press Ctrl+C to stop.
echo.

call npm run dev
echo.
echo PLab stopped.
pause
exit /b %errorlevel%
