@echo off
title LINE Lunch Bot Relay
cd /d "%~dp0"
echo ============================================================
echo Starting Discord -^> LINE Multi-Channel Lunch Relay...
echo (Keep this window open or minimized while the bot is running)
echo ============================================================
call npm run line:start
pause
