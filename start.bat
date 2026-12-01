@echo off
setlocal
title SyncLab
cd /d "%~dp0web-app"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found. Install the current LTS from https://nodejs.org/ and try again.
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

echo.
echo Building SyncLab...
call npm run build
if errorlevel 1 (
  echo Build failed.
  pause
  exit /b 1
)

echo.
echo SyncLab
echo   http://localhost:5178
echo.
echo The server prints LAN addresses on startup. Press Ctrl+C to stop.
echo.

set PORT=5178
start "SyncLab browser" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:5178"

call npm start
title SyncLab
echo.
echo SyncLab stopped.
pause
