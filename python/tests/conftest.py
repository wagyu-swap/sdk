"""A fake API for the tests: responds from a queue and records every request. No test reaches the network."""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest

Reply = httpx.Response | Exception | Callable[[httpx.Request], httpx.Response]


def respond(body: Any, status: int = 200, headers: dict[str, str] | None = None) -> httpx.Response:
    return httpx.Response(status, json=body, headers=headers)


@dataclass
class FakeApi:
    replies: list[Reply] = field(default_factory=list)
    requests: list[httpx.Request] = field(default_factory=list)

    def queue(self, *replies: Reply) -> FakeApi:
        self.replies.extend(replies)
        return self

    def _handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if not self.replies:
            raise AssertionError(f"no response queued for {request.method} {request.url}")
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        if callable(reply) and not isinstance(reply, httpx.Response):
            return reply(request)
        return reply

    def client(self) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self._handle))

    def async_client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self._handle))

    def body(self, index: int = 0) -> Any:
        content = self.requests[index].content
        return json.loads(content) if content else None


@pytest.fixture
def api() -> FakeApi:
    return FakeApi()


@pytest.fixture
def no_sleep(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Records the waits instead of sleeping, in both clients."""
    waits: list[float] = []

    async def fake_async_sleep(seconds: float) -> None:
        waits.append(seconds)

    def fake_sleep(seconds: float) -> None:
        waits.append(seconds)

    monkeypatch.setattr("wagyu_sdk._async_client._sleep", fake_async_sleep)
    monkeypatch.setattr("wagyu_sdk._sync_client._sleep", fake_sleep)
    return waits


@pytest.fixture(autouse=True)
def clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("WAGYU_BASE_URL", "WAGYU_INTEGRATOR_KEY", "WAGYU_LOG"):
        monkeypatch.delenv(name, raising=False)
