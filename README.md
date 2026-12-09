# FLOWGRID

**A distributed task execution control plane.** FLOWGRID accepts typed tasks through a FastAPI service, stores task state in PostgreSQL, publishes committed dispatch intents through a transactional outbox to Redis Streams, and processes work in independent Python worker processes. A React dashboard reads live task and worker data from the API.

> Current scope: a local-development MVP. It demonstrates durable task submission, Redis Stream delivery, conditional task claiming, execution attempts, bounded retries, worker heartbeats and stale-lease recovery. It is not an authenticated multi-tenant or production-hardened service.

## What is implemented

- FastAPI API with liveness and dependency readiness endpoints.
- PostgreSQL persistence using SQLAlchemy 2.x and Alembic migrations.
- Transactional outbox: task row and dispatch intent are committed together.
- Redis Streams consumer group for queue delivery.
- Independent worker process with atomic task claiming and attempt history.
- At-least-once delivery handling and duplicate-message protection at task claim time.
- Bounded exponential retry scheduling and task lease recovery.
- Safe demo handlers: `demo.echo`, `demo.add`, `demo.delay`, `demo.fail_once`, `demo.fail`.
- Task create/list/detail/cancel/attempt-history endpoints.
- Database-backed overview statistics and heartbeat-derived worker status.
- React + TypeScript dashboard with task submission, task details, attempts, worker fleet and status breakdown.
- Isolated SQLite-backed unit/API tests and frontend production build.

## Architecture

```mermaid
flowchart TD
    UI[React dashboard] --> API[FastAPI]
    CLIENT[API client] --> API
    API --> DB[(PostgreSQL)]
    API --> OUTBOX[Transactional outbox]
    OUTBOX --> DISP[Outbox dispatcher]
    DISP --> REDIS[(Redis Streams)]
    REDIS --> W1[Worker process 1]
    REDIS --> W2[Worker process 2]
    REDIS --> WN[Worker process N]
    W1 --> DB
    W2 --> DB
    WN --> DB
    API --> DB
```

PostgreSQL is the source of truth for task state. Redis transports work but does not own task status. The dispatcher can publish a duplicate if it crashes after `XADD` but before marking an outbox record published; workers use a conditional database update to ensure only one delivery claims a task in a given state. This is **at-least-once delivery**, not exactly-once execution. Task handlers should therefore be idempotent, especially before adding external side effects.

## Repository structure

```text
FLOWGRID/
├── backend/
│   ├── app/
│   │   ├── api/routes/       # Health, tasks, attempts, stats, workers
│   │   ├── core/             # Settings
│   │   ├── db/               # SQLAlchemy base, engine, session dependency
│   │   ├── models/           # Tasks, attempts, outbox, workers
│   │   ├── queue/            # Redis client and outbox dispatcher
│   │   ├── schemas/          # Pydantic API schemas
│   │   ├── services/         # Task creation/list/cancellation
│   │   └── workers/          # Safe handlers and Redis consumer
│   ├── migrations/           # Alembic migrations
│   ├── tests/                # Isolated unit and API tests
│   ├── Dockerfile
│   ├── alembic.ini
│   └── requirements.txt
├── frontend/                 # React + TypeScript + Vite dashboard
├── docs/                     # Architecture, API and demo notes
├── docker-compose.yml
└── README.md
```

## Requirements

- Python 3.12
- Docker Desktop with Docker Compose v2
- Node.js 20+ (22 recommended) and npm, if running the frontend outside Docker
- Git (optional for local version control)

## Fastest path: run the complete stack with Docker

From the repository root in PowerShell:

```powershell
Copy-Item .env.example .env
# Optional: edit the local-only database name/user/password in .env.
docker compose up --build -d
```

The `migrate` service applies Alembic migrations before the API, dispatcher and worker start. The frontend is served by Nginx and proxies API requests to the backend.

Open:

- Dashboard: <http://localhost:8080>
- API docs: <http://localhost:8000/docs>
- Liveness: <http://localhost:8000/health>
- Readiness (PostgreSQL + Redis): <http://localhost:8000/ready>

View service state and logs:

```powershell
docker compose ps
docker compose logs -f api dispatcher worker
```

Scale to multiple independent workers:

```powershell
docker compose up --scale worker=3 -d
```

Stop the stack:

```powershell
docker compose down
```

To delete local database and Redis data volumes as well (destructive):

```powershell
docker compose down -v
```

## Run services individually on Windows

Start the infrastructure first:

```powershell
Copy-Item .env.example .env
docker compose up -d postgres redis
```

Prepare the backend:

```powershell
cd backend
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
Copy-Item .env.example .env
```

Run the migration and API (keep this terminal open):

```powershell
alembic upgrade head
uvicorn app.main:app --reload
```

In separate terminals, activate the same virtual environment and run:

```powershell
# Outbox dispatcher
python -m app.queue.dispatcher
```

```powershell
# Independent worker
python -m app.workers.runner
```

For more workers, start another terminal and run another worker process. The default worker identifier includes hostname and process ID to distinguish local processes.

Run the frontend in another terminal:

```powershell
cd frontend
npm install
npm run dev
```

