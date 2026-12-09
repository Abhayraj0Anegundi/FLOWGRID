$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Test-Http([string]$Uri) {
    try { Invoke-RestMethod -Uri $Uri -TimeoutSec 4 | Out-Null; return $true }
    catch { return $false }
}

try {
    Write-Host 'FLOWGRID launcher' -ForegroundColor Green
    Write-Host "Project: $ProjectRoot"

    Write-Step 'Checking Docker Desktop'
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        throw 'Docker CLI is not installed or not on PATH. Install/start Docker Desktop, then run this launcher again.'
    }

    $dockerReady = $false
    try { docker info *> $null; $dockerReady = ($LASTEXITCODE -eq 0) } catch { $dockerReady = $false }

    if (-not $dockerReady) {
        $dockerDesktopCandidates = @(
            (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs\Docker\Docker\Docker Desktop.exe')
        )
        $dockerDesktop = $dockerDesktopCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
        if ($dockerDesktop) {
            Write-Host 'Starting Docker Desktop...' -ForegroundColor Yellow
            Start-Process -FilePath $dockerDesktop
        } else {
            Write-Host 'Docker Desktop was not found at its usual install locations. Start it manually.' -ForegroundColor Yellow
        }

        $deadline = (Get-Date).AddMinutes(5)
        do {
            Start-Sleep -Seconds 3
            try { docker info *> $null; $dockerReady = ($LASTEXITCODE -eq 0) } catch { $dockerReady = $false }
        } while (-not $dockerReady -and (Get-Date) -lt $deadline)
    }

    if (-not $dockerReady) {
        throw 'Docker Engine did not become ready within five minutes. Open Docker Desktop, wait for its engine to start, then rerun Start-FLOWGRID.bat.'
    }

    Write-Step 'Preparing local configuration'
    if (-not (Test-Path '.env')) {
        Copy-Item '.env.example' '.env'
        Write-Host 'Created .env from .env.example using local development settings.'
    } else {
        Write-Host 'Existing .env found; leaving it unchanged.'
    }

    Write-Step 'Validating Docker Compose configuration'
    docker compose config --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Docker Compose configuration validation failed. See the error above.' }

    Write-Step 'Checking for a stale PostgreSQL container'
    # A previous launch may have created postgres with an obsolete host-port
    # mapping (5432:5432). The current Compose file keeps PostgreSQL internal
    # to the Docker network. Remove only a non-running stale container; do not
    # remove its named data volume.
    $postgresContainerIds = @(docker compose ps --all --quiet postgres 2>$null)
    if ($LASTEXITCODE -eq 0 -and $postgresContainerIds.Count -gt 0) {
        foreach ($containerId in $postgresContainerIds) {
            $containerState = docker inspect --format '{{.State.Status}}' $containerId 2>$null
            if ($LASTEXITCODE -eq 0 -and $containerState -ne 'running') {
                Write-Host "Removing stale PostgreSQL container $containerId (persistent data volume is preserved)." -ForegroundColor Yellow
                docker rm --force $containerId
                if ($LASTEXITCODE -ne 0) { throw 'Could not remove the stale PostgreSQL container. No volumes were removed.' }
            }
        }
    }

    Write-Step 'Building and starting FLOWGRID services'
    docker compose up --build --detach
    if ($LASTEXITCODE -ne 0) { throw 'Docker Compose could not build/start the services. See the error above.' }

    Write-Step 'Waiting for API, PostgreSQL and Redis readiness'
    $deadline = (Get-Date).AddMinutes(5)
    $ready = $false
    do {
        if ((Test-Http 'http://localhost:8000/ready')) { $ready = $true; break }
        Start-Sleep -Seconds 4
    } while ((Get-Date) -lt $deadline)

    if (-not $ready) {
        Write-Host '`nService status:' -ForegroundColor Yellow
        docker compose ps
        throw 'FLOWGRID did not become ready within five minutes. The service logs are shown below.'
    }

    Write-Step 'Submitting a real demo task'
    $body = @{ task_type = 'demo.add'; payload = @{ a = 24; b = 18 }; max_attempts = 3 } | ConvertTo-Json -Depth 5
    $task = Invoke-RestMethod -Method Post -Uri 'http://localhost:8000/api/v1/tasks' -ContentType 'application/json' -Body $body
    $taskResult = $null
    $deadline = (Get-Date).AddSeconds(90)
    do {
        Start-Sleep -Seconds 2
        $taskResult = Invoke-RestMethod -Uri ("http://localhost:8000/api/v1/tasks/{0}" -f $task.id)
        if ($taskResult.status -in @('COMPLETED', 'FAILED', 'CANCELLED')) { break }
    } while ((Get-Date) -lt $deadline)

    Write-Step 'Startup summary'
    docker compose ps
    Write-Host "`nDashboard:  http://localhost:8080" -ForegroundColor Green
    Write-Host 'API docs:   http://localhost:8000/docs' -ForegroundColor Green
    Write-Host 'Health:     http://localhost:8000/health' -ForegroundColor Green
    Write-Host 'Readiness:  http://localhost:8000/ready' -ForegroundColor Green
    Write-Host ("Demo task:  {0} ({1})" -f $task.id, $taskResult.status) -ForegroundColor Green

    if ($taskResult.status -eq 'COMPLETED' -and $taskResult.result.sum -eq 42) {
        Write-Host 'Demo check passed: 24 + 18 = 42.' -ForegroundColor Green
    } else {
        Write-Host 'The stack is ready, but the demo task did not complete with the expected result. Inspect worker/dispatcher logs using: docker compose logs --tail=100 worker dispatcher' -ForegroundColor Yellow
    }

    Start-Process 'http://localhost:8080'
    Write-Host "`nFLOWGRID is running. This window can stay open; press Enter to close it." -ForegroundColor Green
    [void](Read-Host)
}
catch {
    Write-Host "`nFLOWGRID launcher stopped: $($_.Exception.Message)" -ForegroundColor Red
    try {
        Write-Host "`nRecent service logs:" -ForegroundColor Yellow
        docker compose logs --tail=60 2>&1
    } catch { }
    Write-Host "`nPress Enter to close this window." -ForegroundColor Yellow
    [void](Read-Host)
    exit 1
}
