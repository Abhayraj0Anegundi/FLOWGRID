import pytest

from app.workers.handlers import TaskExecutionError, execute_task


def test_echo_handler_returns_payload():
    assert execute_task("demo.echo", {"hello": "world"}, 1)["echo"] == {"hello": "world"}


def test_add_handler_calculates_sum():
    assert execute_task("demo.add", {"a": 4, "b": 9}, 1)["sum"] == 13


def test_add_handler_rejects_non_numeric_payload():
    with pytest.raises(TaskExecutionError):
        execute_task("demo.add", {"a": "4", "b": 9}, 1)


def test_fail_once_is_deterministic():
    with pytest.raises(TaskExecutionError):
        execute_task("demo.fail_once", {}, 1)
    assert execute_task("demo.fail_once", {}, 2)["attempt"] == 2


def test_delay_rejects_excessive_duration():
    with pytest.raises(TaskExecutionError):
        execute_task("demo.delay", {"seconds": 500}, 1)
