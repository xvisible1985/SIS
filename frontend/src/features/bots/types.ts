import type { MatrixLevel, MatrixEntryLevel, SignalConfig } from '../../types';
export type { MatrixLevel, MatrixEntryLevel, SignalConfig };

// ALS (Anti-Liquidation System) hedge strategy — one row of the "2. Пороги" table.
// Mirrors pkg/strategy/types.go's AlsThreshold struct (Foundations plan) field-for-field.
export type AlsThreshold = {
  trigger_type: number;     // 0 = from last filled order, 1 = from main's avg entry (ТВХ)
  trigger_pct: number;      // negative = adverse move (against main), same sign convention as hedge_act_value
  target_hedge_pct: number; // cumulative target hedge volume, % of main's CURRENT live USDT volume
};

export type BotStatus = 'active' | 'stopped' | 'draft';

export type TriggerSignal = {
  type: 'signal';
  signal_id: string;
  condition: 'buy' | 'sell' | 'neutral';
};

export type TriggerPnl = {
  type: 'pnl';
  direction: 'long' | 'short';
  threshold_pct: number;
};

export type Trigger = TriggerSignal | TriggerPnl;

export type BotKind = 'signal' | 'parser' | 'hedge' | 'matrix' | 'multi';

export type StrategyConfig = {
  auto_agree_bybit_stock_metals?: boolean;
  bybit_stock_metals_account_id?: string;
  bot_kind?: BotKind;
  symbol?: string;
  category?: string;
  direction?: 'long' | 'short' | 'both';
  strategy_type?: 'grid' | 'matrix' | 'als';
  entry_order_type?: 'limit' | 'stop_market';
  leverage?: number;
  structure_size_usdt?: number;
  margin_type?: 'isolated' | 'cross';
  hedge_mode?: boolean;
  grid_levels?: number;
  grid_active?: number;
  max_stop_active?: number;
  grid_step_pct?: number;
  grid_size_usdt?: number;
  steps?: { price_move_pct: number; lots?: number; size_pct?: number; use_signal?: boolean }[];
  signal_configs?: { name: string; params?: Record<string, unknown> }[];
  activation_signals?: { name: string; params?: Record<string, unknown> }[];
  tp_mode?: 'per_level' | 'total';
  tp_pct?: number;
  sl_type?: 'conditional' | 'programmatic';
  sl_pct?: number;
  signal_filter?: boolean;
  trailing_stop_enabled?: boolean;
  trailing_activation_pct?: number;
  trailing_callback_pct?: number;
  after_stop_mode?: 'delete' | 'restart';
  max_cycles?: number;
  priority_signal?: string;
  // Signal-gated exit (dir=null → auto: long→sell, short→buy)
  // Multiple configs use AND logic: all signals must fire in the required direction.
  tp_signal_configs?: SignalConfig[] | null;
  tp_signal_dir?: 'buy' | 'sell' | null;
  sl_signal_configs?: SignalConfig[] | null;
  sl_signal_dir?: 'buy' | 'sell' | null;
  // Matrix-specific
  matrix_levels?: MatrixLevel[];
  matrix_entry_level?: MatrixEntryLevel;
  safe_zone_pct?: number;
  protected_build?: boolean;
  matrix_rebuild_on_sl?: boolean;
  matrix_rebuild_from_entry?: boolean;
  relative_slots?: boolean;
  size_as_main?: boolean;
  // ALS-specific (strategy_type: 'als'). Mirrors pkg/strategy/types.go's Strategy
  // fields of the same name (Foundations/Polish plans) and
  // services/api-gateway/bot_engine.go's botCfgJSON (API Persistence plan).
  als_thresholds?: AlsThreshold[];
  unsafe_hedge_min_pct?: number;
  unsafe_hedge_max_pct?: number;
  stop_market_size_k?: number;
  tp_control_enabled?: boolean;
  initial_stop_be_pct?: number | null;
  als_stop_cond_pct?: number;
  als_stop_replace_pct?: number;
  als_exchange_orders?: boolean; // place pending thresholds as real conditional exchange orders instead of reacting to crossed ones
  // Hedge bot activation (see HedgeBotForm)
  hedge_act_type?: number;          // 0=last_order%, 1=drawdown%, 2=pnl$, 3=roi%
  hedge_act_value?: number;
  hedge_sig_enable?: boolean;
  hedge_sig_name?: string;
  hedge_sig_dir?: 'buy' | 'sell';
  hedge_sig_dt_hours?: number;
  hedge_close_type?: number;        // 0=at_cycle_end, 1=max_loss$
  hedge_close_value?: number;
  hedge_deact_close_type?: number;  // 0=pnl$, 1=roi%, 2=breakeven+profit
  hedge_deact_close_value?: number;
  hedge_breakeven_profit?: number;  // profit target for type=2 (0 = true breakeven)
  hedge_profit_lazy?: boolean;
  hedge_profit_lazy_pct?: number;
  hedge_deact_type?: number;        // 0=drawdown%, 1=pnl$, 2=roi%, 3=last_order%, 4=wait_pair
  hedge_deact_value?: number;
  hedge_bot_whitelist?: string[];   // bot IDs to allow (empty = any)
  hedge_bot_blacklist?: string[];   // bot IDs to exclude
  // Hedge → Main control actions
  hedge_cancel_main_tp?: boolean;   // cancel TP orders on main bot when hedge activates
  hedge_cancel_main_sl?: boolean;   // cancel SL orders on main bot when hedge activates
  hedge_stop_main?: boolean;        // move main bot to "stopped" state and cancel all orders
  // "cancel" = suppress TP on main while hedge active; "flip" = TP fires, hedge promoted to main.
  hedge_tp_main_mode?: 'cancel' | 'flip';
  // Force activation: (1) bypass activation criteria for positions in posMap,
  // (2) create standalone hedge on whitelisted symbols even without a main position.
  // Standalone hedges are not tied to any main strategy and deactivate via paired-close only.
  hedge_force_activation?: boolean;
  // Rescue Bot: optional partial close of the main position funded by hedge accumulated PnL.
  // Trigger fields are nullable: null / undefined = trigger disabled (AND logic across active triggers).
  rescue_partial_close_enabled?: boolean;
  rescue_trigger_price_move_pct?: number | null;
  rescue_trigger_hedge_price_move_pct?: number | null;
  rescue_trigger_price_level?: number | null;
  rescue_trigger_accumulated_min_usdt?: number | null;
  rescue_trigger_signal?: SignalConfig[] | null;
  rescue_min_interval_sec?: number;
};

