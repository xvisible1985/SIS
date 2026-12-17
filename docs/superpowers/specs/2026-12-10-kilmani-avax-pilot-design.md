# Kilmani AVAXUSDT pilot migration design

## Goal

Migrate only Kilmani's AVAXUSDT pair from legacy account 299 into the existing SIS schema, preserve the account identity and trading configuration, show the pair in SIS, and keep both strategies paused.

## Agreed constraints

- Do not alter SIS database schema or existing SIS strategy mechanics outside compatibility needed to represent this imported Matrix configuration.
- Do not attach either strategy to a bot. `Gonchar_old` is a different account/strategy and is out of scope.
- Create the SIS user as `Kilmani` with the legacy email and existing bcrypt password hash; never expose or reset the password.
- Transfer the Bybit API credentials only through the existing encryption helpers; never print them.
- Create exactly one AVAXUSDT pair: Long Grid Main and Short Matrix Hedge. Both remain `paused`.
- Set `hedged_strategy_id` on the Matrix strategy to reference the Grid strategy. No bot IDs.
- Do not enable trading or submit, cancel, or modify exchange orders during migration.
- Import no other symbols in this pilot.

## Verified source snapshot (2026-12-10)

Legacy account 299 is an enabled Bybit account belonging to user Kilmani. The legacy password is bcrypt `$2y$`; the SIS authentication implementation supports this hash version. A read-only check on 2026-12-10 found that SIS already contains a user with the same email (username currently unset) and a disabled Bybit account labelled `BybitSub` with credentials present. Therefore the dry-run must show reuse of the SIS user and preserve the existing account; no duplicate email/user may be created. Before applying, resolve whether the existing Bybit credential pair is the same as the legacy pair and choose either reactivation/rename of that row or creation of a separate account. Do not overwrite credentials or account state until the user approves the exact report.

The source rows identify the AVAX roles:

- Main Long: `params.id=13193`, `tradeSide=1`, `isSafeMode=0`, `tradeEnable=0`.
- Hedge Short: `params.id=13192`, `tradeSide=-1`, `isSafeMode=1`, `tradeEnable=1`.
- The matrix configuration lives at `safe_modes.id=13192` (legacy uses the same ID as the safe-mode parameter).

Main settings from row 13193:

- Per-order base: 8 USDT; leverage 20; cross margin.
- Pyramid multipliers: `1-1-3-6`.
- Price steps: `0, 1.5, 3, 6` percent, applied successively from the prior fill.
- Exit: activate at 1.4% peak profit and close after a 0.3% retracement. Map to the existing SIS trailing stop fields.
- Stop loss is disabled.

Hedge Matrix settings from `safe_modes.id=13192`:

- Entry is 15% of the Main position; later favorable levels use 15%, 20%, 20%, 50%, 70% at 2%, 2%, 2%, 2%, 3% price steps.
- Counter levels use 20%, 20% at -3%, -7%.
- Levels 1–5 have a 1.5% safe-zone gate around their prior fill; levels 1–5 also have a 1.5% stop condition and 0.5% replacement trigger. Level 5 has a -1.5% per-level stop. Counter levels -1 and -2 have 0.5% take profit.
- Existing SIS `SafeZonePct` represents a different behavior (cooldown around a stopped level), so it must not be used to fake the legacy per-fill gate. Preserve the legacy gate as an optional per-level value inside the existing `matrix_levels` JSON and apply it only when present. This does not require a database migration and does not change other strategies.

Data volume for AVAXUSDT on account 299 (read-only recount on 2026-12-10, limited to params 13192/13193):

- 1,376 legacy order rows: 537 `FILLED`, 8 `NEW`, 93 `UNTRIGGERED`, 162 `CANCELED`, 563 `DEACTIVATED`, 5 `REJECTED`, and 8 rows without a status. (There are additional AVAX orders for other param IDs; they are out of scope.)
- 252 closed aggregate `matches` rows, all `param_id=0`, so they are account-level history and must not be attributed to either pilot strategy. Date range: 2025-09-04 through 2026-12-05; 181 LONG / 71 SHORT. The legacy sums are LONG profitUsd +46.67756846 USDT, SHORT profitUsd -16.40108080 USDT, fees 11.99832667 USDT.
- Two legacy open position snapshots. The Bybit API must be queried read-only at execution time to reconcile the current live long and short positions; legacy labels/IDs alone are inconsistent for one position.
- There are cumulative order records but no raw per-fill execution feed in the source data. Do not fabricate `trader_executions` rows. The order archive and closed aggregate trade history are the available historical representations.

A read-only Bybit check using the proxies already configured in SIS succeeded on 2026-12-10: AVAXUSDT Long 12.7 (positionIdx 1, average entry 8.21001575) and Short 5.6 (positionIdx 2, average entry 5.54022829); there were no open orders. These are live observations, not migration-created orders, and must be refreshed in the final dry-run immediately before approval/apply.

## SIS representation

- Use existing `users`, `exchange_accounts`, `strategies`, `strategy_cycles`, `strategy_levels`, `trader_orders`, and `trade_history` tables only.
- Long Main uses `strategy_type='grid'`; Short Hedge uses `strategy_type='matrix'`.
- Import main grid steps using SIS `steps` (`GridStep`) and its existing `grid_size_usdt`; use the existing trailing-stop fields for the legacy 1.4/0.3 exit behavior.
- Import matrix entry and level values from the safe-mode row. Preserve its per-level safe-zone gate through the optional `matrix_levels` JSON field described above.
- Import legacy orders as order-level records with cumulative executed quantity/value/fee. Preserve old exchange order IDs and use deterministic legacy link IDs to make re-runs idempotent.
- Import the 252 closed `matches` as `trade_history`, retaining timestamps, side, quantity, entry/exit, and P&L. Mark the result as legacy/closed unless a real close reason is available; do not infer TP vs SL from P&L sign.
- Do not create individual executions absent source fill records. Reconcile current positions and open orders from Bybit read-only APIs and associate them to the two paused SIS cycles only where the mapping is unambiguous.

## Idempotence and safety

- A dry-run must show the existing-user conflict and proposed resolution, account credential collision check, exact pair rows, order and history counts, field mappings, live position reconciliation, and any unmapped values without writing.
- Apply must run in a transaction, refuse duplicate email/account/pair conflicts, use deterministic IDs or source markers for repeatable upserts, and rollback on any validation mismatch.
- Validate decrypted source credentials without logging them and re-encrypt with SIS's configured encryption key.
- Verify after import that there is one SIS user, one active Bybit exchange account, exactly two paused AVAX strategies, no bot linkage, one direct hedge-to-main link, expected history counts, and no exchange writes.
- Keep an export/backup of the target rows and provide a rollback command for the pilot.

## Known SIS UI issue to address

The direct-pair renderer currently infers a strategy is the hedge from bot linkage in some code paths. Imported pairs have no bot by design. Update pair orientation to treat a strategy with `hedged_strategy_id` as the hedge and render its referenced strategy as Main; ensure the same logic is used on Strategies and Terminal pages.

## Out of scope

- Other Kilmani symbols, any other account, or `Gonchar_old`.
- Starting, resuming, or changing the status of either strategy.
- Changing the legacy account or orders.
- Adding schema migrations or importing synthetic execution records.
