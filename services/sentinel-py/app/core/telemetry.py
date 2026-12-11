"""Heartbeats from sentinel-py to the API's telemetry ingress.

The Python port of `createForwardingSink` in `@tradew/ai-core`, reduced to
the one thing this service reports: that a unit of work (a watch sweep)
finished, and how it went. Posted to `POST /internal/telemetry/ingest`, where
the API files it under component `sentinel-py.watch-poller`.

Rules it shares with the TypeScript forwarder:

* **No default destination.** `TELEMETRY_INGEST_URL` unset means nothing is
  sent. A default of localhost:4000 would let a test or a second checkout write
  into whatever API happens to listen there.
* **It never raises and never blocks the sweep for long** (3 s timeout).
"""

from __future__ import annotations

import logging
import os
import time
import uuid

import httpx

logger = logging.getLogger("sentinel_py.telemetry")

INGEST_PATH = "/internal/telemetry/ingest"
INSTANCE_ID = f"sentinel-py-{os.getpid()}-{uuid.uuid4().hex[:8]}"
_TIMEOUT_S = 3.0
_last_warn = 0.0


def _endpoint() -> str | None:
    base = (os.environ.get("TELEMETRY_INGEST_URL") or "").strip().rstrip("/")
    return f"{base}{INGEST_PATH}" if base else None


def _token() -> str:
    return (os.environ.get("SENTINEL_PY_SERVICE_TOKEN") or "").strip()


# ── connection metrics ──────────────────────────────────────────────────────
# Outbound calls to other TradeW processes, aggregated per one-minute window
# and delivered with the next heartbeat (the sweep beats every 15 s). Same
# semantics as `recordEdge` in @tradew/ai-core: success means the other side
# answered usefully — any status below 500 except 401/403/407/408/429.

_WINDOW_MS = 60_000
_MAX_WINDOWS = 200
_LINK_FAILURES = {401, 403, 407, 408, 429}
_edges: dict[tuple[str, int], dict] = {}


def link_ok(status_code: int) -> bool:
    return status_code < 500 and status_code not in _LINK_FAILURES


def record_edge(edge_id: str, ok: bool, latency_ms: float, error: str | None = None) -> None:
    """Never raises; does nothing when telemetry is not configured."""
    try:
        if not _endpoint() or not _token():
            return
        at = int(time.time() * 1000)
        window = at - (at % _WINDOW_MS)
        key = (edge_id, window)
        w = _edges.get(key)
        if w is None:
            if len(_edges) >= _MAX_WINDOWS:
                return
            w = _edges[key] = {
                "edgeId": edge_id, "windowStart": window, "observedFrom": "out",
                "attempts": 0, "successes": 0, "failures": 0,
                "latencyMsSum": 0, "latencyMsMax": 0, "latencySamples": [],
                "lastSuccessAt": None, "lastErrorAt": None, "lastError": None, "freshnessMs": None,
            }
        ms = max(0, int(round(latency_ms)))
        w["attempts"] += 1
        w["latencyMsSum"] += ms
        w["latencyMsMax"] = max(w["latencyMsMax"], ms)
        if len(w["latencySamples"]) < 50:
            w["latencySamples"].append(ms)
        if ok:
            w["successes"] += 1
            w["lastSuccessAt"] = at
        else:
            w["failures"] += 1
            w["lastErrorAt"] = at
            w["lastError"] = (error or "failed")[:300]
    except Exception:  # noqa: BLE001
        pass


def _drain_edges() -> list[dict]:
    out = list(_edges.values())
    _edges.clear()
    return out


def build_batch(component_id: str, status: str, detail: str | None, error: str | None, meta: dict | None) -> dict:
    now_ms = int(time.time() * 1000)
    beat = {"componentId": component_id, "status": status, "kind": "cycle", "at": now_ms}
    if detail:
        beat["detail"] = detail[:300]
    if error:
        beat["error"] = error[:500]
    if meta:
        beat["meta"] = meta
    return {
        "source": "sentinel-py",
        "instanceId": INSTANCE_ID,
        "sentAt": now_ms,
        "dropped": 0,
        "heartbeats": [beat],
        "runStarts": [],
        "runEnds": [],
        "activity": [],
        "aiCalls": [],
        "edges": _drain_edges(),
    }


async def heartbeat(
    component_id: str,
    status: str,
    *,
    detail: str | None = None,
    error: str | None = None,
    meta: dict | None = None,
) -> bool:
    """Send one heartbeat. Returns whether it was delivered. Never raises."""
    global _last_warn
    endpoint = _endpoint()
    token = _token()
    if not endpoint or not token:
        return False
    try:
        async with httpx.AsyncClient(timeout=_TIMEOUT_S) as client:
            res = await client.post(
                endpoint,
                json=build_batch(component_id, status, detail, error, meta),
                headers={"x-service-token": token},
            )
        if res.status_code >= 300:
            raise RuntimeError(f"ingest answered HTTP {res.status_code}")
        return True
    except Exception as exc:  # noqa: BLE001 — telemetry must never break the sweep
        if time.time() - _last_warn > 60:
            _last_warn = time.time()
            logger.warning("telemetry heartbeat to %s failed: %s", endpoint, exc)
        return False
