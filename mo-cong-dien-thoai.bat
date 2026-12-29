@echo off
setlocal
chcp 65001 >nul

net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Dang xin quyen Admin de mo cong 3456 cho dien thoai trong mang Wi-Fi/LAN...
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b 0
)

echo ==================================================
echo   MO CONG 3456 DE XEM TOOL TREN DIEN THOAI (LAN)
echo ==================================================
echo.

powershell -NoProfile -Command "Remove-NetFirewallRule -DisplayName 'FB Group Auto LAN 3456' -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'FB Group Auto LAN 3456' -Direction Inbound -Protocol TCP -LocalPort 3456 -Profile Private,Domain -Action Allow | Out-Null"

if %errorlevel% equ 0 (
    echo [OK] Da mo cong 3456 thanh cong!
    echo.
    echo Tren dien thoai cung mang Wi-Fi, hay mo trinh duyet va truy cap:
    powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Hyper-V|Docker|VMware|VirtualBox' } | ForEach-Object { Write-Host ('   http://' + $_.IPAddress + ':3456') -ForegroundColor Cyan }"
) else (
    echo [LOI] Khong the tao quy tac Firewall.
)

echo.
pause
