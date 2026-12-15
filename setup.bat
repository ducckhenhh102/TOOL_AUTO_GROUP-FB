@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

echo ==================================================
echo   CAI DAT TOOL TU DONG FACEBOOK GROUP
echo ==================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\bootstrap-node.ps1"
if errorlevel 1 (
    echo.
    echo [LOI] Khong the tai hoac cai dat Node.js portable.
    pause
    exit /b 1
)

set "PATH=%~dp0runtime\node;%PATH%"
echo.
echo [+] Dang cai dat thu vien playwright-core...
call "%~dp0runtime\node\npm.cmd" install --no-audit --no-fund
if errorlevel 1 (
    echo.
    echo [LOI] Cai dat thu vien that bai. Hay kiem tra ket noi mang.
    pause
    exit /b 1
)

echo.
echo [OK] Cai dat hoan tat! Ban co the chay start.bat de mo tool.
exit /b 0
