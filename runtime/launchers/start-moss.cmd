@echo off
setlocal
pwsh.exe -NoLogo -NoProfile -File "%~dp0start-moss-safe.ps1" -NoOpen
exit /b %errorlevel%
