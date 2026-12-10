from datetime import datetime

from sqlalchemy import DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from app.db.session import Base


class ServiceHeartbeat(Base):
    """Latest sign of life from a background service. One row per service."""

    __tablename__ = "service_heartbeats"

    service_name: Mapped[str] = mapped_column(String(50), primary_key=True)
    last_heartbeat_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    # Set when the service shuts down (or restarts), cleared by its next heartbeat.
    stopped_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
