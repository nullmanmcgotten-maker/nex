"""Telegram listener for the NEXUS engine (Telethon).

- Uses real events (NewMessage, MessageEdited, MessageDeleted), not 30 s
  polling. Missing history is fetched concurrently across groups on startup
  and by a periodic catch-up loop (sequential polling across 48 groups took
  over a minute per pass).
- Classifies only new calls; chatter, target-hit posts and promos never reach
  the gate or the shadow book.
- Cross-group copies of the same call are counted once (per-group scorecards
  are built from own tracked results only).
- Edits: an edited call gets a deterministic revision id (`:e<edit_ms>`); the
  prior version is superseded/retracted. A call edited into something no
  longer tradeable is retracted.
- Deletions: retract the open shadow signal so a deleted call cannot count as
  a win.
- Every tradeable call is recorded in the shadow book (Telegram starts in
  Shadow); sending goes through the Rust engine with the shared secret.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import time
from typing import Any, Awaitable, Callable, Dict, Iterable, List, Optional, Tuple

from gate import GateResult, tradeable
from parser import ParsedSignal, parse_message
from poster import (
    DEFAULT_HUB_URL,
    DEFAULT_TTL_MS,
    EngineClient,
    HubClient,
    TelegramPoster,
    build_hub_record,
    check_loopback,
    signal_id,
)
from rejects import RejectLog
from shadow import ShadowBook

DEFAULT_LOOKBACK_HOURS = 24
DEFAULT_CATCHUP_MINUTES = 5
DEFAULT_DEDUPE_HOURS = 24
DEFAULT_CONCURRENCY = 8


def _get(obj: Any, key: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def now_ms() -> int:
    return int(time.time() * 1000)


class SignalPipeline:
    def __init__(
        self,
        shadow: ShadowBook,
        poster: TelegramPoster,
        *,
        dedupe_window_ms: int = DEFAULT_DEDUPE_HOURS * 3600 * 1000,
        now_fn: Callable[[], int] = now_ms,
        hub_client: Optional[HubClient] = None,
        reject_log: Optional[RejectLog] = None,
        hub_ttl_ms: int = DEFAULT_TTL_MS,
        log: Optional[Any] = None,
    ):
        self.shadow = shadow
        self.poster = poster
        self.dedupe_window_ms = dedupe_window_ms
        self.now_fn = now_fn
        self.hub_client = hub_client
        self.reject_log = reject_log if reject_log is not None else RejectLog(None)
        self.hub_ttl_ms = hub_ttl_ms
        self.log = log or logging.getLogger("nexus.signal-bot")
        self._report_tasks: set = set()
        # (chat_id, message_id) -> {id, call, tradeable, reason, levels, revision, edit_ms}
        self.calls: Dict[Tuple[str, int], dict] = {}
        self.last_seen_ms: int = 0
        self.stats = {"processed": 0, "sent": 0, "rejected": 0, "copies": 0, "non_calls": 0, "errors": 0}

    # ---------- helpers ----------
    @staticmethod
    def _key(chat_id, message_id) -> Tuple[str, int]:
        return str(chat_id), int(message_id)

    def _set_last_seen(self, ts: Optional[int]) -> None:
        if ts and ts > self.last_seen_ms:
            self.last_seen_ms = ts

    def _save(self) -> None:
        try:
            self.shadow.save()
        except OSError:
            pass

    def _call_id(self, chat_id, message_id, edit_ms: Optional[int]) -> str:
        return signal_id(chat_id, message_id, 0, edit_ms)

    def _schedule_hub_report(self, parsed: ParsedSignal, gate: GateResult, sig_id: str) -> None:
        """Report a tradeable call to the hub without blocking the listener."""
        if self.hub_client is None or not gate.ok:
            return
        try:
            record = build_hub_record(
                parsed, gate, sig_id=sig_id, now_ms=self.now_fn(), ttl_ms=self.hub_ttl_ms
            )
        except Exception as e:  # noqa: BLE001 - alerting must never break ingestion
            self.log.warning("hub record build failed for %s: %s", sig_id, e)
            return
        try:
            task = asyncio.get_running_loop().create_task(self._send_hub_report(record))
        except RuntimeError:
            return
        self._report_tasks.add(task)
        task.add_done_callback(self._report_tasks.discard)

    async def _send_hub_report(self, record: Dict) -> None:
        for attempt in range(1, 4):
            try:
                await asyncio.to_thread(self.hub_client.report, record)
                return
            except Exception as e:  # noqa: BLE001 - retried in the background
                if attempt >= 3:
                    self.log.warning("hub report failed for %s: %s", record.get("id"), e)
                    return
                await asyncio.sleep(0.3 * attempt)

    async def flush_reports(self) -> None:
        """Wait for in-flight hub reports (used by tests and shutdown)."""
        while True:
            pending = [t for t in self._report_tasks if not t.done()]
            for t in list(self._report_tasks):
                if t.done():
                    self._report_tasks.discard(t)
            if not pending:
                return
            await asyncio.gather(*pending, return_exceptions=True)

    def _log_reject(self, parsed: ParsedSignal, gate: GateResult, reason: str, text: str, now: int, edited: bool) -> None:
        try:
            self.reject_log.add({
                "at": int(now),
                "chat_id": str(parsed.chat_id) if parsed.chat_id is not None else None,
                "message_id": parsed.message_id,
                "pair": parsed.pair,
                "side": parsed.side or gate.side,
                "reason": reason,
                "checks": list(gate.checks),
                "text": (text or "")[:500],
                "edited": bool(edited),
            })
        except Exception as e:  # noqa: BLE001 - review logging must not break ingestion
            self.log.warning("reject log write failed: %s", e)

    def _supersede_open(self, chat_id, message_id, new_id: str, reason: str, now: int) -> None:
        base = f"telegram:{chat_id}:{message_id}"
        for sig in list(self.shadow.signals.values()):
            if sig.status != "open":
                continue
            if sig.id == new_id:
                continue
            if sig.id == base or sig.id.startswith(base + ":e"):
                self.shadow.supersede(sig.id, reason, now)

    def _fingerprint_entry(self, fingerprint: str) -> Optional[dict]:
        return self.shadow.seen_fingerprints.get(fingerprint)

    def _register_fingerprint(self, fingerprint: str, chat_id, message_id, ts: int, sig_id: Optional[str]) -> None:
        if fingerprint and fingerprint not in self.shadow.seen_fingerprints:
            self.shadow.seen_fingerprints[fingerprint] = {
                "chat_id": str(chat_id),
                "message_id": int(message_id),
                "ts": int(ts),
                "signal_id": sig_id,
            }

    # ---------- message handling ----------
    async def handle_message(self, msg: Any, *, edited: bool = False) -> dict:
        self.stats["processed"] += 1
        chat_id = _get(msg, "chat_id")
        message_id = _get(msg, "message_id")
        text = _get(msg, "text", "") or ""
        posted_at = _get(msg, "posted_at")
        edited_at = _get(msg, "edited_at")
        if chat_id is None or message_id is None:
            return {"action": "ignored", "reason": "missing_ids"}
        key = self._key(chat_id, message_id)
        now = self.now_fn()
        ts = posted_at or now
        self._set_last_seen(ts)

        parsed: ParsedSignal = parse_message(
            text,
            message_id=int(message_id),
            chat_id=int(chat_id) if str(chat_id).lstrip("-").isdigit() else chat_id,  # type: ignore[arg-type]
            posted_at=posted_at,
            edited_at=edited_at if edited_at is not None else (now if edited else None),
        )
        is_call = parsed.is_call_candidate()
        prior = self.calls.get(key)
        edit_ms = (edited_at if edited_at is not None else (now if edited else None)) if edited else None

        # --- edits ---
        if edited or (prior is not None and prior.get("levels") != parsed.levels_signature()):
            if prior is None:
                # Reconstruct enough to tell whether an existing shadow call changed.
                base = f"telegram:{chat_id}:{message_id}"
                existing = [
                    s for s in self.shadow.signals.values()
                    if s.id == base or s.id.startswith(base + ":e")
                ]
                if existing and not is_call:
                    old_id = existing[-1].id
                    self.shadow.retract(old_id, "edited_to_non_call", now)
                    self.calls[key] = {"id": old_id, "call": False, "tradeable": False}
                    self._save()
                    return {"action": "retracted", "reason": "edited_to_non_call", "id": old_id}
            else:
                old_id = prior.get("id")
                if old_id:
                    if not is_call:
                        opened = [s for s in self.shadow.signals.values() if s.id == old_id and s.status == "open"]
                        for s in opened:
                            self.shadow.retract(s.id, "edited_to_non_call", now)
                        self.calls[key] = {**prior, "call": False, "tradeable": False, "levels": parsed.levels_signature()}
                        self._save()
                        return {"action": "retracted", "reason": "edited_to_non_call", "id": old_id}
                    # only treat as an edit if the tradeable content changed
                    if parsed.levels_signature() == prior.get("levels") and prior.get("call"):
                        return {"action": "ignored", "reason": "edit_same_levels", "id": old_id}

        # --- unchanged resend (same event delivered twice / restart replay) ---
        if prior is not None and prior.get("levels") == parsed.levels_signature() and not edited:
            if prior.get("id"):
                return {"action": "duplicate_resend", "id": prior["id"]}
            return {"action": "ignored", "reason": prior.get("reason", "already_processed")}

        # --- non-calls are dropped before the gate ---
        if not is_call:
            self.stats["non_calls"] += 1
            self.calls[key] = {
                "id": None,
                "call": False,
                "tradeable": False,
                "reason": "non_call",
                "levels": parsed.levels_signature(),
            }
            return {"action": "non_call", "reason": "non_call"}

        # --- cross-group copy dedupe (count once) ---
        fingerprint = parsed.fingerprint()
        existing = self._fingerprint_entry(fingerprint)
        if existing is not None:
            same_chat = str(existing.get("chat_id")) == str(chat_id)
            same_msg = int(existing.get("message_id", -1)) == int(message_id)
            recent = abs(ts - int(existing.get("ts", 0))) <= self.dedupe_window_ms
            if not same_chat and recent:
                self.stats["copies"] += 1
                self.calls[key] = {
                    "id": None,
                    "call": True,
                    "tradeable": False,
                    "reason": "duplicate_copy",
                    "levels": parsed.levels_signature(),
                }
                return {
                    "action": "duplicate_copy",
                    "of": existing.get("signal_id"),
                    "copy_chat": str(chat_id),
                    "original_chat": str(existing.get("chat_id")),
                }
            if same_chat and same_msg and prior is None and recent:
                # Restart replay of a message already processed before this process started.
                if existing.get("signal_id"):
                    self.calls[key] = {
                        "id": existing["signal_id"],
                        "call": True,
                        "tradeable": True,
                        "levels": parsed.levels_signature(),
                    }
                    return {"action": "duplicate_resend", "id": existing["signal_id"]}
                if existing.get("rejected"):
                    self.calls[key] = {
                        "id": None,
                        "call": True,
                        "tradeable": False,
                        "reason": existing.get("reason", "already_processed"),
                        "levels": parsed.levels_signature(),
                    }
                    return {"action": "rejected", "reason": existing.get("reason", "already_processed")}

        # --- edited call supersedes the earlier revision ---
        if edit_ms is not None:
            self._supersede_open(chat_id, message_id, self._call_id(chat_id, message_id, edit_ms), "superseded_by_edit", now)

        # --- gate + shadow + engine ---
        result = self.poster.submit(parsed, edit_ms=edit_ms)
        gate: GateResult = result["gate"]
        if not result["sent"]:
            reason = result.get("reason", "rejected")
            if reason == "engine_error":
                self.stats["errors"] += 1
                # The call is real and tracked in shadow; the send will be retried by catch-up
                # (same deterministic id, engine dedupes).
                sid = self._call_id(chat_id, message_id, edit_ms)
                if gate.ok:
                    self.shadow.record(
                        sid, chat_id, parsed.pair, gate.side, gate.entry_limit, gate.stop, gate.targets, now
                    )
                    self._schedule_hub_report(parsed, gate, sid)
                self._register_fingerprint(fingerprint, chat_id, message_id, ts, sid if gate.ok else None)
                self.calls[key] = {
                    "id": sid,
                    "call": True,
                    "tradeable": gate.ok,
                    "reason": "engine_error",
                    "levels": parsed.levels_signature(),
                    "edit_ms": edit_ms,
                    "pending_post": True,
                }
                self._save()
                return {"action": "engine_error", "id": sid, "error": result.get("error"), "payload": result.get("payload")}

            self.stats["rejected"] += 1
            self._log_reject(parsed, gate, reason, text, now, edited or edit_ms is not None)
            self._register_fingerprint(fingerprint, chat_id, message_id, ts, None)
            self.shadow.seen_fingerprints.get(fingerprint, {})["rejected"] = True
            self.shadow.seen_fingerprints.get(fingerprint, {})["reason"] = reason
            self.calls[key] = {
                "id": None,
                "call": True,
                "tradeable": False,
                "reason": reason,
                "levels": parsed.levels_signature(),
            }
            self._save()
            return {"action": "rejected", "reason": reason, "gate": gate}

        sid = result["payload"]["id"]
        self.shadow.record(sid, chat_id, parsed.pair, gate.side, gate.entry_limit, gate.stop, gate.targets, now)
        self._register_fingerprint(fingerprint, chat_id, message_id, ts, sid)
        self.calls[key] = {
            "id": sid,
            "call": True,
            "tradeable": True,
            "levels": parsed.levels_signature(),
            "edit_ms": edit_ms,
            "pending_post": False,
        }
        self.stats["sent"] += 1
        self._schedule_hub_report(parsed, gate, sid)
        self._save()
        return {
            "action": "sent",
            "id": sid,
            "signal": result["payload"],
            "response": result.get("response", {}),
            "gate": gate,
        }

    async def handle_delete(self, chat_id, message_id, now: Optional[int] = None) -> dict:
        now = now if now is not None else self.now_fn()
        cid = str(chat_id)
        mid = int(message_id)
        base = f"telegram:{cid}:{mid}"
        retracted: List[str] = []
        for sig in list(self.shadow.signals.values()):
            if sig.status != "open":
                continue
            if sig.id == base or sig.id.startswith(base + ":e"):
                self.shadow.retract(sig.id, "message_deleted", now)
                retracted.append(sig.id)
        key = (cid, mid)
        prior = self.calls.pop(key, None)
        if prior and isinstance(prior.get("id"), str) and prior["id"] not in retracted:
            sig = self.shadow.retract(prior["id"], "message_deleted", now)
            if sig is not None:
                retracted.append(prior["id"])
        self._save()
        return {"action": "deleted", "retracted": retracted}

    async def handle_event(self, event: Any, *, edited: bool = False) -> dict:
        chat_id = _get(event, "chat_id")
        msg = _get(event, "message", None)
        if msg is None:
            return {"action": "ignored", "reason": "no_message"}
        if chat_id is None:
            chat_id = _get(msg, "chat_id", None)
        message_id = _get(msg, "id", None) or _get(msg, "message_id", None)
        text = _get(msg, "message", None)
        if text is None:
            text = _get(msg, "raw_text", None) or _get(msg, "text", "") or ""
        date = _get(msg, "date", None)
        edit_date = _get(msg, "edit_date", None)
        posted_at = int(date.timestamp() * 1000) if date is not None and hasattr(date, "timestamp") else None
        edited_at = int(edit_date.timestamp() * 1000) if edit_date is not None and hasattr(edit_date, "timestamp") else None
        return await self.handle_message(
            {"chat_id": chat_id, "message_id": message_id, "text": text, "posted_at": posted_at, "edited_at": edited_at},
            edited=edited,
        )

    async def handle_deleted_event(self, event: Any, default_chat_id=None) -> List[dict]:
        chat_id = _get(event, "chat_id", None) or default_chat_id
        ids = _get(event, "deleted_ids", None)
        if ids is None:
            ids = _get(event, "deleted_id", None)
            ids = [ids] if ids is not None else []
        results = []
        for mid in ids:
            if chat_id is None:
                # Unknown chat for this deletion: retract matching open signals in any chat.
                base_suffix = f":{int(mid)}"
                now = self.now_fn()
                retracted = []
                for sig in list(self.shadow.signals.values()):
                    parts = sig.id.split(":")
                    if sig.status == "open" and len(parts) >= 3 and f"{parts[1]}:{parts[2]}" == f"{parts[1]}{base_suffix}":
                        self.shadow.retract(sig.id, "message_deleted", now)
                        retracted.append(sig.id)
                self._save()
                results.append({"action": "deleted", "id": mid, "retracted": retracted})
                continue
            results.append(await self.handle_delete(chat_id, mid))
        return results


# ---------------------------------------------------------------------------
# Concurrent fetching helpers
# ---------------------------------------------------------------------------

async def fetch_concurrently(
    fetch_one: Callable[[Any], Awaitable[Any]],
    items: Iterable[Any],
    concurrency: int = DEFAULT_CONCURRENCY,
) -> List[Tuple[Any, Any, Optional[BaseException]]]:
    """Run `fetch_one` over all items with bounded concurrency.

    Returns `(item, result, error)` tuples in input order. One failing group
    never aborts the pass.
    """
    sem = asyncio.Semaphore(max(1, concurrency))
    items = list(items)

    async def run(item):
        async with sem:
            try:
                return item, await fetch_one(item), None
            except Exception as e:  # noqa: BLE001 - reported per group
                return item, None, e

    return list(await asyncio.gather(*(run(i) for i in items)))


def message_to_dict(msg: Any, chat_id=None) -> dict:
    date = _get(msg, "date", None)
    edit_date = _get(msg, "edit_date", None)
    cid = chat_id if chat_id is not None else _get(msg, "chat_id", None)
    if cid is None:
        cid = _get(msg, "chat", None)
        cid = _get(cid, "id", cid) if cid is not None else None
    return {
        "chat_id": cid,
        "message_id": _get(msg, "id", _get(msg, "message_id", None)),
        "text": _get(msg, "message", None) or _get(msg, "raw_text", None) or _get(msg, "text", "") or "",
        "posted_at": int(date.timestamp() * 1000) if date is not None and hasattr(date, "timestamp") else None,
        "edited_at": int(edit_date.timestamp() * 1000) if edit_date is not None and hasattr(edit_date, "timestamp") else None,
    }


async def catch_up_groups(
    client: Any,
    pipeline: SignalPipeline,
    groups: List[dict],
    *,
    since_ms: int,
    limit: int = 100,
    concurrency: int = DEFAULT_CONCURRENCY,
) -> dict:
    """Fetch history for all groups concurrently, then process oldest-first."""
    enabled = [g for g in groups if g.get("enabled", True)]

    async def fetch_one(group):
        out = []
        async for m in client.iter_messages(group["id"], limit=limit):
            d = message_to_dict(m, group["id"])
            if d["posted_at"] is not None and d["posted_at"] < since_ms:
                break
            out.append(d)
        out.sort(key=lambda d: d["posted_at"] or 0)
        return out

    results = await fetch_concurrently(fetch_one, enabled, concurrency)
    all_msgs: List[dict] = []
    errors: List[dict] = []
    for group, msgs, err in results:
        if err is not None:
            errors.append({"group": group.get("id"), "error": str(err)})
            continue
        all_msgs.extend(msgs or [])
    all_msgs.sort(key=lambda d: (d.get("posted_at") or 0, d.get("message_id") or 0))
    outcomes = []
    for d in all_msgs:
        try:
            outcomes.append(await pipeline.handle_message(d, edited=d.get("edited_at") is not None))
        except Exception as e:  # noqa: BLE001
            errors.append({"message_id": d.get("message_id"), "error": str(e)})
    return {"groups": len(enabled), "messages": len(all_msgs), "outcomes": outcomes, "errors": errors}


# ---------------------------------------------------------------------------
# Telethon wiring
# ---------------------------------------------------------------------------

def register_handlers(client: Any, pipeline: SignalPipeline, groups: List[dict], events_module=None) -> None:
    """Register NewMessage / MessageEdited / MessageDeleted handlers."""
    if events_module is None:
        from telethon import events as events_module  # type: ignore
    chats = [g["id"] for g in groups if g.get("enabled", True)]
    if not chats:
        return

    @client.on(events_module.NewMessage(chats=chats))
    async def _on_new(event):  # type: ignore[no-untyped-def]
        await pipeline.handle_event(event, edited=False)

    @client.on(events_module.MessageEdited(chats=chats))
    async def _on_edit(event):  # type: ignore[no-untyped-def]
        await pipeline.handle_event(event, edited=True)

    @client.on(events_module.MessageDeleted(chats=chats))
    async def _on_delete(event):  # type: ignore[no-untyped-def]
        await pipeline.handle_deleted_event(event)


def load_config(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def engine_secret_from_file(path: str = "data/secrets.json") -> str:
    """Read the engine shared secret generated by the Rust engine (never logged)."""
    env = os.environ.get("NEXUS_ENGINE_SECRET", "").strip()
    if env:
        return env
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        keys = data.get("keys", data)
        return str(keys.get("engineSecret", "") or "").strip()
    except (OSError, ValueError, AttributeError):
        return ""


async def run_async(config_path: str = "signal-bot/config.json") -> None:
    try:
        import logging
        from telethon import TelegramClient  # type: ignore
    except ImportError as e:  # pragma: no cover - requires telethon at runtime
        raise SystemExit("telethon is not installed: pip install -r signal-bot/requirements.txt") from e
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    log = logging.getLogger("nexus.signal-bot")

    cfg = load_config(config_path)
    api_id = int(os.environ.get("TELEGRAM_API_ID") or cfg.get("apiId") or 0)
    api_hash = os.environ.get("TELEGRAM_API_HASH") or cfg.get("apiHash") or ""
    if not api_id or not api_hash:
        raise SystemExit("TELEGRAM_API_ID / TELEGRAM_API_HASH (or config apiId/apiHash) are required")
    session = cfg.get("session", "signal-bot/nexus")
    groups = cfg.get("groups", [])
    venue = cfg.get("venue", "binance-perp")
    dedupe_ms = int(cfg.get("dedupeWindowHours", DEFAULT_DEDUPE_HOURS) * 3600 * 1000)
    lookback_ms = int(cfg.get("lookbackHours", DEFAULT_LOOKBACK_HOURS) * 3600 * 1000)
    catchup_s = int(cfg.get("catchUpMinutes", DEFAULT_CATCHUP_MINUTES) * 60)
    concurrency = int(cfg.get("concurrency", DEFAULT_CONCURRENCY))
    ttl_ms = int(cfg.get("ttlMinutes", 15) * 60 * 1000)

    engine_url = cfg.get("engineUrl", "http://127.0.0.1:8787")
    check_loopback(engine_url)
    secret = engine_secret_from_file(cfg.get("secretsPath", "data/secrets.json"))
    if not secret:
        raise SystemExit("engine shared secret not found: set NEXUS_ENGINE_SECRET or run the engine once")

    client = EngineClient(base_url=engine_url, secret=secret)
    poster = TelegramPoster(client, venue=venue, ttl_ms=ttl_ms)
    shadow = ShadowBook(cfg.get("statePath", "signal-bot/state.json"), cost_r=__import__("decimal").Decimal(str(cfg.get("costR", "0.05"))))
    hub_url = os.environ.get("NEXUS_HUB_URL") or cfg.get("hubUrl", DEFAULT_HUB_URL)
    hub_client = HubClient(base_url=hub_url) if hub_url else None
    reject_log = RejectLog(cfg.get("rejectsPath", "signal-bot/rejects.jsonl"))
    pipeline = SignalPipeline(
        shadow, poster,
        dedupe_window_ms=dedupe_ms,
        hub_client=hub_client,
        reject_log=reject_log,
        hub_ttl_ms=ttl_ms,
        log=log,
    )

    tg = TelegramClient(session, api_id, api_hash)
    await tg.connect()
    if not await tg.is_user_authorized():
        raise SystemExit("Telegram session is not authorized; run an interactive login once, then keep the session file private")

    # Startup catch-up: fetch all groups concurrently, then process oldest-first.
    now = now_ms()
    since = max(0, now - lookback_ms)
    rep = await catch_up_groups(tg, pipeline, groups, since_ms=since, concurrency=concurrency)
    log.info("startup catch-up: %s groups, %s messages, %s errors", rep["groups"], rep["messages"], len(rep["errors"]))

    register_handlers(tg, pipeline, groups)

    async def periodic_catch_up():
        while True:
            await asyncio.sleep(catchup_s)
            try:
                since_ms = max(pipeline.last_seen_ms - 60_000, now_ms() - lookback_ms)
                r = await catch_up_groups(tg, pipeline, groups, since_ms=since_ms, concurrency=concurrency)
                log.info("catch-up pass: %s messages, %s errors", r["messages"], len(r["errors"]))
            except Exception as e:  # noqa: BLE001
                log.warning("catch-up pass failed: %s", e)

    task = asyncio.create_task(periodic_catch_up())
    try:
        await tg.run_until_disconnected()
    finally:
        task.cancel()
        pipeline.shadow.save()
        await pipeline.flush_reports()


def main() -> None:
    import sys

    cfg = sys.argv[1] if len(sys.argv) > 1 else "signal-bot/config.json"
    asyncio.run(run_async(cfg))


if __name__ == "__main__":
    main()
