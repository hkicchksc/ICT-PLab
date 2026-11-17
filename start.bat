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
echo SyncLab development server
echo   Controller:  http://localhost:5173
echo   API / media: http://localhost:8787
echo.
echo The server prints LAN addresses on startup. Press Ctrl+C to stop.
echo.

start "SyncLab browser" cmd /c "timeout /t 4 /nobreak >nul & start http://localhost:5173"

call npm run dev
echo.
echo SyncLab stopped.
pause
