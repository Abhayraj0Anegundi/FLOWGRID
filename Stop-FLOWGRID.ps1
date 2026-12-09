$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Write-Host 'Docker CLI was not found.' -ForegroundColor Red
    exit 1
}
docker compose stop
if ($LASTEXITCODE -ne 0) { throw 'Could not stop FLOWGRID services.' }
Write-Host 'FLOWGRID services stopped. PostgreSQL and Redis data volumes were preserved.' -ForegroundColor Green
