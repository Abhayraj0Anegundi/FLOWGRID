# Demonstration (about 5 minutes)

Commands are for PowerShell, from the repository root. You need Docker Desktop.

## Before you start

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose up --build -d --scale worker=3
docker compose ps
```

`migrate` should show as exited and every other service as running. Open <http://localhost:8081>.

The first build downloads images and takes a few minutes, so do it ahead of time.

## 1. A task succeeds (1 minute)

Click **New task**, choose `demo.add`, enter `{"a": 24, "b": 18}` and submit.

**Observe:** the task appears and becomes **Completed** within a few seconds. Click it: the result has `"sum": 42`, with one attempt and the worker that ran it.

**Say:** the API saved the task and an outbox record in one transaction; the dispatcher published it to a Redis Stream; one of three workers claimed it with a row lock.

## 2. A task fails, then succeeds on retry (1 minute)

Submit `demo.fail_once` with `{}`.

**Observe:** it may briefly show **Retrying**, and is **Completed** after about 5 seconds. In its details, attempt 1 is **Failed** with its error and attempt 2 is **Completed**.

**Say:** the retry is a new outbox record that is not due until the backoff has passed.

## 3. A task fails for good (30 seconds)

Submit `demo.fail` with `{}` and leave the maximum at 3 attempts.

**Observe:** after about 10 seconds it is **Failed** with `3 / 3` attempts. The delays were 3 and then 6 seconds.

## 4. Work is spread across workers (30 seconds)

```powershell
1..9 | ForEach-Object {
  Invoke-RestMethod -Method Post -Uri http://localhost:8000/api/v1/tasks -ContentType "application/json" -Body '{"task_type":"demo.delay","payload":{"seconds":8}}' | Out-Null
}
```

**Observe:** on the **Workers** page, three workers each show a task as executing while the others wait as **Queued**.

## 5. A worker dies mid-task (2 minutes)

Wait for the tasks from step 4 to finish, then run:

```powershell
docker compose up -d --scale worker=1
Start-Sleep -Seconds 10
Invoke-RestMethod -Method Post -Uri http://localhost:8000/api/v1/tasks -ContentType "application/json" -Body '{"task_type":"demo.delay","payload":{"seconds":10}}' | Out-Null
Start-Sleep -Seconds 3
docker compose kill worker
docker compose up -d worker
```

**Observe:** the task stays **Running** even though its worker is gone. After 60 to 90 seconds, the new worker finds the expired lease: attempt 1 becomes **Failed** with "Worker lease expired before task completion", and attempt 2 completes.

**Say (while waiting):** the database cannot tell a slow worker from a dead one, so a live worker keeps renewing a 60-second lease and a dead one cannot.

## 6. Explain the guarantees

- PostgreSQL is the source of truth. Redis only carries task IDs.
- The outbox means a crash between saving and queueing cannot lose a task.
- Delivery is **at-least-once, not exactly-once**. A handler can run twice, so external side effects need to be idempotent. Row locks stop two attempts from both writing a result.
- Known gaps: no handler timeout, no dispatcher health check, no authentication. See [Limitations](../README.md#limitations).

## Afterwards

```powershell
docker compose down
```
