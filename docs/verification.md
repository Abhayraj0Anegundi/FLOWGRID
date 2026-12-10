# Verification record

What has been checked, in which environment, and what has not. Current results come first; older results are kept under [Historical record](#historical-record).

## Current results

- **Date:** 10 December 2026
- **Code:** commit `1221b93` on branch `feature/heartbeat-dashboard-checkpoint`
- **Machine:** Windows 11 with Docker Desktop. Backend checks ran in Linux containers with Python 3.12, using the project's backend image dependencies with the source mounted read-only.

| Category | Environment | Result | Limitations |
|---|---|---|---|
| SQLite unit and API tests | SQLite in memory, fake Redis | 40 passed | SQLite ignores row locks, so these say nothing about concurrency |
| PostgreSQL integration: cancellation | Temporary PostgreSQL 16, fake Redis | 11 passed | Redis behaviour not exercised |
| PostgreSQL integration: lease recovery | Temporary PostgreSQL 16, fake Redis | 21 passed | Leases are expired by editing rows, not by waiting; Redis behaviour not exercised |
| Full backend suite, PostgreSQL enabled | As above | 72 passed (the three rows above) | One third-party deprecation warning |
| Full backend suite, PostgreSQL not configured | No network | 40 passed, 32 skipped | The skipped tests are the PostgreSQL ones |
| Repeated integration runs | Temporary PostgreSQL 16 | 32 tests, 20 consecutive runs, all passed | Run on the same code just before it was committed |
| Redis integration tests (automated) | None | **No automated tests use a real Redis** | Consumer groups and `XAUTOCLAIM` have no automated coverage |
| Migration | Temporary PostgreSQL 16 | `alembic upgrade head` applied `0001_initial` | Downgrade not tested |
| Smoke test, `flowgrid_smoke_test.py` (manual) | Temporary stack: API, dispatcher, one worker, PostgreSQL 16, Redis 7 | 3 of 3 passed: success, retry then success, failure after 3 attempts | One worker; no crash or cancellation scenarios |
| Heartbeat check, `backend/heartbeat_live_check.py` (manual) | Temporary PostgreSQL 16 and Redis 7 | Passed: lease renewed, worker heartbeat updated, message kept by its worker, idle timer reset | Covers renewal only, not recovery |
| Frontend type check and build | `node:22-alpine`, `npm install` then `npm run build` | Passed | No lockfile; no frontend tests |
| Dashboard port | The locally running Compose stack | <http://localhost:8081> served the dashboard and `/ready` reported PostgreSQL and Redis `ok` | These containers were built from an earlier version of the code, so this confirms the port, not the latest fixes |

### GitHub Actions

The [workflow](../.github/workflows/backend-tests.yml) runs `pytest` on Python 3.12 for pushes and pull requests to `main` or `master`, and on manual dispatch.

- It has no PostgreSQL service, so the 32 PostgreSQL tests are skipped.
- It does not start Redis or build the frontend.
- As of 10 December 2026 its only run was a successful one on `main` at the initial commit (9 December). It has not run against the commits on the feature branch.

## Not verified

- Building the images from the current commit and starting them with `docker compose up --build`.
- Several workers running at once in a deployed stack.
- Killing a worker container and watching the task recover end to end. (The PostgreSQL tests cover the database side, including killing a worker process during a cancellation.)
- Clicking through the dashboard in a browser.
- The frontend development server (`npm run dev`).
- The Windows launcher scripts, end to end.
- Load, performance or long-running stability.
- Any non-local deployment.

## Acceptance checks to run on Windows

From the project root in PowerShell:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose config --quiet
docker compose up --build -d
docker compose ps
Invoke-RestMethod http://localhost:8000/health
Invoke-RestMethod http://localhost:8000/ready
python flowgrid_smoke_test.py
```

Open <http://localhost:8081> and submit `demo.add` with `{ "a": 24, "b": 18 }`. Confirm it reaches `COMPLETED` with a sum of `42`. Submit `demo.fail_once` with `{}` and confirm two attempt records appear and the task completes. Then start more workers and check that the worker list shows distinct processes:

```powershell
docker compose up --scale worker=3 -d
```

Do not run `docker compose down -v` unless you intend to delete the local PostgreSQL and Redis data.

To run the test suites, see [Testing and verification](../README.md#testing-and-verification) in the README.

## Historical record

These describe earlier versions of the project and are superseded by the results above.

### 7 December 2026: initial project archive

Checked in a workspace without Docker:

- 24 backend tests passed on Python 3.13.5.
- `python -m compileall -q app migrations tests` passed.
- `alembic upgrade head --sql` generated the PostgreSQL SQL for `0001_initial`, without applying it to a server.
- The Compose YAML parsed.
- TypeScript files were syntax-transpiled; a full production build was not possible.

Docker, PostgreSQL, Redis and the browser UI were not exercised at that time.
