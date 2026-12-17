# Kilmani AVAXUSDT Pilot Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Import exactly one paused AVAXUSDT Long Grid / Short Matrix pair for Kilmani, including the Bybit account and available order/trade history, without changing the SIS schema or linking a bot.

**Architecture:** Add a read-only dry-run and transactional, idempotent apply path that adapts the legacy snapshot to existing SIS tables. Add a narrowly scoped per-level Matrix safe-zone option in existing JSON and fix direct-pair orientation for botless linked strategies. The account stays available for read-only exchange reconciliation while both strategies remain paused.

**Tech Stack:** Go, PostgreSQL, existing SIS crypto/auth/strategy packages, React/TypeScript frontend, legacy MySQL read access over SSH.

**Spec:** `docs/superpowers/specs/2026-12-10-kilmani-avax-pilot-design.md`

## Global Constraints

- Do not add SIS database migrations or change existing table schemas.
- Do not attach strategies to bots; keep `bot_id` null and link only Hedge → Main.
- Both imported strategies must be `paused`; migration must not send, cancel, or alter exchange orders.
- Scope all source records to legacy account 299 and symbol `AVAXUSDT`.
- Never print plaintext password, API key, API secret, or password hash.
- Never fabricate individual executions from aggregate legacy order rows.
- Run only requested verification commands; do not run the trading engine against production.

## Review Focus

- A repeat run must not duplicate users, exchange accounts, strategies, orders, cycles, or history.
- Missing/invalid encrypted credentials must fail before any write and without secret output.
- Active legacy side is Short Matrix while the non-safe side is Long Grid; role mapping must not follow `tradeEnable` alone.
- Current Bybit position-side data must be reconciled by actual signed quantity and exchange position index, not inconsistent legacy labels.
- A non-bot direct pair must render Main and Hedge consistently on both pages.

---

### Task 1: Safe Matrix per-level cooldown representation

**Files:**
- Modify: `C:/Projects/sis/pkg/strategy/types.go`
- Modify: `C:/Projects/sis/pkg/strategy/matrix.go`
- Modify: `C:/Projects/sis/pkg/strategy/cycle.go`

**Interfaces:**
- Consumes: `MatrixLevel` JSON stored in existing `strategies.matrix_levels`.
- Produces: optional `safe_zone_pct` on each Matrix level; zero/absent preserves current behavior. A configured value blocks re-placement of that level while price remains within the legacy percentage band around its most recent fill.

- [x] Add optional `SafeZonePct *float64` to `MatrixLevel` with JSON key `safe_zone_pct`.
- [x] Add the level-local cooldown guard before placing that level; leave global `Strategy.SafeZonePct` semantics untouched.
- [x] Confirm by code inspection that absent/zero values preserve existing Matrix behavior and the optional JSON key is retained by normal strategy load/save.

### Task 2: Botless direct-pair rendering

**Files:**
- Modify: `C:/Projects/sis/frontend/src/pages/StrategiesPage.tsx`
- Modify: `C:/Projects/sis/frontend/src/pages/TerminalPage.tsx`

**Interfaces:**
- Consumes: SIS direct relation `hedged_strategy_id` on the hedge strategy.
- Produces: pair orientation that renders referenced strategy as Main and linking strategy as Hedge even if both `bot_id` values are null and statuses are paused.

- [x] Use the direct link as the role source in both page pair builders.
- [x] Keep bot-managed and unpaired card behavior unchanged.
- [x] Verify the pair-builder logic by tracing one paused botless Main/Hedge sample through each page.

### Task 3: AVAX legacy dry-run and transactional import

**Files:**
- Create: `C:/Projects/sis/scripts/export-kilmani-avax.ps1` (securely streams the scoped legacy snapshot; it never writes or prints secret fields).
- Create: `C:/Projects/sis/cmd/legacy-import/main.go` (mode selection and stdin/stdout handling).
- Create: `C:/Projects/sis/pkg/legacyimport/snapshot.go` (input types and validation).
- Create: `C:/Projects/sis/pkg/legacyimport/mapping.go` (legacy-to-SIS mapping and redacted dry-run report).
- Create: `C:/Projects/sis/pkg/legacyimport/apply.go` (transactional persistence and rollback support).
- Reuse existing SIS auth and crypto helpers; do not introduce new dependencies or schema migrations.

**Interfaces:**
- Consumes: read-only legacy account 299 records, selected AVAX params 13192/13193, existing SIS encryption config.
- Produces: `dry-run` report and explicit `apply` command that writes only existing SIS tables.

- [x] Stream a scoped JSON snapshot for user Kilmani, account 299, rows 13192/13193, their `safe_modes`, AVAX orders and matches; keep credentials and password hash in process memory and exclude them from all output.
- [x] Build and obtain approval for the dry-run report: reuse the existing SIS user for the legacy email, update username/password hash; preserve the disabled `BybitSub` row and create a separate active `Bybit` account; map Long Grid row 13193 and Short Matrix row 13192; import 1,376 orders and 252 account-level matches; recheck current Bybit positions/open orders through SIS proxies before apply.
- [x] Map Main to `grid`/Long with 8 USDT base, leverage 20, Cross margin, `steps` from multipliers/price steps, 1.4% activation/0.3% trailing callback, and SL disabled.
- [x] Map Hedge to `matrix`/Short with `size_as_main=true`, entry 15%, the verified favorable and counter levels, per-level stop/TP values, and 1.5% safe-zone gates on levels 1–5.
- [x] Preserve the legacy bcrypt hash and re-encrypt the Bybit credentials through SIS's existing crypto helper without printing them.
- [x] Import 1,376 order rows and 252 account-level matches idempotently. Eight empty legacy technical rows are preserved with zero quantity, `Unknown` type, and `LegacyUnknown` status. The SIS account runner subsequently synced 368 genuine exchange executions; these were not inserted by the importer.
- [x] Create two paused strategies with null bot IDs and one `hedged_strategy_id` from Matrix to Grid; do not write to the exchange.
- [x] Store each live exchange position as `adopt_position_data` on its strategy. Since both strategies remain paused, the engine will create the adopted filled L0 when each strategy is manually resumed; no cycles or executions are fabricated by the importer.
- [x] Require dry-run output and all mapping validations to pass before `apply`; execute database writes in a transaction and provide a pilot rollback command.
- [x] Inspect transaction failure and rerun behavior from the importer control flow without running the trading engine against production.

### Task 4: Production pilot and reconciliation

**Files:**
- No schema changes.

**Interfaces:**
- Consumes: reviewed dry-run report and the approved `apply` operation.
- Produces: one Kilmani AVAX pair visible in SIS, paused, with historical data and a reconciliation summary.

- [x] Back up the existing username/password hash in a mode-0600 rollback file; retain the temporary rollback importer on the SIS host.
- [x] Run dry-run and validate imported configuration, order/history counts, and live Bybit positions through configured SIS proxies.
- [x] Apply after user approval in one Postgres transaction.
- [x] Verify user/account/pair status, link direction, order/history counts, and Bybit read-only positions.
- [x] Confirm both strategies remain paused and no exchange order mutations occurred.
