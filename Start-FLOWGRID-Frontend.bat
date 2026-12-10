@echo off
setlocal EnableExtensions
cd /d "%~dp0"
set "REPORT=%USERPROFILE%\Desktop\FLOWGRID-frontend-diagnostics.txt"
set "SERVICE=frontend"

echo ============================================================
echo FLOWGRID - Frontend startup and diagnostics
echo Project: %CD%
echo Report:  %REPORT%
echo ============================================================

where docker >nul 2>&1
if errorlevel 1 (
  echo Docker CLI was not found.>>"%REPORT%"
  echo Docker CLI was not found. Please ensure Docker Desktop is installed and running.
  pause
  exit /b 1
)

docker info >nul 2>&1
if errorlevel 1 (
  echo Docker Engine is not responding.>>"%REPORT%"
  echo Docker Engine is not responding. Open Docker Desktop and wait for it to finish starting.
  pause
  exit /b 1
)

>"%REPORT%" echo FLOWGRID frontend diagnostics
>>"%REPORT%" echo Date: %DATE% %TIME%
>>"%REPORT%" echo Project: %CD%
>>"%REPORT%" echo.
>>"%REPORT%" echo ==== Docker Compose status before ====
docker compose ps -a >>"%REPORT%" 2>&1
>>"%REPORT%" echo.
>>"%REPORT%" echo ==== Starting only the frontend service ====
echo Starting only FLOWGRID frontend. Other containers and volumes will not be removed.
docker compose up -d --no-deps frontend >>"%REPORT%" 2>&1
set "START_RC=%ERRORLEVEL%"
>>"%REPORT%" echo Exit code: %START_RC%

 timeout /t 8 /nobreak >nul
>>"%REPORT%" echo.
>>"%REPORT%" echo ==== Docker Compose status after ====
docker compose ps -a >>"%REPORT%" 2>&1
>>"%REPORT%" echo.
>>"%REPORT%" echo ==== Frontend logs (last 120 lines) ====
docker compose logs --no-color --tail=120 frontend >>"%REPORT%" 2>&1
>>"%REPORT%" echo.
>>"%REPORT%" echo ==== Frontend container inspection ====
for /f "delims=" %%I in ('docker compose ps -a -q frontend 2^>nul') do (
  docker inspect --format "Name={{.Name}} Status={{.State.Status}} Running={{.State.Running}} ExitCode={{.State.ExitCode}} Error={{.State.Error}}" %%I >>"%REPORT%" 2>&1
)
>>"%REPORT%" echo.
>>"%REPORT%" echo ==== Port 8081 check ====
netstat -ano | findstr ":8081" >>"%REPORT%" 2>&1

if "%START_RC%"=="0" (
  echo.
  echo Compose accepted the frontend start request. Checking dashboard...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r=Invoke-WebRequest -Uri 'http://localhost:8081' -UseBasicParsing -TimeoutSec 5; Write-Host ('Dashboard HTTP status: ' + [int]$r.StatusCode) -ForegroundColor Green; Start-Process 'http://localhost:8081' } catch { Write-Host ('Dashboard not responding yet: ' + $_.Exception.Message) -ForegroundColor Yellow }"
) else (
  echo.
  echo Frontend did not start. Its exact Docker error and logs were saved to the report.
)

echo.
echo Diagnostic report saved to:
echo %REPORT%
echo.
echo Please upload FLOWGRID-frontend-diagnostics.txt from your Desktop here.
pause
endlocal
