# Local operations

## Start

From the repository root: copy `.env.example` to `.env`, then run `docker compose up --build -d`.

## Inspect

- `docker compose ps`
- `docker compose logs -f api`
- `docker compose logs -f dispatcher`
- `docker compose logs -f worker`
- `docker compose exec redis redis-cli XINFO STREAM flowgrid:tasks`
- `docker compose exec postgres psql -U flowgrid -d flowgrid`

## Scale workers

`docker compose up --scale worker=3 -d`

Each worker derives a unique runtime ID from container hostname and process ID when `WORKER_NAME` is left at its default.

## Reset local data

`docker compose down -v` permanently deletes local PostgreSQL and Redis volumes. Use only when a full local reset is intended.

## Environment variables

The primary settings are documented in `.env.example` and `backend/.env.example`. Important worker settings include `WORKER_LEASE_SECONDS` and `RETRY_BASE_SECONDS`.

## Dispatcher health

Shown on the dashboard's Execution health and Queue topology pages, and at `GET /api/v1/dispatcher`. If it is unhealthy, check `docker compose ps dispatcher` and `docker compose logs dispatcher`. `DISPATCHER_HEARTBEAT_SECONDS` (default 5) sets the heartbeat interval.
