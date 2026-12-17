# Kilmani Remaining Pairs Migration Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the remaining eligible Kilmani Main/Safe pairs to the existing SIS account with source orders, trade history, settings, and adopted live positions, leaving every imported strategy paused.

**Architecture:** Generalize the existing AVAX-only legacy importer to plan/apply a batch of symbol pairs in one PostgreSQL transaction. Reuse the current SIS user, active Bybit account, encryption helpers, proxy configuration, and database schema. Never link to a bot or issue exchange order mutations.

**Tech Stack:** Go, PostgreSQL/pgx, existing SIS crypto/trader/proxy packages, PowerShell and read-only MySQL SSH export.

**Scope:** Legacy account 299; eligible non-archived pairs ADAUSDT (13133/13134), ATOMUSDT (13195/13194), HYPEUSDT (13493/13494), LTCUSDT (14098/14097), UNIUSDT (13423/13424), XLMUSDT (13239/13240), XRPUSDT (13238/13237). AVAX pair is already present. DOGEUSDT and LINKUSDT are excluded from this paired batch because both have only non-safe Main rows disabled with `tradeEnable=-1`; they have no Safe Matrix row.

## Global Constraints

- Do not alter SIS schema or trading mechanics.
- Keep all imported strategies `paused`, `bot_id IS NULL`, and link Matrix → Main directly.
- Use the existing active Kilmani Bybit account; do not overwrite keys/password unless exact source match is verified.
- Do not place, cancel, or modify exchange orders. Use configured proxies for read-only position/open-order reconciliation.
- Do not fabricate executions or order level indices where the legacy source is ambiguous.
- Apply all selected symbols atomically and idempotently; keep a rollback backup for only this batch.
- Never print or log password hashes, API credentials, database URLs, or proxy credentials.

## Review Focus

- Role mapping follows `isSafeMode`, while each strategy direction follows its own `tradeSide` (HYPE and UNI have a long Safe Matrix paired with a short Main Grid).
- XRP Main contains five grid levels; ADA Matrix has an extra `stepm3` counter level.
- Source order statuses `NEW`/`UNTRIGGERED` are historical rows; actual live open orders must be fetched from Bybit and reconciled before apply.
- Closed `matches` are account-level and imported once per symbol; repeat runs must not count or duplicate prior AVAX matches.
- Existing AVAX records and unrelated Bybit account history must remain untouched by apply and rollback.

## Tasks

### 1. Read-only preflight
- [x] Confirm source account/user and selected parameter pairs; recount source orders, match rows, matrix settings, and level-number availability per symbol. Exact batch totals: 4,070 orders and 1,966 account-level matches.
- [x] Confirm SIS has only the prior AVAX pair and identify the existing Kilmani account/user without displaying secret fields.
- [x] Fetch live Bybit positions and open orders for the seven symbols through SIS proxies: two-sided positions on each, zero open orders. DOGE/LINK also have no live positions/orders and remain excluded because they have no Safe Matrix pair and their Main rows are disabled.
- [x] Resolve cycle-boundary mapping before apply: user selected all source orders/matches plus current verified positions, with only the current cycle represented. Legacy has no reliable cycle boundary table, so no synthetic `strategy_cycles` rows were created.

### 2. Generalize importer
- [x] Add a batch plan that accepts multiple validated pair snapshots and maps grid/matrix directions from legacy rows.
- [x] Preserve all configured Matrix counters and all Main grid steps; reject unsupported or malformed legacy settings.
- [x] Make deterministic strategy/order/history IDs symbol/parameter scoped and counts symbol scoped.
- [x] Add batch rollback that deletes only newly imported strategy/order/history IDs and leaves the existing account, AVAX pair, and prior user identity intact.

### 3. Dry-run and reconciliation
- [x] Build a redacted report per symbol with settings, order/status counts, match counts, live positions, and duplicate checks.
- [x] Verify target collisions are absent and no exchange writes are planned.
- [x] Require every selected pair to pass preflight before transactional apply.

### 4. Apply and verify
- [x] Apply all seven selected pairs in one transaction, paused and botless, with direct Matrix→Main links.
- [x] Verify per-symbol strategy types/directions, adopted live-position snapshots, imported order/history totals, paused status, pair orientation, and zero synthesized cycle rows.
- [x] Keep the protected rollback artifact and document rows intentionally normalized or excluded.

## Applied result (2026-12-14)

- Created 14 paused strategies on the existing Kilmani Bybit account: 7 Grid Main + 7 Matrix Hedge. No bot was created or linked. Matrix records point to their Main strategy.
- Imported 4,070 legacy order rows and 1,966 account-level trade-history rows. Legacy NEW/UNTRIGGERED rows (421 total) were archived as `Cancelled`, because read-only Bybit reconciliation found no open exchange orders.
- Adopted the 14 live Bybit position sides (both sides for each symbol) with their current sizes and entry prices. No exchange mutation was sent.
- No cycle rows or executions were synthesized; the legacy source does not provide reliable cycle boundaries. Existing AVAX pilot was not included in this batch.
- Protected rollback artifact: `/root/kilmani-migration/rollback.json` on SIS, mode `0600`. Temporary snapshots and importer binaries were removed after verification.
