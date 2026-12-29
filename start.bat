@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

if not exist "%~dp0runtime\node\node.exe" (
    call "%~dp0setup.bat"
    if errorlevel 1 exit /b 1
)

if not exist "%~dp0node_modules" (
    call "%~dp0setup.bat"
    if errorlevel 1 exit /b 1
)

powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 3456 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }" >nul 2>&1

set "PATH=%~dp0runtime\node;%PATH%"

echo ==================================================
echo   DANG KHOI DONG TOOL BY DUCCKHENNH
echo   May tinh : http://127.0.0.1:3456
echo   (Link xem tren dien thoai cung Wi-Fi hien ben duoi)
echo   (Giu cua so nay mo khi tool dang chay)
echo ==================================================
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:3456"
"%~dp0runtime\node\node.exe" "%~dp0src\index.js"
if errorlevel 1 (
    echo.
    echo [LOI] Tool da dung dot ngot. Xem thong bao loi phia tren.
    pause
)
