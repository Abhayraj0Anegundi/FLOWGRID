# Verification record

What has been checked, in which environment, and what has not. Current results come first; older results are kept under [Historical record](#historical-record).

The newest results are from the [end-to-end audit](#end-to-end-audit-11-december-2026). The sections after it were recorded on 10 December 2026: local test results at commit `1221b93`, and the pull request CI run and a manual browser check at `501f12c`.

- [End-to-end audit](#end-to-end-audit-11-december-2026)
- [GitHub Actions](#github-actions)
- [Local unit tests](#local-unit-tests)
- [Local PostgreSQL and Redis integration tests](#local-postgresql-and-redis-integration-tests)
- [Manual checks and demonstrations](#manual-checks-and-demonstrations)
- [Not verified](#not-verified)

## End-to-end audit, 11 December 2026

Windows 11 with Docker Desktop. The code under test was commit `6bd9673` plus the fixes listed below, that is, the commit that added this section. The stack was built from empty volumes under a separate Compose project, with the published ports remapped. PostgreSQL 16 and Redis 7 were real.

### Defects found and fixed

Each was reproduced on the running stack before the fix and re-checked after it.

| Defect | Before | After | Regression test |
|---|---|---|---|
| Payload with a null character, unpaired surrogate, `NaN` or `Infinity` | 500 | 422 | Yes |
| Very large `offset` | 500 | 422 | Yes |
| Redis unresponsive (container paused) | `/ready` gave no answer within 25s | 503 after 10s | Checks the timeouts are set |
| PostgreSQL stopped | Worker process exited; 3 restarts in about 25s | No restarts | Yes |
| API container recreated | Dashboard proxy returned 502 until restarted | 200 | No |
| Dashboard metric cards | Four of five rendered as solid colour blocks with unreadable text | Readable | No |
| Dashboard with the API unreachable | Workers still shown as online | Shown as unknown | No |

Also changed: recovery now locks expired tasks in a fixed order (a possible deadlock found by reading the code, never reproduced); published ports are bound to `127.0.0.1`; the frontend has a lockfile; smaller dashboard accuracy fixes.

### Results

| Check | Result |
|---|---|
| Backend suite with PostgreSQL | 82 passed, 0 failed, 0 skipped, 1 warning (Starlette deprecation of `httpx`) |
| Frontend type check and production build (`npm ci`, `npm run build`) | Passed |
| `npm audit` | 0 vulnerabilities |
| `docker compose config` | Passed |
| Migrations on an empty database | Passed |
| `flowgrid_smoke_test.py` | 3 of 3 passed |
| `heartbeat_live_check.py` (real PostgreSQL and Redis) | 4 of 4 passed |
| Cancel a running task; cancel a task waiting to retry | Both stayed `CANCELLED`; no further attempts |
| Worker killed (`SIGKILL`) mid-task | Attempt 1 marked failed by lease recovery; attempt 2 completed after about 80s |
| 12 tasks across 3 workers | 12 completed, one attempt each, 4 per worker |
| Redis stopped, then started | Task stayed `PENDING`, then completed |
| PostgreSQL stopped, then started | New task completed afterwards |
| Dispatcher stopped, then started | Task stayed `PENDING`, then completed |

### Dashboard in a browser

Scripted in headless Microsoft Edge, 23 of 23 checks passed: submitting tasks, validation errors, cancelling, retry history, filters and empty states, the workers, health and topology pages, going offline and recovering, first load without an API, a 390px-wide screen, and no unexpected console errors. The script is not part of the repository. The screenshots in [`images/`](images/) come from this run.

## GitHub Actions

The audit's changes add a frontend job and have not run in GitHub Actions at the time of writing. Current status is on the [Actions page](https://github.com/Abhayraj0Anegundi/FLOWGRID/actions/workflows/backend-tests.yml). Recorded runs:

**Push to `main`: [48635913883](https://github.com/Abhayraj0Anegundi/FLOWGRID/actions/runs/48635913883): success** at commit `6bd9673`, 72 passed, 1 warning.

**Earlier push to `main`: [48632710124](https://github.com/Abhayraj0Anegundi/FLOWGRID/actions/runs/48632710124): success.** FLOWGRID Backend CI ran on 10 December 2026 at commit `28539e73b54c311f7a6cbbc25bd79454c7fcc828`, the squash merge of pull request #1. Its job, Backend tests (Python 3.12), had 72 passed, 0 failed and 1 warning. This is backend CI only: it ran no frontend tests, browser tests or tests against a real Redis.

**Earlier pull request run [48583575291](https://github.com/Abhayraj0Anegundi/FLOWGRID/actions/runs/48583575291): success.**

| Item | Value |
|---|---|
| Workflow | [`backend-tests.yml`](../.github/workflows/backend-tests.yml) |
| Date | 10 December 2026 |
| Commit | `501f12c` |
| Trigger | Pull request ([#1](https://github.com/Abhayraj0Anegundi/FLOWGRID/pull/1)) |
| Python | 3.12 |
| PostgreSQL | 16.16, from the `postgres:16-alpine` service container |
| Service health | Healthy (`pg_isready`, every 5s, up to 10 retries) |
| Test database | `flowgrid_test`, user `flowgrid`, port 5432, with a CI-only password defined in the workflow |
| Total tests | 72 |
| Passed | 72 |
| Failed | 0 |
| Skipped | 0 |
| Warnings | 1: Starlette deprecation of `httpx` in its test client |
| Job duration | About 35 seconds |

The 72 tests are 40 that use SQLite and 32 PostgreSQL integration tests (11 cancellation, 21 lease recovery). The workflow sets `TEST_POSTGRES_URL` and fails if it is missing, so the PostgreSQL tests cannot be skipped unnoticed. Each of them creates its own schema and drops it afterwards.

At the time of these runs the workflow did **not** start Redis (the tests use fake Redis clients), run a deployed stack or build the frontend.

Earlier runs:

- [48569345887](https://github.com/Abhayraj0Anegundi/FLOWGRID/actions/runs/48569345887), started manually (`workflow_dispatch`) at `ee4f88c` on 10 December: the first with PostgreSQL enabled. 72 passed.
- A run on `main` at the initial commit (9 December) succeeded. It used the previous workflow, which had no PostgreSQL service.

### Maintenance note (non-blocking)

GitHub reported that `actions/checkout@v4` and `actions/setup-python@v5` target Node.js 20, which is deprecated, and ran them on Node.js 24. The tests were not affected. Upgrading these actions is a separate task.

## Local unit tests

Recorded on 10 December 2026.

Windows 11 with Docker Desktop. Tests ran in Linux containers with Python 3.12 and the source mounted read-only. These use SQLite in memory and a fake Redis.

| Check | Result | Limitations |
|---|---|---|
| SQLite unit and API tests | 40 passed | SQLite ignores row locks, so these say nothing about concurrency |
| Full suite with PostgreSQL not configured | 40 passed, 32 skipped | The skipped tests are the PostgreSQL ones |

## Local PostgreSQL and Redis integration tests

Same machine, with a temporary PostgreSQL 16 server.

| Check | Redis | Result | Limitations |
|---|---|---|---|
| Cancellation tests | Fake | 11 passed | Redis behaviour not exercised |
| Lease recovery tests | Fake | 21 passed | Leases are expired by editing rows, not by waiting |
| Full backend suite | Fake | 72 passed | One third-party deprecation warning |
| Repeated integration runs | Fake | 32 tests, 20 consecutive runs, all passed | Run on the same code just before it was committed |
| Heartbeat check, `backend/heartbeat_live_check.py` (run by hand) | **Real Redis 7** | Passed: lease renewed, worker heartbeat updated, message kept by its worker, idle timer reset | Covers renewal only, not recovery |

**No automated test uses a real Redis**, so consumer groups and `XAUTOCLAIM` have no automated coverage.

## Manual checks and demonstrations

Run by hand. None of these are part of CI.

| Check | Environment | Result | Limitations |
|---|---|---|---|
| Smoke test, `flowgrid_smoke_test.py` | Temporary stack: API, dispatcher, one worker, PostgreSQL 16, Redis 7 | 3 of 3 passed: success, retry then success, failure after 3 attempts | One worker; no crash or cancellation scenarios |
| Migration | Temporary PostgreSQL 16 | `alembic upgrade head` applied `0001_initial` | Downgrade not tested |
| Frontend type check and build | `node:22-alpine`, `npm install` then `npm run build` | Passed | No lockfile; no frontend tests |
| Dashboard port | The locally running Compose stack | <http://localhost:8081> served the dashboard and `/ready` reported PostgreSQL and Redis `ok` | The containers running at the time were built from an earlier version of the code, so this confirms the port, not the latest fixes |

### Browser check: execution health page

Done by hand in a browser against the local Compose stack, after rebuilding and recreating only the frontend container from `501f12c`. Not automated: no browser test runs in CI.

| Scenario | Result |
|---|---|
| All services running | Healthy state shown |
| Browser set to Offline | Cards changed to a neutral Unknown state and the error banner appeared |
| Reconnected | The page recovered |
| Browser console | No new errors |

Offline mode cuts the browser's connection only. A real PostgreSQL or Redis outage and a hung API were not tried in the browser.

## Not verified

- A GitHub Actions run of the audit's changes, including the new frontend job.
- The default port mapping (`127.0.0.1:8000` and `127.0.0.1:8081`) on a running stack; the audit remapped the ports.
- A handler that runs longer than its lease, end to end. The demo handlers are capped at 10 seconds; renewal is covered by `heartbeat_live_check.py`.
- A PostgreSQL server that stops responding without closing connections.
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
