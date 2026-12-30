@echo off
setlocal
pwsh.exe -NoLogo -NoProfile -File "%~dp0..\tavern-gemma4-rp\tavern-gemma4.ps1" -Action stop
exit /b %errorlevel%
