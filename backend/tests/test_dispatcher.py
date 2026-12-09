from uuid import UUID, uuid4

from app.models import OutboxMessage, Task
from app.queue.dispatcher import dispatch_batch


class FakeStreamRedis:
    def __init__(self, fail=False):
        self.records = []
        self.fail = fail

    def xadd(self, stream, fields):
        if self.fail:
            raise ConnectionError("simulated Redis outage")
        self.records.append((stream, fields))
        return "1-0"


def test_dispatcher_publishes_outbox_and_marks_it(db_session_factory):
    task_id = uuid4()
    redis = FakeStreamRedis()
    with db_session_factory() as session:
        session.add(Task(id=task_id, task_type="demo.echo", payload={"v": 1}))
        session.flush()
        message = OutboxMessage(task_id=task_id, payload={"task_id": str(task_id)})
        session.add(message)
        session.commit()
        assert dispatch_batch(session, redis) == 1
        session.refresh(message)
        assert message.published_at is not None
        assert message.publish_attempts == 1
        assert len(redis.records) == 1
        stream, fields = redis.records[0]
        assert stream == "flowgrid:tasks"
        assert UUID(fields["task_id"]) == task_id


def test_dispatcher_keeps_outbox_for_retry_on_redis_error(db_session_factory):
    task_id = uuid4()
    redis = FakeStreamRedis(fail=True)
    with db_session_factory() as session:
        session.add(Task(id=task_id, task_type="demo.echo", payload={}))
        session.flush()
        message = OutboxMessage(task_id=task_id, payload={"task_id": str(task_id)})
        session.add(message)
        session.commit()
        assert dispatch_batch(session, redis) == 0
        session.refresh(message)
        assert message.published_at is None
        assert message.publish_attempts == 1
        assert "simulated Redis outage" in message.last_error
