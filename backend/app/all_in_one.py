"""Run migrations, then the API, dispatcher and workers in one container.

For hosting that offers a single free web service and no free background workers.
Each part is still a separate process, using PostgreSQL and Redis exactly as it
does under Docker Compose.
"""
import logging
import os
import signal
import subprocess
import sys
import threading
import time

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("flowgrid.all_in_one")

# Platforms usually allow 30 seconds between SIGTERM and SIGKILL.
SHUTDOWN_SECONDS = 20


def service_commands(worker_count: int, port: str) -> dict[str, list[str]]:
    python = sys.executable
    commands = {
        "api": [python, "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", port],
        "dispatcher": [python, "-m", "app.queue.dispatcher"],
    }
    for number in range(1, worker_count + 1):
        commands[f"worker-{number}"] = [python, "-m", "app.workers.runner"]
    return commands


def supervise(commands: dict[str, list[str]], stop: threading.Event, check_seconds: float = 2.0) -> None:
    """Keep every process running until asked to stop, then stop them all."""
    processes = {name: subprocess.Popen(command) for name, command in commands.items()}
    try:
        while not stop.wait(check_seconds):
            for name, process in processes.items():
                if process.poll() is not None and not stop.is_set():
                    logger.error("%s exited with code %s; restarting it", name, process.returncode)
                    processes[name] = subprocess.Popen(commands[name])
    finally:
        for process in processes.values():
            if process.poll() is None:
                process.terminate()
        deadline = time.monotonic() + SHUTDOWN_SECONDS
        for name, process in processes.items():
            try:
                process.wait(timeout=max(0.0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                logger.warning("%s did not stop in time; killing it", name)
                process.kill()
                process.wait()


def main() -> None:
    worker_count = int(os.environ.get("WORKER_COUNT", "2"))
    port = os.environ.get("PORT", "8000")

    subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], check=True)

    stop = threading.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: stop.set())

    logger.info("Starting the API, the dispatcher and %s worker(s)", worker_count)
    supervise(service_commands(worker_count, port), stop)


if __name__ == "__main__":
    main()