export type Bot = {
  id: string;
  name: string;
  description: string;
  fullDescription?: string;
  avatarUrl?: string;
  ownerId: string;
  ownerName: string;
  isOwn: boolean;
  isPublic: boolean;
  isOfficial: boolean;
  status: BotStatus;
  sourceBotId: string | null;
  isFork: boolean;
  symbolWhitelist: string[];
  symbolBlacklist: string[];
  triggers: Trigger[];
  strategyConfig: StrategyConfig;
  deployCount: number;
  createdAt: Date;
  maxStrategies: number;
  maxLongStrategies: number;
  maxShortStrategies: number;
  maxMarginUsdt: number;
  maxSymConsecutiveRuns: number;
  activeStrategiesCount: number;
  accountId: string | null;
  autoMode: boolean;
  ignoreCoinFilter?: boolean;
  activeSecondsAcc: number;
  activeSince: string | null;
  approvalStatus: 'pending' | 'approved' | 'rejected' | null;
  price?: number;
  spark?: number[];
  activeUsersCount?: number;
  tradesTotal?: number;
  tradesWin?: number;
  netPnlTotal?: number;
  sourceAuthor?: string;
  custom?: boolean;
  // Set on both rows of a Мультибот's signal+hedge pair (see migration 092). Null for
  // every standalone bot.
  pairedBotId?: string | null;
};

export type CreateBotInput = {
  name: string;
  description?: string;
  fullDescription?: string;
  isPublic?: boolean;
  avatarUrl?: string;
  symbolWhitelist?: string[];
  symbolBlacklist?: string[];
  triggers?: Trigger[];
  strategyConfig?: StrategyConfig;
  applyToActive?: boolean;
  // true wipes the bot's trade history on save; omitted/false keeps it (public bots always reset server-side).
  resetStats?: boolean;
  maxStrategies?: number;
  maxLongStrategies?: number;
  maxShortStrategies?: number;
  maxMarginUsdt?: number;
  maxSymConsecutiveRuns?: number;
  accountId?: string | null;
  autoMode?: boolean;
  ignoreCoinFilter?: boolean;
};

export type BotFilters = {
  q: string;
  direction: 'all' | 'long' | 'short' | 'both';
  sort: 'new' | 'popular';
};

export type BotAction =
  | { type: 'start';   botId: string }
  | { type: 'stop';    botId: string }
  | { type: 'deploy';  botId: string; symbolWhitelist?: string[]; symbolBlacklist?: string[] }
  | { type: 'fork';    botId: string }
  | { type: 'publish'; botId: string }
  | { type: 'request-approval'; botId: string }
  | { type: 'update';  botId: string; data: Partial<CreateBotInput> }
  | { type: 'delete';  botId: string }
  | { type: 'create';  data: CreateBotInput };
