@echo off
setlocal
echo Qwen4: 1 daily   2 narrative   3 writer   4 compact
choice /c 1234 /t 10 /d 1 /m "Select route"
set "route=daily"
if errorlevel 2 set "route=narrative"
if errorlevel 3 set "route=writer"
if errorlevel 4 set "route=compact"
if errorlevel 5 exit /b 1
if not errorlevel 1 exit /b 1
pwsh -NoLogo -NoProfile -File "%~dp0..\strata\manage.ps1" -Action start -Route %route%
if errorlevel 1 (
  pause
  exit /b 1
)
