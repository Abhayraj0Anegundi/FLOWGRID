# FLOWGRID architecture notes

How the current implementation behaves. For an overview and diagram, see the [README](../README.md#architecture); for what it does not handle, see [Limitations](../README.md#limitations).

Timings below are the defaults used by Docker Compose: a 60-second lease, a 10-second heartbeat and a 3-second retry base.

## Components

| Component | Responsibility | Code |
|---|---|---|
| React dashboard | Submits tasks and polls the API for tasks, workers and health | [`frontend/src/`](../frontend/src/) |
| FastAPI | Validates requests, writes tasks, handles cancellation, serves reads | [`api/routes/`](../backend/app/api/routes/), [`services/tasks.py`](../backend/app/services/tasks.py) |
| PostgreSQL | Authoritative store for tasks, attempts, workers and the outbox | [`models/`](../backend/app/models/) |
| Dispatcher | Publishes due outbox records to a Redis Stream | [`queue/dispatcher.py`](../backend/app/queue/dispatcher.py) |
| Redis Streams | Carries task IDs to the `flowgrid-workers` consumer group | |
| Worker | Claims, executes and records tasks; runs lease recovery | [`workers/runner.py`](../backend/app/workers/runner.py) |
| Task heartbeat | A thread inside the worker that renews the lease of the running task | [`workers/heartbeat.py`](../backend/app/workers/heartbeat.py) |

## Execution flow

1. `POST /api/v1/tasks` inserts a `PENDING` task and an outbox record, and returns `202 Accepted`.
2. The dispatcher publishes the record to the stream.
3. A worker reads the message and claims the task in PostgreSQL.
4. The worker runs the handler while the heartbeat renews the lease.
5. The worker saves the outcome, stops the heartbeat and acknowledges the message.

## Transactional outbox

The API commits the task row and its outbox record in one transaction, so a saved task always has a recorded intent to dispatch it. Retries use the same mechanism: the new outbox record is committed together with the `RETRYING` status.

About once a second, the dispatcher selects up to 50 records that are unpublished and due (`available_at` has passed), locking them with `FOR UPDATE SKIP LOCKED`. For each, it calls `XADD` with the task ID and outbox ID, then sets `published_at`, and commits the batch. If `XADD` fails, the record stays unpublished, the error is stored on it, and a later pass tries again.

Because `XADD` happens before the commit, a crash between the two publishes the same record again. Delivery is therefore at-least-once.

## Claiming a task

Each worker reads one new message at a time from the consumer group. To claim the task it names, the worker runs:

```sql
SELECT ... FROM tasks
WHERE id = :task_id AND status IN ('PENDING', 'RETRYING')
FOR UPDATE SKIP LOCKED
```

- **Row returned:** in one transaction the task becomes `RUNNING`, its attempt count increases, a lease deadline is set and an attempt row is inserted.
- **No row, because the task is running or finished:** the message is a duplicate or out of date, and is acknowledged.
- **No row, but the task is `PENDING` or `RETRYING`:** another transaction holds the lock. The message is left unacknowledged so it can be redelivered.

A `RETRYING` task has one more check, described under [Retry scheduling](#retry-scheduling).

The row lock is released when the claim commits. No lock is held while the handler runs.

## Heartbeats and leases

While a handler runs, the heartbeat thread does the following every 10 seconds:

1. Extends the lease with a conditional `UPDATE` that matches only if the task is still `RUNNING`, on the same attempt number, and that attempt is still `RUNNING` under this worker.
2. Updates the worker's last-seen time.
3. If the lease was extended, calls `XCLAIM` to reset the message's idle time, so other workers do not reclaim it.

If the update matches nothing, the worker no longer owns the task and the heartbeat stops. A failed renewal, for example when the database is unreachable, is logged and tried again at the next interval.

The dashboard shows a worker as online if it was seen within the last three heartbeat intervals (30 seconds). The `workers` table is only a registry; it plays no part in deciding who owns a task.

## Retry scheduling

When a handler raises and attempts remain, the worker marks the attempt `FAILED`, sets the task to `RETRYING` and inserts an outbox record due after `min(60, 3 × 2^(attempt − 1))` seconds: 3, 6, 12, then 24. The attempt limit, `max_attempts`, is set when a task is created: the API accepts 1 to 5 and defaults to 3. When no attempts remain, the task becomes `FAILED`.

The dispatcher does not publish the record before it is due. That alone is not enough, because an older message for the same task can still arrive. So before claiming a `RETRYING` task, the worker checks, using the database clock, for an outbox record of that task whose due time is still in the future. If there is one, the task is not claimed:

- A message other than that scheduled retry is out of date and is acknowledged.
- The scheduled retry's own message, arriving early, is left unacknowledged and redelivered later.

## Recovery after a worker disappears

Two separate mechanisms are involved.

**Messages.** Redis keeps a delivered message pending until it is acknowledged. Before reading new messages, each worker uses `XAUTOCLAIM` to take over up to 10 messages that have been idle for at least the lease duration. This covers a worker that died after reading a message but before claiming the task. A reclaimed message goes through the same claim rules as a new one.

**Tasks.** A reclaimed message cannot restart a task that is still marked `RUNNING`; lease recovery does that. About every 30 seconds, when it is not busy with a task, each worker locks (`FOR UPDATE`, in task ID order so that two workers cannot deadlock) the `RUNNING` tasks whose lease has expired. For each, in one transaction:

- the current attempt is marked `FAILED` with "Worker lease expired before task completion.";
- the task becomes `RETRYING` with a delayed outbox record, or `FAILED` if no attempts remain.

If a heartbeat and recovery reach the same task together, the row lock makes one wait. PostgreSQL then re-checks its condition against the committed row: a renewed lease is not recovered, and a recovered task is not renewed.

## Dispatcher monitoring

The dispatcher writes a heartbeat to the `service_heartbeats` table every 5 seconds (`DISPATCHER_HEARTBEAT_SECONDS`; 0 turns monitoring off). It does so only after a successful pass over the outbox and a successful Redis ping, so a dispatcher that is running but cannot do its job stops reporting.

The API calls it healthy while the latest heartbeat is at most three intervals old (15 seconds). A crashed or stuck dispatcher therefore shows as unhealthy within about 15 seconds. On a normal shutdown (`SIGTERM`) it finishes its batch and records that it stopped, which shows immediately. On startup it marks any earlier heartbeat as stopped until its own first one succeeds.

## Infrastructure outages

- **PostgreSQL unavailable.** The API stays up, `/ready` returns 503, and workers and the dispatcher log the error and retry.
- **Redis unavailable or unresponsive.** Redis calls time out (3 seconds to connect, 10 to respond). Tasks are still accepted and wait in the outbox until the dispatcher can publish them.
- **API container recreated.** The dashboard's Nginx proxy looks the API up again, so it follows the new address.

## Saving an outcome, and stale workers

When a handler returns or raises, the worker locks the task row, re-reads the task and its attempt, and decides:

| State found | Effect |
|---|---|
| Task `RUNNING` on this attempt number | The outcome is saved: `COMPLETED`, or `RETRYING`/`FAILED` after an error |
| Task `CANCELLED` | The outcome is discarded. The attempt is marked `CANCELLED`, unless lease recovery already marked it `FAILED` |
| Anything else (the worker is stale) | The outcome is discarded. The attempt is marked `SUPERSEDED` only if it is still `RUNNING` |

A stale worker therefore cannot overwrite the task or a newer attempt. This protects the database, not the outside world: whatever its handler did has still happened.

## Cancellation

`POST /api/v1/tasks/{task_id}/cancel` locks the task row and re-reads it. If the task is `PENDING`, `RETRYING` or `RUNNING`, then in the same transaction it:

- marks the task `CANCELLED`, sets its completion time and clears the lease;
- marks any `RUNNING` attempt `CANCELLED`.

A finished task is returned unchanged.

Claiming, saving an outcome, lease recovery and cancellation all lock the task row before changing it, so they happen one at a time:

- If cancellation commits first, the worker sees `CANCELLED` and discards its outcome.
- If the worker commits a final outcome first, cancellation returns the finished task.
- If the worker commits a failure that schedules a retry first, cancellation then cancels the task, and the retry never runs.

Cancellation changes only database state. It does not interrupt a running handler.
