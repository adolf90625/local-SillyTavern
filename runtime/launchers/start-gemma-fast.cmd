@echo off
setlocal
pwsh.exe -NoLogo -NoProfile -File "%~dp0..\tavern-gemma4-rp\tavern-gemma4.ps1" -Action start -Profile rp-fast
exit /b %errorlevel%
