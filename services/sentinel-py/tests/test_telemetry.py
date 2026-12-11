"""sentinel-py heartbeats: no default destination, the batch shape the API's
ingress validates, and never raising into the sweep."""

import asyncio

from app.core import telemetry


def test_no_destination_means_nothing_is_sent(monkeypatch):
    monkeypatch.delenv("TELEMETRY_INGEST_URL", raising=False)
    monkeypatch.setenv("SENTINEL_PY_SERVICE_TOKEN", "x" * 32)
    assert asyncio.run(telemetry.heartbeat("sentinel-py.watch-poller", "ok")) is False


def test_no_token_means_nothing_is_sent(monkeypatch):
    monkeypatch.setenv("TELEMETRY_INGEST_URL", "http://127.0.0.1:9")
    monkeypatch.delenv("SENTINEL_PY_SERVICE_TOKEN", raising=False)
    assert asyncio.run(telemetry.heartbeat("sentinel-py.watch-poller", "ok")) is False


def test_batch_matches_the_ingress_contract():
    batch = telemetry.build_batch("sentinel-py.watch-poller", "error", "d" * 400, "boom", {"evaluated": 2})
    assert batch["source"] == "sentinel-py"
    assert batch["instanceId"].startswith("sentinel-py-")
    beat = batch["heartbeats"][0]
    assert beat["componentId"] == "sentinel-py.watch-poller"
    assert beat["status"] == "error"
    assert beat["kind"] == "cycle"
    assert len(beat["detail"]) == 300
    assert beat["error"] == "boom"
    for key in ("runStarts", "runEnds", "activity", "aiCalls", "edges"):
        assert batch[key] == []


def test_unreachable_api_does_not_raise(monkeypatch):
    # Port 9 (discard) on loopback: nothing listens, the call fails fast.
    monkeypatch.setenv("TELEMETRY_INGEST_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("SENTINEL_PY_SERVICE_TOKEN", "x" * 32)
    assert asyncio.run(telemetry.heartbeat("sentinel-py.watch-poller", "ok")) is False
