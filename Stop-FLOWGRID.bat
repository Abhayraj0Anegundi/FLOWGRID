@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Stop-FLOWGRID.ps1"
echo.
pause
exit /b %ERRORLEVEL%
