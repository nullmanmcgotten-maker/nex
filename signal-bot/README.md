# NEXUS signal-bot (Telegram reader/parser)

Python reader for the Rust engine. Telegram is read with Telethon events
(`NewMessage`, `MessageEdited`, `MessageDeleted`), gated by the hard rules in
`gate.py`, tracked in Shadow (`shadow.py`), and only tradeable calls are posted
to `http://127.0.0.1:8787/signals` with `X-Nexus-Secret`.

Every group starts in Shadow. No Telegram call can place an order until the
engine's per-source mode is promoted (Shadow -> Paper -> Approve-each ->
Auto-small -> Auto), which the engine owns and the sender cannot change.

## Files

- `parser.py` — message -> structured fields (handles `65,000`, `TP: 110`, labels, ranges).
- `gate.py` — hard gate `tradeable()` (explicit side, entry, stop, targets, correct sides, reward >= 1.5x risk) plus `passes_market()` (symbol exists, volume, price near entry).
- `listener.py` — Telethon wiring, edits/deletions, cross-group copy dedupe, concurrent group catch-up.
- `shadow.py` — shadow outcome book, per-group scorecard from own tracked results, consensus score (never an entry gate).
- `poster.py` — builds the engine Signal JSON with string prices and posts it over loopback with the shared secret.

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
