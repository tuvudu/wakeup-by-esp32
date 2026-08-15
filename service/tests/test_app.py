"""Service tests with the ESP32 stubbed — no hardware required."""

import contextlib
import os
import sys

import httpx
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import app  # noqa: E402

API_KEY = "test-api-key"
DEVICE_KEY = "test-device-key"

BASE_ENV = {
    "WAKE_API_KEY": API_KEY,
    "WAKE_DEVICE_KEY": DEVICE_KEY,
    "WAKE_DEVICE_URL": "http://192.0.2.10",
    "WAKE_RATE_LIMIT": "6",
    "WAKE_RATE_WINDOW": "60",
}


@contextlib.contextmanager
def service(handler, **env_overrides):
    """Run the app with a stubbed device transport. Records device requests."""
    os.environ.update(BASE_ENV)
    os.environ.update(env_overrides)
    calls: list[httpx.Request] = []

    def recording_handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return handler(request)

    with TestClient(app) as client:
        app.state.client = httpx.AsyncClient(
            transport=httpx.MockTransport(recording_handler)
        )
        yield client, calls


def ok_device(request: httpx.Request) -> httpx.Response:
    if request.url.path == "/status":
        return httpx.Response(
            200,
            json={
                "wifi": {"connected": True, "ip": "192.0.2.10", "rssi": -50},
                "ble": {"bonded": True, "connected": True},
                "uptimeMs": 1000,
                "lastKeystrokeAgoMs": None,
            },
        )
    return httpx.Response(200, json={"result": "keypress_sent"})


def status_device(code: int, body: dict) -> "callable":
    return lambda request: httpx.Response(code, json=body)


def test_valid_key_triggers_device():
    with service(ok_device) as (client, calls):
        response = client.post("/wake-up", headers={"X-API-Key": API_KEY})

    assert response.status_code == 200
    assert response.json()["result"] == "keypress_sent"
    assert len(calls) == 1
    assert calls[0].url.path == "/trigger"
    assert calls[0].headers["X-Device-Key"] == DEVICE_KEY


def test_response_does_not_claim_the_mac_woke():
    with service(ok_device) as (client, _):
        body = client.post("/wake-up", headers={"X-API-Key": API_KEY}).json()

    text = " ".join(str(v) for v in body.values()).lower()
    assert "woke" not in text
    assert "awake" not in text


def test_missing_key_rejected_without_touching_device():
    with service(ok_device) as (client, calls):
        response = client.post("/wake-up")

    assert response.status_code == 401
    assert calls == []


def test_wrong_key_rejected_without_touching_device():
    with service(ok_device) as (client, calls):
        response = client.post("/wake-up", headers={"X-API-Key": "nope"})

    assert response.status_code == 401
    assert calls == []


def test_rate_limit_blocks_burst():
    with service(ok_device, WAKE_RATE_LIMIT="2") as (client, calls):
        for _ in range(2):
            assert client.post("/wake-up", headers={"X-API-Key": API_KEY}).status_code == 200
        response = client.post("/wake-up", headers={"X-API-Key": API_KEY})

    assert response.status_code == 429
    assert response.json()["error"] == "rate_limited"
    # The throttled request never reached the device.
    assert len(calls) == 2


def test_device_unreachable_maps_to_502():
    def unreachable(request):
        raise httpx.ConnectError("refused", request=request)

    with service(unreachable) as (client, _):
        response = client.post("/wake-up", headers={"X-API-Key": API_KEY})

    assert response.status_code == 502
    assert response.json()["error"] == "device_unreachable"


def test_device_key_mismatch_maps_to_502():
    with service(status_device(401, {"error": "invalid_device_key"})) as (client, _):
        response = client.post("/wake-up", headers={"X-API-Key": API_KEY})

    assert response.status_code == 502
    assert response.json()["error"] == "device_key_mismatch"


def test_ble_down_maps_to_503():
    with service(status_device(503, {"error": "ble_not_connected"})) as (client, _):
        response = client.post("/wake-up", headers={"X-API-Key": API_KEY})

    assert response.status_code == 503
    assert response.json()["error"] == "ble_link_down"


def test_unexpected_device_status_maps_to_502():
    with service(status_device(500, {"error": "boom"})) as (client, _):
        response = client.post("/wake-up", headers={"X-API-Key": API_KEY})

    assert response.status_code == 502
    assert response.json()["error"] == "device_error"


def test_status_proxies_device_health():
    with service(ok_device) as (client, _):
        response = client.get("/status", headers={"X-API-Key": API_KEY})

    assert response.status_code == 200
    assert response.json()["device"]["ble"]["bonded"] is True


def test_status_requires_api_key():
    with service(ok_device) as (client, calls):
        response = client.get("/status")

    assert response.status_code == 401
    assert calls == []


def test_secrets_never_appear_in_logs(caplog):
    with caplog.at_level("INFO"):
        with service(ok_device) as (client, _):
            client.post("/wake-up", headers={"X-API-Key": API_KEY})
            client.post("/wake-up", headers={"X-API-Key": "wrong-key"})

    logged = caplog.text
    assert API_KEY not in logged
    assert DEVICE_KEY not in logged
