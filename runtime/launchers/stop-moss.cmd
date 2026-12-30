@echo off
setlocal
pwsh.exe -NoLogo -NoProfile -File "%~dp0stop-comfyui.ps1"
exit /b %errorlevel%
