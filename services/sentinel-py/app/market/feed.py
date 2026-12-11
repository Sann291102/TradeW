"""Candle fetcher — the Dhan live-feed bridge (services/market-data's
live-feed-server.ts, default port 4600).

REAL data only. When the bridge returns no candles, or `source != 'dhan'`,
this raises MarketDataUnavailableError rather than returning something
plausible. That mirrors the deliberate choice in
services/sentinel/src/market-data/candle-market-data.provider.ts: a watcher
that emits "your strategy conditions are met" off fabricated candles is
worse than one that says it is disconnected.
"""

import os
from dataclasses import dataclass
from datetime import datetime, timezone

import time

import httpx

from app.core import telemetry

# Registry id of this link (packages/ai-core/src/registry/connections.ts).
_EDGE = "sentinel-py->live-feed:candles"
# Names this service to the bridge's per-consumer distribution counters.
_CALLER = {"x-tradew-caller": "sentinel-py"}


class MarketDataUnavailableError(Exception):
    def __init__(self, what: str, symbol: str | None = None):
        super().__init__(
            f"No real market data available{f' for {symbol}' if symbol else ''} ({what}). "
            "The Dhan live-feed bridge is unreachable or returned nothing. "
            "Sentinel does not substitute simulated data."
        )


@dataclass(frozen=True)
class Candle:
    timestamp: datetime
    open: float
    high: float
    low: float
    close: float
    volume: float
    open_interest: float | None = None


def _observe(started: float, status_code: int | None, error: str | None = None) -> None:
    """Record the call against the registry connection. Never raises."""
    latency_ms = (time.monotonic() - started) * 1000
    if status_code is None:
        telemetry.record_edge(_EDGE, False, latency_ms, error)
    else:
        ok = telemetry.link_ok(status_code)
        telemetry.record_edge(_EDGE, ok, latency_ms, None if ok else f"HTTP {status_code}")


def _feed_url() -> str:
    return (os.environ.get("SENTINEL_LIVE_FEED_URL") or "http://localhost:4600").rstrip("/")


def _timeout() -> float:
    return float(os.environ.get("SENTINEL_LIVE_FEED_TIMEOUT_MS", "4000")) / 1000


def _to_candles(payload: dict, what: str, symbol: str) -> list[Candle]:
    if payload.get("source") != "dhan" or not payload.get("candles"):
        raise MarketDataUnavailableError(what, symbol)
    return [
        Candle(
            timestamp=datetime.fromtimestamp(c["timestamp"] / 1000, tz=timezone.utc),
            open=float(c["open"]),
            high=float(c["high"]),
            low=float(c["low"]),
            close=float(c["close"]),
            volume=float(c.get("volume") or 0),
            open_interest=c.get("openInterest"),
        )
        for c in payload["candles"]
    ]


async def fetch_index_candles(symbol: str, interval: str = "15m", days: int = 1) -> list[Candle]:
    """Spot/index candles — GET /candles on the bridge."""
    async with httpx.AsyncClient(timeout=_timeout(), headers=_CALLER) as client:
        started = time.monotonic()
        try:
            resp = await client.get(
                f"{_feed_url()}/candles",
                params={"symbol": symbol, "interval": interval, "days": days},
            )
            _observe(started, resp.status_code)
            resp.raise_for_status()
        except httpx.TransportError as exc:
            _observe(started, None, str(exc) or type(exc).__name__)
            raise MarketDataUnavailableError(f"{interval} candles", symbol) from exc
        except httpx.HTTPError as exc:
            raise MarketDataUnavailableError(f"{interval} candles", symbol) from exc
    return _to_candles(resp.json(), f"{interval} candles", symbol)


async def fetch_option_candles(
    symbol: str,
    expiry: str,
    strike: float,
    option_type: str,
    interval: str = "15m",
    days: int = 1,
    security_id: str | None = None,
) -> list[Candle]:
    """Strike-level candles — GET /candles/option on the bridge. This is what
    a watch on (symbol, strike, CE/PE, expiry) actually reads.

    `security_id` is the token stored on the watch when it was created. Passing
    it makes the bridge VERIFY its own resolution against it and fail on a
    mismatch, instead of silently serving a different contract's bars if the
    scrip master has been re-indexed since. Omitted for legacy rows, which
    never held a token — resolution then falls back to (symbol, expiry, strike,
    type), which is what those rows have always used.
    """
    params: dict = {
        "symbol": symbol,
        "expiry": expiry,
        "strike": strike,
        "type": option_type,
        "interval": interval,
        "days": days,
    }
    if security_id:
        params["securityId"] = security_id
    async with httpx.AsyncClient(timeout=_timeout(), headers=_CALLER) as client:
        started = time.monotonic()
        try:
            resp = await client.get(f"{_feed_url()}/candles/option", params=params)
            _observe(started, resp.status_code)
            resp.raise_for_status()
        except httpx.TransportError as exc:
            _observe(started, None, str(exc) or type(exc).__name__)
            raise MarketDataUnavailableError(f"{interval} option candles", symbol) from exc
        except httpx.HTTPError as exc:
            raise MarketDataUnavailableError(f"{interval} option candles", symbol) from exc
    return _to_candles(resp.json(), f"{interval} option candles", symbol)
