from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.routes import attempts, dispatcher, health, ready, stats, tasks
from app.core.config import get_settings


class RequestHardeningMiddleware:
    """Bound write-request bodies and add conservative browser security headers."""

    def __init__(self, app, max_body_bytes: int = 64 * 1024):
        self.app = app
        self.max_body_bytes = max_body_bytes

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request_headers = {
            name.lower(): value for name, value in scope.get("headers", [])
        }
        forwarded_proto = request_headers.get(b"x-forwarded-proto", b"").split(b",")[0].strip()
        secure_request = scope.get("scheme") == "https" or forwarded_proto == b"https"

        async def send_hardened(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                present = {name.lower() for name, _ in headers}
                additions = [
                    (b"x-content-type-options", b"nosniff"),
                    (b"x-frame-options", b"DENY"),
                    (b"referrer-policy", b"strict-origin-when-cross-origin"),
                    (b"permissions-policy", b"camera=(), microphone=(), geolocation=()"),
                ]
                if secure_request:
                    additions.append(
                        (b"strict-transport-security", b"max-age=31536000; includeSubDomains")
                    )
                headers.extend((name, value) for name, value in additions if name not in present)
                message = {**message, "headers": headers}
            await send(message)

        if scope.get("method") not in {"POST", "PUT", "PATCH"}:
            await self.app(scope, receive, send_hardened)
            return

        content_length = request_headers.get(b"content-length")
        if content_length:
            try:
                if int(content_length) > self.max_body_bytes:
                    response = JSONResponse(
                        status_code=413,
                        content={"detail": f"Request body must be {self.max_body_bytes} bytes or smaller"},
                    )
                    await response(scope, receive, send_hardened)
                    return
            except ValueError:
                pass

        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            if message["type"] != "http.request":
                continue
            body.extend(message.get("body", b""))
            if len(body) > self.max_body_bytes:
                response = JSONResponse(
                    status_code=413,
                    content={"detail": f"Request body must be {self.max_body_bytes} bytes or smaller"},
                )
                await response(scope, receive, send_hardened)
                return
            if not message.get("more_body", False):
                break

        sent_body = False

        async def replay_receive():
            nonlocal sent_body
            if not sent_body:
                sent_body = True
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            return await receive()

        await self.app(scope, replay_receive, send_hardened)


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
    # Add the body limiter first so CORS wraps it and applies to rejected
    # requests too. The limiter itself adds security headers to every response.
    app.add_middleware(RequestHardeningMiddleware, max_body_bytes=64 * 1024)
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
