@echo off
title WhatsApp & Food Truck Lunch Bot Relay
cd /d "%~dp0"
echo ============================================================
echo Cleaning up any old Lunch Bot background processes...
echo ============================================================
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'localWahaServer\.js|relay\.js|foodTruckService\.js|startAll\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul
echo ============================================================
echo Starting WhatsApp Gateway + Discord Relay + Food Truck Bot...
echo (Keep this window open or minimized while the bot is running)
echo ============================================================
call npm run start:all
pause
