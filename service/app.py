"""Tailnet-facing wake service.

Fronts the ESP32 so the device itself never touches the tailnet. Owns
authentication, rate limiting, error translation, and logging.
"""

import logging
import os
import secrets
import time
from collections import deque
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI, Header, Request
from fastapi.responses import JSONResponse

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
)
logger = logging.getLogger("wake")


class Settings:
    """Configuration from the environment. Fails fast on missing secrets."""

    def __init__(self) -> None:
        self.api_key = _require("WAKE_API_KEY")
        self.device_key = _require("WAKE_DEVICE_KEY")
        self.device_url = os.environ.get("WAKE_DEVICE_URL", "http://192.168.1.50").rstrip("/")
        self.device_timeout = float(os.environ.get("WAKE_DEVICE_TIMEOUT", "5.0"))
        self.rate_limit = int(os.environ.get("WAKE_RATE_LIMIT", "6"))
        self.rate_window = float(os.environ.get("WAKE_RATE_WINDOW", "60"))


def _require(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"{name} is not set")
    return value


class RateLimiter:
    """Fixed-window counter, keyed per API key."""

    def __init__(self, limit: int, window: float) -> None:
        self.limit = limit
        self.window = window
        self._hits: dict[str, deque[float]] = {}

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        hits = self._hits.setdefault(key, deque())
        while hits and now - hits[0] > self.window:
            hits.popleft()
        if len(hits) >= self.limit:
            return False
        hits.append(now)
        return True

    def reset(self) -> None:
        self._hits.clear()


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = Settings()
    app.state.settings = settings
    app.state.limiter = RateLimiter(settings.rate_limit, settings.rate_window)
    app.state.client = httpx.AsyncClient(timeout=settings.device_timeout)
    logger.info("wake service up, device=%s", settings.device_url)
    try:
        yield
    finally:
        await app.state.client.aclose()


app = FastAPI(title="wake-up-by-esp32", lifespan=lifespan)


def _authorized(request: Request, api_key: str | None) -> bool:
    if not api_key:
        return False
    # Constant-time so a wrong key cannot be recovered by timing responses.
    return secrets.compare_digest(api_key, request.app.state.settings.api_key)


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": code, "message": message})


@app.post("/wake-up")
async def wake_up(request: Request, x_api_key: str | None = Header(default=None)):
    if not _authorized(request, x_api_key):
        logger.warning("wake rejected: invalid api key")
        return _error(401, "unauthorized", "Missing or invalid API key.")

    if not request.app.state.limiter.allow(x_api_key):
        logger.warning("wake rejected: rate limited")
        return _error(429, "rate_limited", "Too many wake requests. Try again shortly.")

    settings = request.app.state.settings
    client: httpx.AsyncClient = request.app.state.client

    try:
        response = await client.post(
            f"{settings.device_url}/trigger",
            headers={"X-Device-Key": settings.device_key},
        )
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout) as exc:
        logger.error("wake failed at device hop: unreachable (%s)", type(exc).__name__)
        return _error(502, "device_unreachable", "The ESP32 did not respond.")
    except httpx.HTTPError as exc:
        logger.error("wake failed at device hop: %s", type(exc).__name__)
        return _error(502, "device_error", "The ESP32 request failed.")

    if response.status_code == 401:
        logger.error("wake failed at device hop: device key mismatch")
        return _error(
            502,
            "device_key_mismatch",
            "The ESP32 rejected the device key. Service and firmware are out of sync.",
        )

    if response.status_code == 503:
        logger.error("wake failed at device hop: BLE link down")
        return _error(
            503,
            "ble_link_down",
            "The ESP32 has no Bluetooth connection to the MacBook.",
        )

    if response.status_code != 200:
        logger.error("wake failed at device hop: unexpected status %s", response.status_code)
        return _error(502, "device_error", "The ESP32 returned an unexpected response.")

    logger.info("wake ok: keypress sent")
    # Deliberately does not claim the Mac woke — neither hop can observe that.
    return {"result": "keypress_sent", "detail": "Keypress sent to the paired Mac."}


@app.get("/status")
async def status(request: Request, x_api_key: str | None = Header(default=None)):
    if not _authorized(request, x_api_key):
        return _error(401, "unauthorized", "Missing or invalid API key.")

    settings = request.app.state.settings
    client: httpx.AsyncClient = request.app.state.client

    try:
        response = await client.get(f"{settings.device_url}/status")
    except httpx.HTTPError:
        logger.error("status failed at device hop: unreachable")
        return _error(502, "device_unreachable", "The ESP32 did not respond.")

    if response.status_code != 200:
        return _error(502, "device_error", "The ESP32 returned an unexpected response.")

    return {"device": response.json()}
