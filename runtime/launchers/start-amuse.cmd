@echo off
setlocal
echo Amuse: 1 balanced   2 fast   3 long   4 offload
choice /c 1234 /t 10 /d 1 /m "Select route"
set "route=balanced"
if errorlevel 2 set "route=fast"
if errorlevel 3 set "route=long"
if errorlevel 4 set "route=offload"
if errorlevel 5 exit /b 1
if not errorlevel 1 exit /b 1
pwsh -NoLogo -NoProfile -File "%~dp0..\strata\manage.ps1" -Action start -Route %route%
if errorlevel 1 (
  pause
  exit /b 1
)
