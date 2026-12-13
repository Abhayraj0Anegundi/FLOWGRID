# FLOWGRID

[![CI](https://github.com/Abhayraj0Anegundi/FLOWGRID/actions/workflows/backend-tests.yml/badge.svg?branch=main)](https://github.com/Abhayraj0Anegundi/FLOWGRID/actions/workflows/backend-tests.yml)

**A distributed task execution platform built on FastAPI, PostgreSQL, Redis Streams and independent Python workers, with a React dashboard.**

## [**Open the live demo →**](https://flowgrid-demo.onrender.com)

It runs on Render's free plan, so **the first visit can take about a minute** while the server wakes up. There is no login and the data is shared, so please don't enter anything private. API documentation: <https://flowgrid-demo-api.onrender.com/docs>

You submit a task over HTTP, and one of several worker processes runs it in the background. The hard part is everything that can go wrong in between: a service crashes between saving a task and queueing it, a message is delivered twice, a worker dies halfway through, or a user cancels a task at the instant it finishes. FLOWGRID is a study of how to keep task state correct through those cases.

It is a portfolio project with a public demo, **not a production-ready service**. See [Limitations](#limitations).

**In two minutes:**

- **Design:** PostgreSQL holds all task state; Redis Streams only carries task IDs; a transactional outbox connects the two. See [Architecture](#architecture).
- **Reliability work:** three concurrency and recovery bugs found, reproduced with tests and fixed. See [Reliability and failure handling](#reliability-and-failure-handling).
- **Evidence:** 111 backend tests, 32 of which run against a real PostgreSQL server to check concurrency and recovery, plus end-to-end failure testing of the running stack. See [Testing and verification](#testing-and-verification).
- **Try it:** in the [live demo](https://flowgrid-demo.onrender.com), press **New task** and pick `demo.fail_once` to watch a task fail and then succeed on retry. To run it yourself: `docker compose up --build -d`, then open <http://localhost:8081>. A guided walkthrough is in [docs/demo.md](docs/demo.md).

![FLOWGRID dashboard showing task status, success rate and worker activity](docs/images/dashboard-overview.png)

| Retry history | Execution health |
|---|---|
| ![Task inspector showing a failed attempt followed by a successful retry](docs/images/task-retry.png) | ![Execution health showing API, PostgreSQL, Redis and dispatcher status](docs/images/execution-health.png) |

<sub>Live deployment screenshots. Architecture, queue topology and additional walkthroughs are documented below.</sub>

## Contents

- [Live deployment](#live-deployment)
- [Key capabilities](#key-capabilities)
- [Architecture](#architecture)
- [Engineering decisions](#engineering-decisions)
- [Reliability and failure handling](#reliability-and-failure-handling)
- [Technology stack](#technology-stack)
- [Local setup (Windows)](#local-setup-windows)
- [Testing and verification](#testing-and-verification)
- [Limitations](#limitations)
- [Project structure](#project-structure)

## Live deployment

| Part | Address or service on Render |
|---|---|
| Dashboard | <https://flowgrid-demo.onrender.com> (static site) |
| API | <https://flowgrid-demo-api.onrender.com> (web service) |
| Dispatcher and 2 workers | separate processes in the same web service as the API |
| Database | Render PostgreSQL, private network only |
| Queue | Render Key Value (Valkey, Redis-compatible), private network only |

```mermaid
flowchart LR
    Browser[Browser] --> Static["Static site<br/>React dashboard"]
    Browser -->|HTTPS| API
    subgraph Web["One web service (free plan)"]
        API[FastAPI]
        Dispatcher[Dispatcher]
        Workers["2 workers"]
    end
    API --> PG[("PostgreSQL")]
    Dispatcher --> PG
    Dispatcher --> KV[("Valkey stream")]
    KV --> Workers
    Workers --> PG
```

Render has no free background workers, which is why the backend processes share one service. A second blueprint runs each as its own paid service. Setup and costs: [docs/deployment.md](docs/deployment.md).

**Checked on the live site** (11 December 2026): API, PostgreSQL, Redis and dispatcher healthy; a task submitted from the dashboard completing; a retry succeeding on the second attempt; a permanent failure after 3 attempts; six parallel tasks shared between both workers; cross-origin requests accepted only from the dashboard; no database or queue addresses sent to the browser.

**Not checked on the live site:** stopping or crashing the dispatcher or a worker (the free plan has no shell access; this was tested locally), load, and long-running stability. The paid blueprint passes Render's schema check but has never been deployed.

## Key capabilities

| Capability | What it does |
|---|---|
| Task submission API | FastAPI endpoints to create, list, inspect and cancel tasks |
| Durable state | Tasks, attempts, workers and the outbox are stored in PostgreSQL, with Alembic migrations |
| Transactional outbox | A task and its "please dispatch me" record are committed in one transaction |
| Dispatcher | A separate process that publishes outbox records to Redis |
| Queue | A Redis Stream read through a consumer group |
| Independent workers | Any number of worker processes, each claiming tasks with a row lock |
| Attempt history | Every execution is recorded with its worker, outcome, error and timestamps |
| Retries | Exponential backoff (3s, 6s, 12s, ... capped at 60s); 3 attempts by default, at most 5 |
| Heartbeats and leases | A running task holds a 60-second lease that its worker renews every 10 seconds |
| Crash recovery | Tasks with expired leases are rescheduled, or failed if no attempts remain |
| Cancellation | Safe against a worker claiming or finishing the task at the same moment |
| Dashboard | Task submission and inspection, worker fleet, an execution health view (API, PostgreSQL, Redis, dispatcher) and a queue topology view of the pipeline with live dispatcher status |

Task types are a fixed allowlist of demo handlers (`demo.echo`, `demo.add`, `demo.delay`, `demo.fail_once`, `demo.fail`). The system does not run arbitrary user code.

## Architecture

```mermaid
flowchart TD
    Browser[Browser] --> Frontend["Frontend<br/>React app served by Nginx"]
    Frontend -->|HTTP| API[FastAPI]
    API -->|"one transaction:<br/>task + outbox record"| PG[("PostgreSQL<br/>source of truth")]
    Dispatcher[Dispatcher] -->|"reads due outbox records"| PG
    Dispatcher -->|XADD| Redis[("Redis Stream")]
    Redis -->|"consumer group"| Workers["Workers (1..N)"]
    Workers -->|"claim with row lock,<br/>save outcome"| PG
    Workers -.->|"heartbeat: renew lease"| PG
    Workers -.->|"heartbeat: keep message owned"| Redis
    Workers -.->|"retry or lease recovery:<br/>new delayed outbox record"| PG
```

The path of one task:

1. The API saves the task as `PENDING` together with an outbox record.
2. The dispatcher publishes the task ID to the Redis Stream.
3. A worker locks the task row, marks it `RUNNING`, records an attempt and sets a lease.
4. While the handler runs, a background thread renews the lease.
5. The worker locks the row again, checks it still owns the task, saves the outcome and acknowledges the message.

If the attempt fails, the worker writes a new outbox record that becomes due after the backoff delay. If the worker disappears, the lease expires and another worker's recovery pass does the same.

### Task lifecycle

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> RUNNING: claimed by a worker
    RUNNING --> COMPLETED
    RUNNING --> RETRYING: failed or lease expired, attempts remain
    RETRYING --> RUNNING: after backoff delay
    RUNNING --> FAILED: no attempts remain
    PENDING --> CANCELLED
    RETRYING --> CANCELLED
    RUNNING --> CANCELLED
```

## Engineering decisions

**Why PostgreSQL is the source of truth.** Task state needs transactions and row locks: "claim this task only if nobody else has" must be atomic. Redis never decides a task's status, so a lost or duplicated message cannot by itself change one.

**Why a transactional outbox.** Writing to PostgreSQL and then to Redis is two separate operations, and a crash between them would leave a saved task that is never run. Instead, the API writes the task and an outbox record in one database transaction, and the dispatcher publishes the record afterwards, retrying until it succeeds.

**Why Redis Streams.** It transports work to many workers. A consumer group gives each message to one worker and remembers it until acknowledged, so a message held by a dead worker can be reclaimed (`XAUTOCLAIM`).

**Why delivery is at-least-once, not exactly-once.** The dispatcher publishes a message *before* marking the outbox record as published. A crash in between publishes it again, which is better than losing it. Duplicate messages are mostly harmless because a worker can only claim a task that is `PENDING` or `RETRYING`. But if a worker is presumed dead and its task is retried, the handler can run twice. Handlers with external side effects need to be idempotent.

**Why workers lock the task row.** Claiming, saving an outcome, cancelling and lease recovery all change the same row. Each takes a PostgreSQL row lock first, so they happen one at a time and each sees what the previous one committed. The lock is held only for these short transactions, never while a handler runs.

**Why leases, renewed by a separate thread.** The database cannot tell a slow worker from a dead one. A lease is a deadline: a live worker keeps pushing it forward, a dead one cannot. Renewal runs in a background thread because the handler blocks the main one.

**Why retries wait.** Retrying immediately tends to hit the same temporary fault again and adds load to whatever is struggling. The delay doubles with each attempt, and it is enforced when a worker claims the task, not only when the message is published.

## Reliability and failure handling

| Failure | Handling |
|---|---|
| Crash after saving a task, before queueing it | The outbox record is still there; the dispatcher publishes it |
| Redis unavailable when publishing | The outbox record stays unpublished and is retried |
| Same message delivered twice | Only a `PENDING` or `RETRYING` task can be claimed |
| Handler raises an error | Attempt recorded as `FAILED`; retried with backoff until attempts run out |
| Worker dies mid-task | Lease expires; the task is rescheduled |
| A presumed-dead worker comes back | It no longer owns the task, so its result is discarded |

Three bugs in these paths were found, reproduced with tests and fixed.

### A. Retry backoff could be bypassed

- **Scenario:** a task was waiting for its retry, and an older, reclaimed Redis message for the same task arrived. The worker ran it immediately, skipping the delay.
- **Fix:** before claiming a `RETRYING` task, the worker checks, using the database clock, whether the scheduled retry is due. An old message is discarded; the retry's own message, if it arrives early, is left pending and redelivered later.

### B. Cancellation could race with a finishing worker

- **Scenarios:** a cancellation arriving while a worker saved its result could be overwritten. A cancelled task whose handler then raised an error was put back into `RETRYING`. A cancelled task could keep an attempt marked `RUNNING` forever if its worker died.
- **Fix:** cancellation and outcome saving both lock the task row and re-read it. Whichever commits first wins, and the other sees it. Cancellation closes the running attempt in the same transaction.

### C. A late worker could rewrite attempt history

- **Scenario:** a worker's lease expired, so recovery marked its attempt `FAILED`. The task was then cancelled. When the late worker finally returned, it changed that old attempt to `CANCELLED`, hiding the fact that it had timed out.
- **Fix:** an attempt already marked `FAILED` is left as it is.

The tests for B and C are in [`backend/tests/integration/`](backend/tests/integration/); the tests for A are in [`backend/tests/test_worker_logic.py`](backend/tests/test_worker_logic.py).

## Technology stack

| Layer | Technology (as set in repository configuration) |
|---|---|
| API | Python 3.12, FastAPI (>=0.115), Uvicorn, Pydantic 2 |
| Persistence | PostgreSQL 16, SQLAlchemy 2, Alembic, psycopg 3 |
| Queue | Redis 7 Streams, redis-py (5 or 6) |
| Frontend | React 18, TypeScript 5.7, Vite 6, served by Nginx 1.27 |
| Tests | pytest 8 |
| Infrastructure | Docker Compose, GitHub Actions |
| Hosting | Render: static site, web service, PostgreSQL, Key Value |

## Local setup (Windows)

**You need:** [Docker Desktop](https://www.docker.com/products/docker-desktop/) and Git.

### Start

In PowerShell:

```powershell
git clone https://github.com/Abhayraj0Anegundi/FLOWGRID.git
cd FLOWGRID
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose up --build -d
```

Compose starts seven services: `postgres`, `redis`, `migrate` (applies database migrations, then exits), `api`, `dispatcher`, `worker` and `frontend`.

### Open

| What | Address |
|---|---|
| Dashboard | <http://localhost:8081> |
| API documentation | <http://localhost:8000/docs> |
| Liveness | <http://localhost:8000/health> |
| Readiness (PostgreSQL and Redis) | <http://localhost:8000/ready> |

The dashboard and API listen on `127.0.0.1` only, so other machines cannot reach them. PostgreSQL and Redis are not exposed to the host at all.

**One-click alternative:** double-click `Start-FLOWGRID.bat`. It starts Docker Desktop if needed, creates `.env` if missing, builds and starts the stack, submits a demo task and opens the dashboard.

### Try it

```powershell
$body = @{ task_type = "demo.fail_once"; payload = @{}; max_attempts = 3 } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:8000/api/v1/tasks -ContentType "application/json" -Body $body
```

The first attempt fails on purpose and the retry succeeds. Open the task in the dashboard to see both attempts. A longer walkthrough is in [docs/demo.md](docs/demo.md).

### Operate

```powershell
docker compose ps                             # service status
docker compose logs -f api dispatcher worker  # follow logs
docker compose up --scale worker=3 -d         # run three workers
docker compose down                           # stop; data is kept
```

`docker compose down -v` also **permanently deletes** the database and Redis data.

### Frontend development

With the stack running, and Node.js 22 installed:

```powershell
cd frontend
npm install
npm run dev
```

Vite serves the dashboard at <http://localhost:5173> and forwards API requests to port 8000.

## API

| Method | Endpoint | Description |
|---|---|---|
| GET | `/health` | API process liveness |
| GET | `/ready` | PostgreSQL and Redis readiness |
| POST | `/api/v1/tasks` | Create a task (`202 Accepted`) |
| GET | `/api/v1/tasks` | List tasks, with pagination and filters |
| GET | `/api/v1/tasks/{task_id}` | Task details |
| POST | `/api/v1/tasks/{task_id}/cancel` | Cancel a task |
| GET | `/api/v1/tasks/{task_id}/attempts` | Attempt history |
| GET | `/api/v1/stats` | Task counts and active workers |
| GET | `/api/v1/workers` | Worker registry and heartbeat status |
| GET | `/api/v1/dispatcher` | Dispatcher heartbeat status |

More detail: [docs/api.md](docs/api.md).

## Testing and verification

### Continuous integration

[GitHub Actions](.github/workflows/backend-tests.yml) runs on pushes and pull requests to `main` or `master`, and on manual dispatch. It has two jobs:

- **Backend tests:** starts a disposable PostgreSQL 16 service, then runs the complete suite (76 tests on SQLite or fakes, 32 on PostgreSQL). It fails if the PostgreSQL tests would be skipped.
- **Frontend:** installs from the lockfile, type-checks and builds the dashboard, and runs 16 tests of the dispatcher status and health check.

Current status is on the [Actions page](https://github.com/Abhayraj0Anegundi/FLOWGRID/actions/workflows/backend-tests.yml). CI uses a fake Redis and runs no browser tests.

### Verified end to end

For the live demo, see [Live deployment](#live-deployment). The checks below were run by hand on 11 December 2026 against the full Docker Compose stack on a local machine, with real PostgreSQL and Redis:

| Check | Result |
|---|---|
| Backend tests, including PostgreSQL | 82 passed, 1 third-party deprecation warning |
| Clean build, migrations and startup from empty volumes | passed |
| Smoke test: success, retry, terminal failure | 3 of 3 passed |
| Cancelling a running task and a task waiting to retry | passed |
| Worker killed mid-task | recovered and completed on attempt 2, about 80 seconds later |
| 12 tasks across 3 workers | all completed, each in exactly one attempt |
| Redis, PostgreSQL or dispatcher stopped, then restarted | tasks completed after recovery |
| Heartbeat and lease renewal | passed |
| Dashboard in a headless browser, including offline behaviour | 23 of 23 checks passed |

Dispatcher monitoring was added afterwards and checked the same day: 98 backend and 11 frontend tests passed, and in the running stack a killed dispatcher showed as unhealthy 16 seconds later, then healthy again after a restart.

No automated test in the repository uses a real Redis or drives the dashboard. Full record, including what has not been verified: [docs/verification.md](docs/verification.md).

### Run the tests

All backend tests, including PostgreSQL, using only Docker. From the repository root:

```powershell
docker network create flowgrid-test
docker run -d --rm --name flowgrid-test-db --network flowgrid-test -e POSTGRES_PASSWORD=test postgres:16-alpine
Start-Sleep -Seconds 10
docker run --rm --network flowgrid-test -v "${PWD}\backend:/src:ro" -w /src -e TEST_POSTGRES_URL=postgresql+psycopg://postgres:test@flowgrid-test-db:5432/postgres python:3.12-slim sh -c "pip install -q -r requirements.txt && python -m pytest -q -p no:cacheprovider"
docker rm -f flowgrid-test-db
docker network rm flowgrid-test
```

This uses a temporary database and does not touch your FLOWGRID data.

With Python 3.12 installed, the SQLite tests alone need no Docker (the PostgreSQL tests are reported as skipped):

```powershell
cd backend
py -3.12 -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python -m pytest -q
```

With the stack running, the smoke test submits three real tasks (needs Python on the host):

```powershell
python flowgrid_smoke_test.py
```

## Limitations

**Execution semantics**

- **A handler can run more than once.** If a worker dies or loses its lease after the handler has done some or all of its work, but before the outcome is saved, the task is retried and the handler runs again. A worker that lost its lease may even still be running while the retry runs. Its result is discarded, but anything its handler did, such as calling an external service, is not undone. Handlers with side effects need to be idempotent.
- **Cancellation does not stop a running handler.** The task is marked `CANCELLED` immediately, but the handler carries on until it returns or raises. Its outcome is discarded and no retry is scheduled, but its side effects still happen, including any that occur after the cancellation. `CANCELLED` does not mean nothing ran.
- **There is no execution timeout.** Leases detect a dead worker, not a stuck handler:

  | | Worker process dies | Handler hangs, process stays alive |
  |---|---|---|
  | Heartbeat thread | Dies with the process | Keeps running |
  | Lease | No longer renewed, so it expires within 60 seconds | Renewed every 10 seconds, indefinitely |
  | Task | Rescheduled by the next recovery pass of a free worker, or failed if no attempts remain | Stays `RUNNING` and is never recovered |

  A hung handler needs manual action. Restarting its worker lets the lease expire, so the task is retried. Cancelling the task marks it `CANCELLED`, but the worker stays stuck until it is restarted.
- Each worker runs one task at a time.

**Operations**

- The dashboard reports a stopped dispatcher, but nothing alerts anyone or restarts a stuck one. While it is down, newly submitted tasks remain `PENDING` and tasks awaiting a scheduled retry remain `RETRYING`.
- Dispatcher health assumes one dispatcher: there is a single heartbeat record, so with several, one healthy instance would hide a failed one.
- If Redis loses a message after it has been published, nothing publishes it again, and the task stays `PENDING` or `RETRYING`. Lease recovery only looks at `RUNNING` tasks.
- No database query timeouts. A PostgreSQL server that is stopped is handled, but one that accepts connections and stops responding could block requests and workers.
- Lease expiry and retry times are set from each process's clock, so significant clock differences between machines would affect them.
- Outbox records, Redis Stream entries and old worker rows are never cleaned up.

**The public demo**

- The server sleeps after 15 minutes without traffic, and the dispatcher and workers sleep with it. Waking takes about a minute.
- The free database expires 30 days after it was created, and the free queue keeps nothing across a restart, so a task that was waiting at that moment stays `PENDING`.
- Anyone can submit, read and cancel tasks, including other visitors'. Only the built-in demo task types run.

**Security and deployment**

- No authentication, authorization or tenant isolation. The public demo applies a shared in-memory limit of 60 task mutations per minute per API process (submissions and cancellations); this is an abuse-control measure, not access control. Write requests are capped at 64 KiB and task payloads at 32 KiB. The API adds browser security headers, but those do not replace access control. Compose publishes the API and dashboard on `127.0.0.1` only. **Do not submit private data or run it where untrusted users could reach anything that matters.**
- The database password in `.env.example` and `docker-compose.yml` is for local development only.
- No backups, metrics export or high availability. The local stack has no TLS (the public demo gets HTTPS from Render). No load testing has been done.

**Other**

- Fixes do not repair records written before them.
- The dashboard shows only the 40 most recent tasks.
- `demo.delay` is capped at 10 seconds, well under the 60-second lease, so the demo tasks cannot show a lease being renewed.
- The frontend tests cover only the dispatcher status and health check (`npm test`).
- Python dependencies are given as version ranges, not locked.

## Project structure

```text
FLOWGRID/
├── backend/
│   ├── app/
│   │   ├── api/routes/       HTTP endpoints
│   │   ├── models/           Task, attempt, outbox and worker tables
│   │   ├── services/         Task creation and cancellation
│   │   ├── queue/            Redis client and outbox dispatcher
│   │   └── workers/          Consumer loop, heartbeat, lease recovery, handlers
│   ├── migrations/           Alembic migrations
│   ├── tests/                SQLite unit and API tests
│   │   └── integration/      PostgreSQL concurrency tests
│   └── heartbeat_live_check.py   Manual check against real PostgreSQL and Redis
├── frontend/src/             React dashboard
├── docs/                     Architecture, API, operations, demo, verification
├── .github/workflows/        CI
├── docker-compose.yml        Local stack
├── render.yaml               Public deployment, free plan
├── render.paid.yaml          Public deployment, one service per process
├── flowgrid_smoke_test.py    End-to-end check against a running stack
└── Start-FLOWGRID.bat        Windows launcher (Stop-FLOWGRID.bat to stop)
```

## Further reading

- [Architecture notes](docs/architecture.md)
- [API reference](docs/api.md)
- [Local operations](docs/operations.md)
- [Deploying to Render](docs/deployment.md)
- [Demo script](docs/demo.md)
- [Verification record](docs/verification.md)
