@echo off
setlocal
pwsh.exe -NoLogo -NoProfile -File "%~dp0local-service.ps1" -Mode stop
exit /b %errorlevel%