Vite serves the dashboard at <http://localhost:5173> and proxies API requests to `http://localhost:8000`.

## Example task submission

Create an addition task:

```powershell
$body = @{ task_type = "demo.add"; payload = @{ a = 24; b = 18 }; max_attempts = 3 } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri http://localhost:8000/api/v1/tasks -ContentType "application/json" -Body $body
```

The API returns `202 Accepted` with a task in `PENDING` state. The dispatcher publishes the outbox message, a worker claims it, and the task eventually reaches `COMPLETED` with a result of `42`.

To demonstrate a retry that eventually succeeds, submit `demo.fail_once` with an empty payload and `max_attempts` set to 3. The first attempt fails in a controlled way; the retry succeeds. Use `demo.fail` to demonstrate a terminal failure after the configured attempts.

## API endpoints

| Method | Endpoint | Description |
|---|---|---|
| GET | `/health` | API process liveness only |
| GET | `/ready` | PostgreSQL and Redis dependency readiness |
| POST | `/api/v1/tasks` | Persist and enqueue a task |
| GET | `/api/v1/tasks` | List tasks with pagination and filters |
| GET | `/api/v1/tasks/{task_id}` | Retrieve task details |
| POST | `/api/v1/tasks/{task_id}/cancel` | Request cancellation |
| GET | `/api/v1/tasks/{task_id}/attempts` | Retrieve execution attempt history |
| GET | `/api/v1/stats` | Database-backed task and active-worker counts |
| GET | `/api/v1/workers` | Worker registry with heartbeat-derived status |

Interactive API documentation is available at `/docs` when the API is running.

## Task lifecycle

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> RUNNING
    RUNNING --> COMPLETED
    RUNNING --> RETRYING: attempt failed, retries remain
    RETRYING --> RUNNING
    RUNNING --> FAILED: max attempts reached
    PENDING --> CANCELLED
    RETRYING --> CANCELLED
    RUNNING --> CANCELLED: cancellation requested
```

`RUNNING` tasks receive a lease deadline. If a worker disappears and the lease expires, another worker's recovery loop can move the task to `RETRYING` and write a new outbox message, or mark it `FAILED` if attempts are exhausted. Redis consumer-group pending entries are also reclaimed using `XAUTOCLAIM` after the configured worker lease interval.

Cancellation is cooperative: it updates task state, but it does not forcibly terminate an in-progress Python handler. A handler already executing may finish its local work before the worker observes the cancellation state and refrains from persisting a completed result.

## Tests and build

Backend unit/API tests use an isolated in-memory SQLite database and do not require Docker, PostgreSQL or Redis:

```powershell
cd backend
python -m pytest -q
```

The tests cover health, task creation and outbox persistence, retrieval, validation, pagination, cancellation, stats and deterministic handlers. Infrastructure-specific behaviour such as Redis consumer groups, PostgreSQL locking, migrations against a live server and worker crash recovery should additionally be integration-tested with the Docker stack; those checks are not replaced by SQLite tests.

Frontend production build:

```powershell
cd frontend
npm install
npm run build
```

## Configuration and security notes

- `.env.example` contains local development defaults only. Copy it to `.env` for Compose and to `backend/.env` for direct backend execution.
- Never commit `.env` or production credentials.
- The included Compose password is for local development only and must be replaced for any non-local deployment.
- This MVP has no user authentication, authorization, rate limiting or tenant isolation. Do not expose it publicly as-is.
- Task types are allowlisted. The system does not execute arbitrary user code or shell commands.
- `demo.delay` is capped at 10 seconds to keep demonstrations bounded.
- Metrics are derived from persisted task and worker records; there are no fabricated sample counters.

## Known limitations and future work

- Add authentication/authorization before any shared or internet-facing deployment.
- Add worker-side cooperative cancellation checkpoints for longer-running handlers.
- Expand integration tests for PostgreSQL, Redis, outbox failure windows, pending-entry reclaim and simultaneous workers.
- Add structured log correlation IDs and metrics export.
- Consider retention policies for task payloads and attempt history.
- Add pagination controls beyond the dashboard's first 40 task rows.
- Evaluate transaction isolation, outbox dispatch concurrency and poison-message handling under load.

See `docs/architecture.md`, `docs/api.md`, `docs/operations.md`, `docs/demo.md` and `docs/verification.md` for additional detail and the exact verification status of this archive.


## Windows one-click launcher

For Windows 11 with Docker Desktop installed, double-click `Start-FLOWGRID.bat` in the project root. The launcher will start Docker Desktop if needed, create `.env` from `.env.example` only when `.env` does not already exist, validate Compose, build and start the stack, wait for API/PostgreSQL/Redis readiness, submit a small `demo.add` task, and open the dashboard. It does not delete Docker volumes or overwrite an existing `.env`.

To stop the services while preserving database and Redis data, double-click `Stop-FLOWGRID.bat`.

### Local database/cache networking

PostgreSQL (5432) and Redis (6379) are intentionally not published to Windows host ports. The API, dispatcher, workers, and migration container access them over Docker Compose's private network. This avoids conflicts with locally installed PostgreSQL/Redis services and does not affect dashboard/API access.
