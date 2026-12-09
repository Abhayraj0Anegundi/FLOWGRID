# Verification record

This record describes checks performed while preparing the project archive on 7 December 2026. It is not a claim that the services were started on the user's Windows computer.

## Checks completed

- Backend test suite: **24 passed** using the available Python 3.13.5 environment. The project's Docker image targets Python 3.12; run the same suite in that target environment locally as part of acceptance.
- Python source compilation: `python -m compileall -q app migrations tests` passed.
- Alembic: `alembic upgrade head --sql` successfully generated PostgreSQL migration SQL for revision `0001_initial`. This validates migration rendering, not application against a live PostgreSQL server.
- Docker Compose: YAML parsed successfully and contains PostgreSQL, Redis, migration, API, dispatcher, worker and frontend services.
- Frontend: TypeScript/TSX files were syntax-transpiled with the available TypeScript 5.8.3 compiler.

## Not verified in this workspace

- Docker Engine and Docker Compose execution: Docker is not installed in this build workspace.
- Live PostgreSQL connection and applying the migration to a running database.
- Live Redis Stream publishing, consumer-group behaviour and multiple worker containers.
- Full frontend production build: npm dependencies could not be installed because package-registry network access was unavailable.
- Browser-level UI testing.

## Acceptance checks to run on Windows

From the project root in PowerShell:

```powershell
Copy-Item .env.example .env
docker compose config
docker compose up --build -d
docker compose ps
Invoke-RestMethod http://localhost:8000/health
Invoke-RestMethod http://localhost:8000/ready
```

Open `http://localhost:8080` and submit `demo.add` with `{ "a": 24, "b": 18 }`. Confirm it reaches `COMPLETED` with a sum of `42`. Submit `demo.fail_once` with `{}` and confirm two attempt records appear and the task eventually completes. Then scale workers and verify the worker list reflects multiple distinct processes:

```powershell
docker compose up --scale worker=3 -d
```

Do not run `docker compose down -v` unless you intentionally want to delete the local PostgreSQL and Redis data volumes.
