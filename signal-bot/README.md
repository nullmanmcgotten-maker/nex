# NEXUS signal-bot (Telegram reader/parser)

Python reader for the Rust engine. Telegram is read with Telethon events
(`NewMessage`, `MessageEdited`, `MessageDeleted`), gated by the hard rules in
`gate.py`, tracked in Shadow (`shadow.py`), and only tradeable calls are posted
to `http://127.0.0.1:8787/signals` with `X-Nexus-Secret`.

Every group starts in Shadow. No Telegram call can place an order until an
operator promotes that source's mode in the engine (Shadow -> Paper ->
Approve-each -> Auto-small -> Auto): via the dashboard **Trade Signals →
⚙ Execution Engine → Modes**, `POST /modes`, or the engine config. The
sender cannot change its own mode; the engine auto-demotes a source one step
on a breach. Promotion is manual today (the qualification helper is not wired
to a scheduler); only `auto_small` and `auto` send entries automatically.

## Files

- `parser.py` — message -> structured fields (handles `65,000`, `TP: 110`, labels, ranges).
- `gate.py` — hard gate `tradeable()` (explicit side, entry, stop, targets, correct sides, reward >= 1.5x risk judged on the nearest target — the same level sent to the engine as `take_profit`; a farther TP2 can never excuse a sub-1.5R TP1) plus `passes_market()` (symbol exists, volume, price near entry).
- `listener.py` — Telethon wiring, edits/deletions, cross-group copy dedupe, concurrent group catch-up.
- `shadow.py` — shadow outcome book, per-group scorecard from own tracked results, consensus score (never an entry gate).
- `poster.py` — builds the engine Signal JSON with string prices and posts it over loopback with the shared secret; also has `HubClient`/`build_hub_record` to report gated calls to the signal hub (`/api/hub/publish`) for alerts.
- `rejects.py` — persistent JSONL review list of gate-rejected calls (`rejectsPath`, default `signal-bot/rejects.jsonl`), exposed in the dashboard Signal Hub panel via `/api/hub/telegram-rejects`.

Tradeable Telegram calls are reported to the hub in the background (retried without blocking ingestion); rejected calls never reach the engine or hub alerts and are appended to the review list with their reason and gate checks.

## Run

```bash
pip install -r signal-bot/requirements.txt
cp signal-bot/config.example.json signal-bot/config.json   # edit groups + apiId/apiHash
export TELEGRAM_API_ID=... TELEGRAM_API_HASH=...            # or put them in config.json (gitignored)
python3 signal-bot/listener.py signal-bot/config.json
```

The shared secret is read from `NEXUS_ENGINE_SECRET` or `data/secrets.json`
(`keys.engineSecret`), which the engine generates on first run. The session
file, state book and config are gitignored.

## Tests (stdlib only, no Telethon needed)

```bash
python3 -m unittest discover -s signal-bot -p 'test_*.py' -v
```
