@echo off
pwsh -NoLogo -NoProfile -File "%~dp0close-everything.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)
