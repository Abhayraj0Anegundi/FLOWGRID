from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.routes import attempts, dispatcher, health, ready, stats, tasks
from app.core.config import get_settings


async def validation_error_handler(_request: Request, exc: RequestValidationError) -> JSONResponse:
    # The default handler echoes the rejected input back. Input such as NaN cannot
    # be encoded as JSON, which would turn a 422 into a 500.
    errors = [{key: error[key] for key in ("type", "loc", "msg")} for error in exc.errors()]
    return JSONResponse(status_code=422, content={"detail": errors})


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title=settings.app_name,
        description="A distributed task execution platform with durable queueing and independent workers.",
        version="0.2.0",
        debug=settings.debug,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization"],
    )
    app.add_exception_handler(RequestValidationError, validation_error_handler)
    app.include_router(health.router)
    app.include_router(ready.router)
    app.include_router(tasks.router)
    app.include_router(attempts.router)
    app.include_router(stats.router)
    app.include_router(dispatcher.router)
    return app


app = create_app()
