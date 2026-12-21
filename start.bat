@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not defined PORT set PORT=3000
echo [api-check] installing dependencies...
call pnpm install --frozen-lockfile
if errorlevel 1 goto :fail
echo [api-check] building...
call pnpm build
if errorlevel 1 goto :fail
echo [api-check] starting server on http://localhost:%PORT%
node server/dist/index.js
if errorlevel 1 goto :fail
exit /b 0
:fail
echo [api-check] failed, see errors above.
pause
exit /b 1
