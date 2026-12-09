# FLOWGRID architecture notes

## Responsibilities

- **FastAPI:** validates task submission, writes task state and dispatch intent together, exposes read/control APIs.
- **PostgreSQL:** authoritative source for tasks, execution attempts, workers and the outbox.
- **Outbox dispatcher:** reads unpublished, available outbox rows and adds messages to a Redis Stream.
- **Redis Streams:** transports task IDs to a consumer group.
- **Worker:** atomically claims eligible tasks in PostgreSQL, executes an allowlisted handler and records an attempt/result.
- **React dashboard:** reads persisted task/worker information from API endpoints and submits tasks.

## Delivery semantics

The dispatcher executes `XADD` before committing `published_at`. A process failure between those operations can create duplicate stream entries. Worker claiming uses a conditional update from `PENDING`/`RETRYING` to `RUNNING`; only one transaction wins. Duplicate messages that cannot claim the task are acknowledged. This design aims for at-least-once message delivery with database-mediated duplicate claim protection, not exactly-once side effects.

A worker lease is written when a task is claimed. A recovery loop requeues expired running tasks when attempts remain. Redis pending entries are reclaimed via `XAUTOCLAIM`. The task handlers are local deterministic demonstrations; an external side-effecting handler would need a handler-specific idempotency key and explicit recovery design.

## Retry model

A failed attempt is recorded in `task_attempts`. If `attempts < max_attempts`, the task becomes `RETRYING` and a delayed outbox row is created. Delay grows exponentially from `RETRY_BASE_SECONDS`, capped at 60 seconds. Once the maximum is reached, the task becomes `FAILED`.

## Concurrency

Run multiple worker processes/containers to process tasks independently. Database conditional updates protect task claims. The `workers` table is a heartbeat registry, not a consensus/leadership system. Worker online status is derived from the last heartbeat being within three configured heartbeat intervals.

Attempt history is append-oriented. The current task attempt is committed in the same PostgreSQL transaction as the transition to `RUNNING`. If lease recovery supersedes an in-flight attempt, it records that attempt as failed due to lease expiry. A still-running old process cannot overwrite a newer attempt's result; its record is marked `SUPERSEDED` only if lease recovery has not already finalised it.
