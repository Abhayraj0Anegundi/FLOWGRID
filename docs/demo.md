# Suggested technical demo (3–5 minutes)

1. Start the Compose stack and open the dashboard at `http://localhost:8080`.
2. Submit a `demo.add` task with `a=24`, `b=18`. Show the pending task, then refresh until it is completed with result `42`.
3. Submit `demo.fail_once`. Open its task details and show the first failed attempt followed by a successful retry. Explain the delayed outbox record and attempt history.
4. Submit `demo.fail` with three maximum attempts. Show the task eventually reaches `FAILED` and inspect its error/attempt history.
5. Scale to two or three workers and submit several `demo.delay` tasks. Show worker registrations and current task IDs while work is running.
6. Explain that PostgreSQL is authoritative, Redis Streams transports task IDs, the transactional outbox avoids losing a dispatch intent between task persistence and publication, and delivery is at-least-once rather than exactly-once.

Only perform the multi-worker and retry portions after verifying them in the actual local environment. The dashboard displays live backend responses; it does not manufacture sample metrics.
