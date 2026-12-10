# Deploying to Render

There are two Render Blueprints in the repository. Both run the same code, with a real PostgreSQL database, a Redis-compatible queue, the dispatcher, workers and the dashboard.

| | `render.yaml` (free) | `render.paid.yaml` (paid) |
|---|---|---|
| Cost per month | US$0 | about US$44 |
| API, dispatcher, workers | separate processes in **one** web service | **one service each** |
| Workers | 2 | 2 instances, can be raised |
| Sleeps when idle | yes, after 15 minutes | no |
| Database kept | **expires 30 days after creation** | yes |
| Queue survives a restart | no | yes |

## Services and cost

Prices are from [Render's pricing page](https://render.com/pricing), checked on 11 December 2026. Check them again before paying for anything.

### Free

| Service | Type | Cost |
|---|---|---|
| `flowgrid-demo` | Static site (the dashboard) | free |
| `flowgrid-demo-api` | Web service running the API, dispatcher and 2 workers | free |
| `flowgrid-demo-db` | PostgreSQL 16 | free |
| `flowgrid-demo-redis` | Key Value (Valkey 8) | free |

Free plan [limits](https://render.com/docs/free) that matter here:

- The web service **sleeps after 15 minutes without traffic**, and the next visit takes about a minute to wake it. The dispatcher and workers sleep with it. An open dashboard keeps it awake.
- 750 instance hours per workspace per month, enough for one service running continuously.
- The database has 1 GB, no backups, and **expires 30 days after it is created**. After a further 14 days Render deletes it. Each workspace gets one free database.
- Key Value has 25 MB and 50 connections, and **keeps nothing across a restart**. A task that was queued but not yet picked up at that moment stays "Queued".
- 5 GB of bandwidth per month.
- No shell access, so a single process cannot be stopped by hand.

Render does not offer free background workers, which is why the processes share a service.

### Paid

| Service | Type | Plan | US$ per month |
|---|---|---|---|
| `flowgrid-demo` | Static site | free | 0 |
| `flowgrid-demo-api` | Web service | `0.5c-512mb` | 7.00 |
| `flowgrid-demo-dispatcher` | Background worker | `0.5c-512mb` | 7.00 |
| `flowgrid-demo-worker` | Background worker, 2 instances | `0.5c-512mb` | 14.00 |
| `flowgrid-demo-db` | PostgreSQL, 1 GB disk | `0.1c-256mb` | 6.30 |
| `flowgrid-demo-redis` | Key Value | `256mb` | 10.00 |
| **Total** | | | **44.30** |

With one worker instance (`numInstances: 1`) the total is US$37.30.

## Deploy

You need a [Render account](https://dashboard.render.com/register) connected to GitHub.

1. In the Render dashboard, choose **New > Blueprint**.
2. Connect the `FLOWGRID` repository and select the `main` branch.
3. Leave **Blueprint Path** as `render.yaml` for the free version, or enter `render.paid.yaml`.
4. Review the list of services and their prices, then choose **Deploy Blueprint**.

Render creates the database and Key Value instance first and passes their private addresses to the other services. Database migrations run automatically: before each API deploy (paid), or when the web service starts (free). If the dispatcher or a worker starts before the tables exist, it retries until they do.

Later pushes to `main` deploy automatically once GitHub Actions passes.

### If Render changes a name

The blueprints assume these addresses:

- Dashboard: `https://flowgrid-demo.onrender.com`
- API: `https://flowgrid-demo-api.onrender.com`

If a name is taken, Render adds a suffix to the address. Then update `CORS_ORIGINS` on the API service to the dashboard's real address, and `VITE_API_BASE_URL` on the static site to the API's real address, and redeploy both. The static site must be rebuilt, because the API address is compiled into it.

## Configuration

The database and queue addresses are filled in by Render and never appear in the repository.

| Variable | Set on | Value | Purpose |
|---|---|---|---|
| `DATABASE_URL` | backend | from the database | `postgresql://` URLs are accepted |
| `REDIS_URL` | backend | from Key Value | |
| `ENVIRONMENT` | backend | `production` | Shown on the health page |
| `CORS_ORIGINS` | API | the dashboard address | Only this site may call the API from a browser |
| `SUBMIT_LIMIT_PER_MINUTE` | API | `60` | Task submissions accepted per minute, all visitors together |
| `WORKER_COUNT` | API (free only) | `2` | Worker processes inside the web service |
| `PORT` | API | `8000` | |
| `VITE_API_BASE_URL` | static site | the API address | Public; compiled into the dashboard |

## Check a deployment

- `https://flowgrid-demo-api.onrender.com/ready` should report `postgres` and `redis` as `ok`.
- `https://flowgrid-demo-api.onrender.com/api/v1/dispatcher` should report `healthy`.
- In the dashboard, **Execution health** should show 4 of 4 checks passing, and a `demo.add` task should complete.

## What a public deployment exposes

The API has **no authentication**. Anyone who finds it can submit, read and cancel tasks, including other visitors' tasks. What limits the damage:

- Only the built-in demo task types run; no user code is executed.
- Payloads are limited to 32 KB, and submissions to 60 per minute.
- The database and queue accept connections only from inside Render's private network.

Do not put anything private in a task payload. A flood of submissions can use up the rate limit for everyone, and nothing deletes old tasks, so the database would eventually fill.
