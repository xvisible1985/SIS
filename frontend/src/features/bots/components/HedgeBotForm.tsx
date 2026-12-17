import { useState, useEffect, useRef, forwardRef, useImperativeHandle } from 'react';
import { createPortal } from 'react-dom';
import { X, Shield, ToggleLeft, ToggleRight, Camera, Trash2, Smile } from 'lucide-react';
import { BotIconPicker } from './BotIconPicker';
import { Toggle, Tip, SignalPickerField } from '../../../components/strategies/FormWidgets';
import { getStrategyDefaults } from '../../admin-defaults/api';
import { CoinMultiPicker } from '../../../components/common/CoinMultiPicker';
import { getInstrumentConstraints, type InstrumentConstraints } from '../../../api/strategies';
import { apiClient } from '../../../api/client';
import { useSelectedAccount } from '../../../contexts/AccountContext';
import { listAccounts } from '../../../api/accounts';
import { useAuth } from '../../../hooks/useAuth';
import type { Bot as BotType, CreateBotInput, StrategyConfig, MatrixLevel, MatrixEntryLevel, AlsThreshold } from '../types';
import { BOT_KIND_META } from '../botKindMeta';
import { ResetStatsConfirmModal } from './ResetStatsConfirmModal';
import { SettingsSyncConfirmModal } from './SettingsSyncConfirmModal';
import { StockMetalsConsentField, stockMetalsConsentFields } from './StockMetalsConsentField';
import { hasSyncableDiff } from '../syncableSettingsFields';
import type { SignalConfig } from '../../../types';

// ─── Types ─────────────────────────────────────────────────────────────────────

type Props = {
  bot?: BotType;
  onSubmit: (data: CreateBotInput) => Promise<{ warnings?: string[] } | void> | void;
  onClose: () => void;
  mode?: 'user' | 'admin';
  takenSymbols?: Map<string, string>;
  // Мультибот embeds this form as one tab of its own modal — see BotForm.tsx's `embedded`
  // for the same pattern and HedgeBotFormHandle.trySubmit for how the parent drives it.
  embedded?: boolean;
  // Мультибот asks the stats-reset question ONCE for both legs (see MultiBotForm) and hands the
  // answer down here: when its .current is set, this embedded form skips its own reset dialog and
  // sends that decision as resetStats. A ref, not a value, so a re-entrant save never reads a stale one.
  resetStatsDecisionRef?: { current: boolean | null };
  // Мультибот's hedge leg only ever watches its own paired signal leg's strategies
  // (hedge_bot_whitelist is locked server-side to that one bot) — the coin/bot filter
  // pickers below would be dead controls in that context, so the parent hides them.
  hideFilters?: boolean;
};

export type HedgeBotFormHandle = { settingsUnchanged: boolean; trySubmit: () => Promise<CreateBotInput | null> };

type OuterTab = 'basic' | 'activation' | 'completion' | 'strategy';
type StratTab = 'entry' | 'matrix' | 'params';

// Hedge activation/deactivation config
type HedgeActivation = {
  act_type:          number;          // 0=last_order%, 1=drawdown%, 2=pnl$, 3=roi%
  act_value:         number;
  force_activation:  boolean;         // bypass act_type/act_value — open hedge immediately
  close_type:        number;          // 0=at_cycle_end, 1=max_loss$
  close_value:       number;
  deact_close_type:  number;          // 0=pnl$, 1=roi%, 2=breakeven
  deact_close_value: number;
  breakeven_profit:  number;          // profit target for deact_close_type=2 (0 = true breakeven)
  profit_lazy:       boolean;
  profit_lazy_pct:   number;
  deact_type:        number;          // 0=drawdown%, 1=pnl$, 2=roi%, 3=last_order%, 4=wait_pair
  deact_value:       number;
};

// Minimal bot descriptor for the bot filter picker.
type BotOption = { id: string; name: string; avatarUrl?: string };

// ─── Constants ─────────────────────────────────────────────────────────────────

const ACT_TYPES  = ['От последнего ордера Main', 'Просадка Main-позиции', 'PNL Main-позиции', 'ROI Main-позиции'];
const ACT_UNITS  = ['%', '%', '$', '%'];

const CLOSE_TYPES = ['По завершению цикла', 'Принять убыток не более, $', 'Приостановить и восстановить'];

const DEACT_CLOSE_TYPES = ['PNL (общий), USDT', 'ROI (общий), %', 'В безубыток'];

const DEACT_TYPES = [
  'Просадка Main-позиции',
  'PNL Main-позиции',
  'ROI Main-позиции',
  'От последнего ордера Main-позиции',
  'Ожидать парного закрытия',
];
const DEACT_UNITS = ['%', '$', '%', '%', ''];

// ─── Defaults ──────────────────────────────────────────────────────────────────

function defaultHedgeAct(s?: StrategyConfig): HedgeActivation {
  return {
    act_type:          s?.hedge_act_type          ?? 1,
    act_value:         s?.hedge_act_value          ?? -4,
    force_activation:  s?.hedge_force_activation   ?? false,
    close_type:        s?.hedge_close_type         ?? 0,
    close_value:       s?.hedge_close_value        ?? 10,
    deact_close_type:  s?.hedge_deact_close_type   ?? 0,
    deact_close_value: s?.hedge_deact_close_value  ?? 50,
    breakeven_profit:  s?.hedge_breakeven_profit   ?? 0,
    profit_lazy:       s?.hedge_profit_lazy        ?? false,
    profit_lazy_pct:   s?.hedge_profit_lazy_pct    ?? 2,
    deact_type:        s?.hedge_deact_type         ?? 0,
    deact_value:       s?.hedge_deact_value        ?? 3,
  };
}

const DEFAULT_MATRIX_LEVELS: MatrixLevel[] = [
  { direction: 'below', price_step_pct: -1.5, size_pct: 5,  stop_pct: -3.0, stop_cond_pct: -1.0, stop_replace_pct: -0.5, tp_pct: 2.5 },
  { direction: 'below', price_step_pct: -3.0, size_pct: 8,  stop_pct: -2.5, stop_cond_pct: null,  stop_replace_pct: null,  tp_pct: 3.5 },
  { direction: 'below', price_step_pct: -5.0, size_pct: 12, stop_pct: null,  stop_cond_pct: null,  stop_replace_pct: null,  tp_pct: 4.0 },
  { direction: 'above', price_step_pct: 2.0,  size_pct: 5,  stop_pct: -3.5, stop_cond_pct: -1.0, stop_replace_pct: -0.5, tp_pct: 3.0 },
  { direction: 'above', price_step_pct: 4.0,  size_pct: 8,  stop_pct: -3.0, stop_cond_pct: -1.5, stop_replace_pct: -1.5, tp_pct: 4.5 },
];
const DEFAULT_MATRIX_ENTRY: MatrixEntryLevel = {
  price_step_pct: null, size_pct: 10, stop_pct: -5.0, stop_cond_pct: -2.0, stop_replace_pct: 1.0, tp_pct: 2.0,
};

// ALS trigger_type: mirrors the first two ACT_TYPES entries (last-order% / avg-entry%)
// — ALS deliberately has no PNL$/ROI% trigger kinds (see design spec, "Price-distance
// thresholds, not ROI").
const ALS_TRIGGER_TYPES = ['От последнего ордера', 'От ТВХ Main'];

// Worked example straight from the design spec's "target-based hedge sizing" section:
// -10%→30%, -30%→50%, -60%→80% of main's current live volume.
const DEFAULT_ALS_THRESHOLDS: AlsThreshold[] = [
  { trigger_type: 1, trigger_pct: -10, target_hedge_pct: 30 },
  { trigger_type: 1, trigger_pct: -30, target_hedge_pct: 50 },
  { trigger_type: 1, trigger_pct: -60, target_hedge_pct: 80 },
];

function defaultStratConfig(bot?: BotType): StrategyConfig {
  const s = bot?.strategyConfig ?? {};
  return {
    bot_kind:                'hedge',
    auto_agree_bybit_stock_metals: s.auto_agree_bybit_stock_metals,
    bybit_stock_metals_account_id: s.bybit_stock_metals_account_id,
    symbol:                  s.symbol                  ?? 'BTCUSDT',
    category:                s.category                ?? 'linear',
    direction:               s.direction               ?? 'both',
    strategy_type:           s.strategy_type           ?? 'matrix',
    entry_order_type:        s.entry_order_type        ?? 'limit',
    leverage:                s.leverage                ?? 5,
    margin_type:             s.margin_type             ?? 'isolated',
    hedge_mode:              s.hedge_mode              ?? true,
    grid_size_usdt:          s.grid_size_usdt          ?? 100,
    grid_active:             s.grid_active             ?? 0,
    max_stop_active:         s.max_stop_active         ?? 0,
    signal_configs:          (s.signal_configs          as SignalConfig[]) ?? [],
    activation_signals:      (s.activation_signals      as SignalConfig[]) ?? [],
    after_stop_mode:         s.after_stop_mode         ?? 'restart',
    max_cycles:              s.max_cycles              ?? 0,
    // Matrix
    matrix_levels:           s.matrix_levels           ?? DEFAULT_MATRIX_LEVELS,
    matrix_entry_level:      s.matrix_entry_level      ?? DEFAULT_MATRIX_ENTRY,
    safe_zone_pct:           s.safe_zone_pct           ?? 1.5,
    protected_build:         s.protected_build         ?? false,
    matrix_rebuild_on_sl:    s.matrix_rebuild_on_sl    ?? false,
    matrix_rebuild_from_entry: s.matrix_rebuild_from_entry ?? false,
    relative_slots:          s.relative_slots          ?? false,
    size_as_main:            s.size_as_main            ?? false,
    hedge_tp_main_mode:      s.hedge_tp_main_mode      ?? 'cancel',
    // ALS
    als_thresholds:          s.als_thresholds          ?? DEFAULT_ALS_THRESHOLDS,
    unsafe_hedge_min_pct:    s.unsafe_hedge_min_pct    ?? 0,
    unsafe_hedge_max_pct:    s.unsafe_hedge_max_pct    ?? 80,
    stop_market_size_k:      s.stop_market_size_k      ?? 1,
    tp_control_enabled:      s.tp_control_enabled      ?? false,
    initial_stop_be_pct:     s.initial_stop_be_pct     ?? null,
    als_stop_cond_pct:       s.als_stop_cond_pct       ?? 3,
    als_stop_replace_pct:    s.als_stop_replace_pct    ?? 1,
  };
}

// ─── Image compression ─────────────────────────────────────────────────────────

function compressImage(file: File, maxPx = 300, quality = 0.82): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxPx / Math.max(img.width, img.height));
      const w = Math.round(img.width  * scale);
      const h = Math.round(img.height * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d')!.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    img.src = url;
  });
}

// ─── HedgeBotForm ──────────────────────────────────────────────────────────────

export const HedgeBotForm = forwardRef<HedgeBotFormHandle, Props>(function HedgeBotForm(
  { bot, onSubmit, onClose, mode = 'user', takenSymbols, embedded = false, hideFilters = false, resetStatsDecisionRef }, ref
) {
  const { isAdmin } = useAuth();
  const [outerTab, setOuterTab] = useState<OuterTab>(embedded ? 'activation' : 'basic');
  const [stratTab, setStratTab] = useState<StratTab>('entry');

  // Basic fields
  const [name,            setName]            = useState(bot?.name            ?? '');
  const [description,     setDescription]     = useState(bot?.description     ?? '');
  const [fullDescription, setFullDescription] = useState(bot?.fullDescription ?? '');
  const [isPublic,        setIsPublic]        = useState(bot?.isPublic        ?? false);
  const [avatarUrl,       setAvatarUrl]       = useState<string>(bot?.avatarUrl ?? '');
  const [autoMode,        setAutoMode]        = useState(bot?.autoMode        ?? false);
  const [maxStrategies,         setMaxStrategies]         = useState(bot?.maxStrategies         ?? 0);
  const [maxLongStrategies,     setMaxLongStrategies]     = useState(bot?.maxLongStrategies     ?? 0);
  const [maxShortStrategies,    setMaxShortStrategies]    = useState(bot?.maxShortStrategies    ?? 0);
  const [maxMarginUsdt,         setMaxMarginUsdt]         = useState(bot?.maxMarginUsdt         ?? 0);
  const [maxSymConsecutiveRuns, setMaxSymConsecutiveRuns] = useState(bot?.maxSymConsecutiveRuns ?? 0);

  // Hedge activation config
  const [ha, setHa] = useState<HedgeActivation>(defaultHedgeAct(bot?.strategyConfig));
  const patchHa = (p: Partial<HedgeActivation>) => setHa(prev => ({ ...prev, ...p }));

  // Strategy config
  const [config, setConfig] = useState<StrategyConfig>(defaultStratConfig(bot));
  const patch = (p: Partial<StrategyConfig>) => setConfig(c => ({ ...c, ...p }));

  const [whitelist,     setWhitelist]     = useState<string[]>(bot?.symbolWhitelist ?? []);
  const [blacklist,     setBlacklist]     = useState<string[]>(bot?.symbolBlacklist ?? []);

  // Bot whitelist / blacklist (by bot ID)
  const [botWhitelist,    setBotWhitelist]    = useState<string[]>(
    (bot?.strategyConfig?.hedge_bot_whitelist ?? []) as string[],
  );
  const [botBlacklist,    setBotBlacklist]    = useState<string[]>(
    (bot?.strategyConfig?.hedge_bot_blacklist ?? []) as string[],
  );
  const [availableBots,   setAvailableBots]   = useState<BotOption[]>([]);

  const [actValDraft,        setActValDraft]        = useState<string | null>(null);
  const [closeValDraft,      setCloseValDraft]      = useState<string | null>(null);
  const [deactCloseValDraft, setDeactCloseValDraft] = useState<string | null>(null);
  const [breakevenProfitDraft, setBreakevenProfitDraft] = useState<string | null>(null);
  const [deactValDraft,      setDeactValDraft]      = useState<string | null>(null);

  const [sizeAsMain,   setSizeAsMain]   = useState<boolean>(bot?.strategyConfig?.size_as_main ?? false);
  const [leverageMax,  setLeverageMax]  = useState(false);

  // Rescue Bot state
  const [rescueEnabled,      setRescueEnabled]      = useState(bot?.strategyConfig?.rescue_partial_close_enabled ?? false);
  const [rescuePriceMovePct, setRescuePriceMovePct] = useState<number | null>(bot?.strategyConfig?.rescue_trigger_price_move_pct ?? null);
  const [rescueHedgePriceMovePct, setRescueHedgePriceMovePct] = useState<number | null>(bot?.strategyConfig?.rescue_trigger_hedge_price_move_pct ?? null);
  const [rescuePriceLevel,   setRescuePriceLevel]   = useState<number | null>(bot?.strategyConfig?.rescue_trigger_price_level ?? null);
  const [rescueAccumMin,     setRescueAccumMin]      = useState<number | null>(bot?.strategyConfig?.rescue_trigger_accumulated_min_usdt ?? null);
  const [rescueSignalConfigs, setRescueSignalConfigs] = useState<SignalConfig[]>((bot?.strategyConfig?.rescue_trigger_signal as SignalConfig[] | null) ?? []);
  const [rescueIntervalSec,  setRescueIntervalSec]  = useState(bot?.strategyConfig?.rescue_min_interval_sec ?? 300);
  // Строковые буферы для rescue-полей (позволяют вводить отрицательные числа и промежуточные состояния)
  const [rescuePriceMovePctStr,      setRescuePriceMovePctStr]      = useState(String(bot?.strategyConfig?.rescue_trigger_price_move_pct ?? -5));
  const [rescueHedgePriceMovePctStr, setRescueHedgePriceMovePctStr] = useState(String(bot?.strategyConfig?.rescue_trigger_hedge_price_move_pct ?? -2));
  const [rescuePriceLevelStr,        setRescuePriceLevelStr]        = useState(String(bot?.strategyConfig?.rescue_trigger_price_level ?? 0));
  const [rescueAccumMinStr,          setRescueAccumMinStr]          = useState(String(bot?.strategyConfig?.rescue_trigger_accumulated_min_usdt ?? 20));

  const [submitting,            setSubmitting]            = useState(false);
  const [submitError,           setSubmitError]           = useState<string | null>(null);
  const [submitWarnings,        setSubmitWarnings]        = useState<string[]>([]);
  const [showResetStatsConfirm, setShowResetStatsConfirm] = useState(false);
  // Set by the reset-stats dialog: true = wipe the bot's trade history on this save.
  const resetStatsRef = useRef(false);
  // The reset dialog was answered this save attempt — continue to the next question (apply to
  // active strategies) instead of submitting straight away, and don't re-ask the reset one.
  const resetAnsweredRef = useRef(false);
  const [showApplyActiveConfirm, setShowApplyActiveConfirm] = useState(false);
  const applyActiveDecisionRef = useRef<boolean | null>(null);
  const [instrInfo,   setInstrInfo]   = useState<InstrumentConstraints | null>(null);
  const [minLotEnabled, setMinLotEnabled] = useState(false);

  const { selectedAccountId, selectedPaperId } = useSelectedAccount();
  const stockMetalsConsent = stockMetalsConsentFields(config, selectedAccountId);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showIconPicker, setShowIconPicker] = useState(false);
  // Defaults to "bybit" until resolved — see BotForm.tsx's identical pattern.
  const [accountExchange, setAccountExchange] = useState('bybit');

  useEffect(() => {
    let cancelled = false;
    listAccounts()
      .then(accs => {
        if (cancelled) return;
        const acc = accs.find(a => a.id === selectedAccountId);
        setAccountExchange(acc?.exchange || 'bybit');
      })
      .catch(() => {});
    return () => { cancelled = true };
  }, [selectedAccountId]);

  useEffect(() => {
    const fn = (e: KeyboardEvent) => e.key === 'Escape' && !e.defaultPrevented && onClose();
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [onClose]);

  useEffect(() => {
    if (outerTab === 'activation') {
      if (availableBots.length === 0) {
        apiClient
          .get<{ catalog: Record<string, unknown>[]; mine: Record<string, unknown>[] }>('/bots')
          .then(res => {
            const toOption = (b: Record<string, unknown>): BotOption => ({
              id:        b.id        as string,
              name:      b.name      as string,
              avatarUrl: (b.avatarUrl as string) || undefined,
            });
            // Include both mine and catalog so that whitelist tags can resolve
            // bot names even when the bot belongs to a different user.
            const seen = new Set<string>();
            const list: BotOption[] = [];
            for (const b of [...res.data.mine, ...res.data.catalog].map(toOption)) {
              if (b.id === bot?.id || seen.has(b.id)) continue;
              seen.add(b.id);
              list.push(b);
            }
            setAvailableBots(list);
          })
          .catch(() => {});
      }
    }
  }, [outerTab]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    getInstrumentConstraints('BTCUSDT', config.category ?? 'linear', accountExchange)
      .then(setInstrInfo).catch(() => setInstrInfo(null));
  }, [config.category, accountExchange]);

  // Apply admin-configured defaults for new bots
  useEffect(() => {
    if (bot) return
    getStrategyDefaults().then(defaults => {
      const d = defaults.bot_hedge
      if (!d) return
      setConfig(c => {
        const o: Partial<typeof c> = {}
        if (d.leverage !== undefined)      o.leverage      = d.leverage
        if (d.grid_size_usdt !== undefined) o.grid_size_usdt = d.grid_size_usdt
        if (d.entry_order_type !== undefined) o.entry_order_type = d.entry_order_type
        if (d.margin_type !== undefined)   o.margin_type   = d.margin_type
        if (d.grid_active !== undefined)   o.grid_active   = d.grid_active
        if (d.max_stop_active !== undefined) o.max_stop_active = d.max_stop_active
        if (d.after_stop_mode !== undefined) o.after_stop_mode = d.after_stop_mode
        if (d.max_cycles !== undefined)    o.max_cycles    = d.max_cycles
        if (d.safe_zone_pct !== undefined) o.safe_zone_pct = d.safe_zone_pct
        if (d.protected_build !== undefined) o.protected_build = d.protected_build
        if (d.matrix_rebuild_on_sl !== undefined) o.matrix_rebuild_on_sl = d.matrix_rebuild_on_sl
        if (d.matrix_rebuild_from_entry !== undefined) o.matrix_rebuild_from_entry = d.matrix_rebuild_from_entry
        if (d.relative_slots !== undefined) o.relative_slots = d.relative_slots
        if (d.matrix_levels)       o.matrix_levels       = d.matrix_levels
        if (d.matrix_entry_level)  o.matrix_entry_level  = d.matrix_entry_level
        return { ...c, ...o }
      })
      if (d.hedge_act_type !== undefined || d.hedge_act_value !== undefined ||
          d.hedge_force_activation !== undefined || d.hedge_close_type !== undefined ||
          d.hedge_deact_close_type !== undefined || d.hedge_deact_type !== undefined) {
        setHa(prev => ({
          ...prev,
          ...(d.hedge_act_type !== undefined ? { act_type: d.hedge_act_type } : {}),
          ...(d.hedge_act_value !== undefined ? { act_value: d.hedge_act_value } : {}),
          ...(d.hedge_force_activation !== undefined ? { force_activation: d.hedge_force_activation } : {}),
          ...(d.hedge_close_type !== undefined ? { close_type: d.hedge_close_type } : {}),
          ...(d.hedge_close_value !== undefined ? { close_value: d.hedge_close_value } : {}),
          ...(d.hedge_deact_close_type !== undefined ? { deact_close_type: d.hedge_deact_close_type } : {}),
          ...(d.hedge_deact_close_value !== undefined ? { deact_close_value: d.hedge_deact_close_value } : {}),
          ...(d.hedge_profit_lazy !== undefined ? { profit_lazy: d.hedge_profit_lazy } : {}),
          ...(d.hedge_profit_lazy_pct !== undefined ? { profit_lazy_pct: d.hedge_profit_lazy_pct } : {}),
          ...(d.hedge_deact_type !== undefined ? { deact_type: d.hedge_deact_type } : {}),
          ...(d.hedge_deact_value !== undefined ? { deact_value: d.hedge_deact_value } : {}),
        }))
      }
    }).catch(() => {})
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (minLotEnabled && instrInfo && instrInfo.min_order_usdt > 0) {
      patch({ grid_size_usdt: instrInfo.min_order_usdt });
    }
  }, [minLotEnabled, instrInfo]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleAvatarFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try { setAvatarUrl(await compressImage(file)); } catch {}
    e.target.value = '';
  }

  // ── ALS threshold-table helpers ──────────────────────────────────────────────
  const alsThresholds = config.als_thresholds ?? DEFAULT_ALS_THRESHOLDS;
  const alsExchangeOrders = config.als_exchange_orders ?? false;

  function addAlsThreshold() {
    const last = alsThresholds[alsThresholds.length - 1];
    const nv: AlsThreshold = {
      trigger_type: last?.trigger_type ?? 1,
      trigger_pct: last ? +(last.trigger_pct - 10).toFixed(1) : -10,
      target_hedge_pct: last ? +(last.target_hedge_pct + 20).toFixed(1) : 30,
    };
    patch({ als_thresholds: [...alsThresholds, nv] });
  }
  function removeAlsThreshold(idx: number) {
    if (alsThresholds.length <= 1) return;
    patch({ als_thresholds: alsThresholds.filter((_, i) => i !== idx) });
  }
  function updateAlsThreshold(idx: number, field: keyof AlsThreshold, value: number) {
    patch({ als_thresholds: alsThresholds.map((t, i) => i === idx ? { ...t, [field]: value } : t) });
  }

  // ── Matrix helpers ───────────────────────────────────────────────────────────
  const matrixLevels     = config.matrix_levels     ?? DEFAULT_MATRIX_LEVELS;
  const matrixEntryLevel = config.matrix_entry_level ?? DEFAULT_MATRIX_ENTRY;
  const aboveLevels = matrixLevels.filter(l => l.direction === 'above');
  const belowLevels = matrixLevels.filter(l => l.direction === 'below');

  function addAboveLevel() {
    const last = aboveLevels[aboveLevels.length - 1];
    const nv: MatrixLevel = {
      direction: 'above',
      price_step_pct: last ? +(last.price_step_pct + 2).toFixed(1) : 2.0,
      size_pct: last ? +(last.size_pct + 2).toFixed(1) : 5,
      stop_pct: null, stop_cond_pct: null, stop_replace_pct: null, tp_pct: null,
    };
    patch({ matrix_levels: [...matrixLevels, nv] });
  }
  function addBelowLevel() {
    const last = belowLevels[belowLevels.length - 1];
    const nv: MatrixLevel = {
      direction: 'below',
      price_step_pct: last ? +(last.price_step_pct - 1.5).toFixed(1) : -1.5,
      size_pct: last ? +(last.size_pct + 3).toFixed(1) : 5,
      stop_pct: null, stop_cond_pct: null, stop_replace_pct: null, tp_pct: null,
    };
    patch({ matrix_levels: [...matrixLevels, nv] });
  }
  function removeMatrixLevel(direction: 'above' | 'below', idx: number) {
    const dirLevels = matrixLevels.filter(l => l.direction === direction);
    if (dirLevels.length <= 1) return;
    let removed = false;
    patch({ matrix_levels: matrixLevels.filter(l => {
      if (l.direction !== direction) return true;
      const thisIdx = matrixLevels.filter(x => x.direction === direction).indexOf(l);
      if (thisIdx === idx && !removed) { removed = true; return false; }
      return true;
    }) });
  }
  function updateMatrixLevel(direction: 'above' | 'below', idx: number, field: keyof MatrixLevel, value: number | string | boolean | null) {
    let cnt = 0;
    patch({ matrix_levels: matrixLevels.map(l => {
      if (l.direction !== direction) return l;
      if (cnt++ === idx) return { ...l, [field]: value };
      return l;
    }) });
  }
  function updateEntryLevel(field: keyof MatrixEntryLevel, value: number | null | string | boolean) {
    patch({ matrix_entry_level: { ...matrixEntryLevel, [field]: value } });
  }

  const matrixLevelErrors = matrixLevels.map(l => ({
    price_step_pct: l.direction === 'above' && l.price_step_pct <= 0 ? 'Должно быть положительным'
                  : l.direction === 'below' && l.price_step_pct >= 0 ? 'Должно быть отрицательным' : null,
    size_pct: l.size_pct <= 0 ? 'Объём > 0' : null,
    stop_pct: l.stop_pct !== null && l.stop_pct >= 0 ? 'Стоп отрицательным' : null,
  }));
  const matrixEntryErrors = {
    size_pct: matrixEntryLevel.size_pct <= 0 ? 'Объём > 0' : null,
    stop_pct: matrixEntryLevel.stop_pct !== null && matrixEntryLevel.stop_pct >= 0 ? 'Стоп отрицательным' : null,
  };

  // When embedded, MultiBotForm calls trySubmit() instead of this form driving its own
  // onSubmit/onClose — see BotForm.tsx's pendingResolveRef for the identical pattern.
  const pendingResolveRef = useRef<((v: CreateBotInput | null) => void) | null>(null);
  function resolveEmbedded(v: CreateBotInput | null) {
    pendingResolveRef.current?.(v);
    pendingResolveRef.current = null;
  }

  function buildPayload(): CreateBotInput {
    return { ...buildPayloadBase(), resetStats: resetStatsDecisionRef?.current ?? resetStatsRef.current };
  }

  function buildPayloadBase(): CreateBotInput {
    const totalMatrixLevels = aboveLevels.length + 1 + belowLevels.length;
    return {
      name: name.trim(),
      description: description.trim(),
      fullDescription: fullDescription.trim() || undefined,
      isPublic,
      avatarUrl: avatarUrl || undefined,
      symbolWhitelist: whitelist,
      symbolBlacklist: blacklist,
      strategyConfig: {
        ...config,
        ...stockMetalsConsent,
        bot_kind:      'hedge',
        strategy_type: config.strategy_type ?? 'matrix',
        // grid_levels/grid_step_pct are matrix-only derived values — harmless no-ops for
        // ALS (pkg/strategy's als.go seeds strategy_levels rows from als_thresholds, never
        // from grid_levels/grid_step_pct; see docs/superpowers/plans/2026-10-18-als-hedge-engine-core.md).
        grid_levels:   totalMatrixLevels,
        grid_step_pct: belowLevels[0]?.price_step_pct ?? aboveLevels[0]?.price_step_pct ?? 0,
        signal_filter: false,
        hedge_act_type:          ha.act_type,
        hedge_act_value:         ha.act_value,
        hedge_force_activation:  ha.force_activation,
        hedge_close_type:        ha.close_type,
        hedge_close_value:       ha.close_value,
        hedge_deact_close_type:  ha.deact_close_type,
        hedge_deact_close_value: ha.deact_close_value,
        hedge_breakeven_profit:  ha.breakeven_profit,
        hedge_profit_lazy:       ha.profit_lazy,
        hedge_profit_lazy_pct:   ha.profit_lazy_pct,
        hedge_deact_type:        ha.deact_type,
        hedge_deact_value:       ha.deact_value,
        hedge_bot_whitelist:     botWhitelist,
        hedge_bot_blacklist:     botBlacklist,
        size_as_main:            sizeAsMain,
        rescue_partial_close_enabled:       rescueEnabled,
        rescue_trigger_price_move_pct:       rescueEnabled && rescuePriceMovePct !== null ? rescuePriceMovePct : undefined,
        rescue_trigger_hedge_price_move_pct: rescueEnabled && rescueHedgePriceMovePct !== null ? rescueHedgePriceMovePct : undefined,
        rescue_trigger_price_level:         rescueEnabled && rescuePriceLevel !== null ? rescuePriceLevel : undefined,
        rescue_trigger_accumulated_min_usdt: rescueEnabled && rescueAccumMin !== null ? rescueAccumMin : undefined,
        rescue_trigger_signal:              rescueEnabled && rescueSignalConfigs.length > 0 ? rescueSignalConfigs : undefined,
        rescue_min_interval_sec:            rescueIntervalSec,
      },
      maxStrategies,
      maxLongStrategies,
      maxShortStrategies,
      maxMarginUsdt,
      maxSymConsecutiveRuns,
      accountId: selectedAccountId || null,
      autoMode,
      ...(applyActiveDecisionRef.current !== null ? { applyToActive: applyActiveDecisionRef.current } : {}),
    };
  }

  // Core submit — runs after all confirmations are resolved.
  const doSubmit = async () => {
    if (embedded) {
      resolveEmbedded(buildPayload());
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    setSubmitWarnings([]);
    try {
      const result = await onSubmit(buildPayload());
      const warnings = (result as { warnings?: string[] })?.warnings ?? [];
      if (warnings.length > 0) {
        setSubmitWarnings(warnings);
      } else {
        onClose();
      }
    } catch (e) {
      // Submit failed — don't silently reuse this decision on retry; re-ask (if still
      // relevant) since the user may have changed strategy fields in the meantime.
      applyActiveDecisionRef.current = null;
      resetAnsweredRef.current = false;
      setSubmitError(e instanceof Error ? e.message : 'Неизвестная ошибка');
    } finally {
      setSubmitting(false);
    }
  };

  const settingsKey = JSON.stringify({ ...buildPayload(), avatarUrl: undefined });
  const initialSettings = useRef(settingsKey);
  const handleSubmit = async () => {
    if (!embedded && bot &&
        avatarUrl !== (bot.avatarUrl ?? '') && settingsKey === initialSettings.current) {
      setSubmitting(true);
      setSubmitError(null);
      try {
        await onSubmit({ name: bot.name, avatarUrl });
        onClose();
      } catch (error) {
        setSubmitError(error instanceof Error ? error.message : 'Не удалось сохранить иконку');
      } finally {
        setSubmitting(false);
      }
      return;
    }
    // Мультибот owns name itself (Основное tab hidden when embedded, see outerTabs below)
    // and overwrites it in the merged payload — this form's own copy never gets edited.
    if (!embedded && !name.trim()) { resolveEmbedded(null); return; }

    // Warn about stats reset when editing a bot that already has trade history.
    if (bot && (bot.tradesTotal ?? 0) > 0 && resetStatsDecisionRef?.current == null && !resetAnsweredRef.current) {
      setShowResetStatsConfirm(true);
      return;
    }

    // Ask whether to cascade the new template into the bot's currently open strategies.
    // Skipped when embedded (part of a МультиБот save) — MultiBotForm asks this once for
    // both legs combined instead, see Task 7.
    if (!embedded && applyActiveDecisionRef.current === null &&
        bot && (bot.activeStrategiesCount ?? 0) > 0 &&
        hasSyncableDiff(buildPayload().strategyConfig ?? {}, bot.strategyConfig ?? {})) {
      setShowApplyActiveConfirm(true);
      return;
    }
    await doSubmit();
  };

  const handleApplyActiveConfirm = (apply: boolean) => {
    applyActiveDecisionRef.current = apply;
    setShowApplyActiveConfirm(false);
    void handleSubmit();
  };

  useImperativeHandle(ref, () => ({
    settingsUnchanged: settingsKey === initialSettings.current,
    trySubmit: () => new Promise<CreateBotInput | null>(resolve => {
      pendingResolveRef.current = resolve;
      void handleSubmit();
    }),
  }));

  const outerTabs: { id: OuterTab; label: string }[] = [
    ...(embedded ? [] : [{ id: 'basic' as const, label: 'Основное' }]),
    { id: 'activation', label: 'Активация'  },
    { id: 'completion', label: 'Завершение' },
    { id: 'strategy',   label: 'Стратегия'  },
  ];
  const isAls = config.strategy_type === 'als';
  const stratTabs: { id: StratTab; label: string }[] = [
    { id: 'entry',  label: '1. Базовые'   },
    { id: 'matrix', label: isAls ? '2. Пороги' : '2. Матрица' },
    { id: 'params', label: '3. Параметры' },
  ];

  return (
    <div className={embedded ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'fixed inset-0 z-[100] flex items-center justify-center overflow-auto bg-[rgba(8,11,18,.78)] p-6 backdrop-blur'}>
      <div className={embedded ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'flex max-h-[calc(100vh-48px)] w-full max-w-[680px] flex-col overflow-hidden rounded-[18px] border border-white/[.08] bg-[#0c1018] shadow-[0_32px_80px_-16px_rgba(0,0,0,.7)]'}>

        {/* ── header ── */}
        {!embedded && (
        <div className="flex items-center gap-3 border-b border-white/[.06] px-5 py-4">
          <div className="h-9 w-9 shrink-0 overflow-hidden rounded-[9px] border border-amber-500/30">
            {avatarUrl
              ? <img src={avatarUrl} alt="" className="h-full w-full object-cover" />
              : <div className="flex h-full w-full items-center justify-center bg-amber-900/[.20] text-amber-500"><Shield size={16} strokeWidth={2} /></div>
            }
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-[16px] font-bold tracking-tight text-slate-50">
              {bot ? 'Редактировать HedgeBot' : 'Создать HedgeBot'}
            </h2>
            <p className="text-[11px] text-slate-400">{bot ? bot.name : 'Новый хедж-бот'}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-[30px] w-[30px] items-center justify-center rounded-md border border-white/[.08] bg-white/[.04] text-slate-300 hover:bg-white/[.08]"
          >
            <X size={14} />
          </button>
        </div>
        )}

        {/* ── outer tabs ── */}
        <div className="flex border-b border-white/[.06] px-5">
          {outerTabs.map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => setOuterTab(t.id)}
              className={
                'relative mr-4 py-3 text-[12px] font-semibold transition-colors ' +
                (outerTab === t.id ? 'text-slate-50' : 'text-slate-400 hover:text-slate-200')
              }
            >
              {t.label}
              {outerTab === t.id && (
                <span className="absolute bottom-0 left-0 right-0 h-[2px] rounded-full bg-amber-500" />
              )}
            </button>
          ))}
        </div>

        {/* ── body ── */}
        <div className="min-h-0 flex-1 overflow-auto p-5">

          {/* ═══════════════════════════ BASIC ═══════════════════════════════ */}
          {outerTab === 'basic' && (
            <div className="flex flex-col gap-4">

              {/* Avatar */}
              <div className="flex items-center gap-4">
                <div className="relative shrink-0 group">
                  <div className="h-[72px] w-[72px] overflow-hidden rounded-[14px] border border-white/[.08] bg-black/[.3]">
                    {avatarUrl
                      ? <img src={avatarUrl} alt="avatar" className="h-full w-full object-cover" />
                      : <div className="flex h-full w-full items-center justify-center text-slate-600">
                          <Shield size={26} strokeWidth={1.5} />
                        </div>
                    }
                  </div>
                  <div
                    onClick={() => fileInputRef.current?.click()}
                    className="absolute inset-0 flex cursor-pointer items-center justify-center rounded-[14px] bg-black/55 opacity-0 transition-opacity group-hover:opacity-100"
                  >
                    <Camera size={18} className="text-white" />
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={handleAvatarFile}
                  />
                </div>

                <div className="flex flex-1 flex-col gap-2">
                  <Field label="Название" required>
                    <input
                      type="text"
                      value={name}
                      onChange={e => setName(e.target.value.slice(0, 30))}
                      placeholder="My HedgeBot"
                      className={inputCls}
                      maxLength={30}
                    />
                  </Field>
                  <div className="relative flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-white/[.08] bg-white/[.04] px-3 py-1 text-[11px] font-semibold text-slate-300 hover:bg-white/[.08]"
                    >
                      <Camera size={11} /> Загрузить
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowIconPicker(v => !v)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-white/[.08] bg-white/[.04] px-3 py-1 text-[11px] font-semibold text-slate-300 hover:bg-white/[.08]"
                    >
                      <Smile size={11} /> Иконки
                    </button>
                    {avatarUrl && (
                      <button
                        type="button"
                        onClick={() => setAvatarUrl('')}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-rose-400 hover:text-rose-300"
                      >
                        <Trash2 size={11} /> Удалить
                      </button>
                    )}
                    {showIconPicker && (
                      <BotIconPicker
                        value={avatarUrl}
                        onChange={url => setAvatarUrl(url)}
                        onClose={() => setShowIconPicker(false)}
                      />
                    )}
                  </div>
                </div>
              </div>

              <Field label="Краткое описание" hint="Показывается на карточке">
                <div className="relative">
                  <textarea
                    value={description}
                    onChange={e => setDescription(e.target.value.slice(0, 120))}
                    placeholder="Хеджирование Main-позиции при просадке"
                    rows={2}
                    className={`${inputCls} resize-none`}
                    maxLength={120}
                  />
                  <span className="pointer-events-none absolute right-3 bottom-2 text-[10px] text-slate-600">
                    {description.length}/120
                  </span>
                </div>
              </Field>

              <Field label="Подробное описание" hint="Полное описание бота">
                <div className="relative">
                  <textarea
                    value={fullDescription}
                    onChange={e => setFullDescription(e.target.value.slice(0, 2000))}
                    placeholder="Опишите логику и условия активации хеджа..."
                    rows={4}
                    className={`${inputCls} resize-none`}
                    maxLength={2000}
                  />
                  <span className="pointer-events-none absolute right-3 bottom-2 text-[10px] text-slate-600">
                    {fullDescription.length}/2000
                  </span>
                </div>
              </Field>

              {mode !== 'admin' && !bot?.sourceBotId && (
                <div className="flex items-center justify-between rounded-lg border border-white/[.06] bg-white/[.02] px-4 py-3">
                  <div>
                    <div className="text-[13px] font-semibold text-slate-200">Публичный бот</div>
                    <div className="mt-0.5 text-[11px] text-slate-400">Другие пользователи смогут подписаться</div>
                  </div>
                  <button type="button" onClick={() => setIsPublic(v => !v)} className="text-slate-400">
                    {isPublic
                      ? <ToggleRight size={28} className="text-amber-400" />
                      : <ToggleLeft size={28} />}
                  </button>
                </div>
              )}

              {/* Авто-режим */}
              <div className="rounded-lg border border-white/[.06] bg-white/[.02]">
                <div className="flex items-center justify-between px-4 py-3">
                  <div>
                    <div className="text-[13px] font-semibold text-slate-200">Авто-режим</div>
                    <div className="mt-0.5 text-[11px] text-slate-400">
                      Хедж открывается автоматически при выполнении условий активации
                    </div>
                  </div>
                  <button type="button" onClick={() => setAutoMode(v => !v)} className="text-slate-400">
                    {autoMode
                      ? <ToggleRight size={28} className="text-emerald-400" />
                      : <ToggleLeft size={28} />}
                  </button>
                </div>
                <div className="flex items-center justify-between border-t border-white/[.05] px-4 py-2.5">
                  <div>
                    <div className="text-[12px] font-medium text-slate-300">Удалять стратегию после завершения</div>
                    <div className="text-[11px] text-slate-500">
                      {config.after_stop_mode === 'delete'
                        ? 'Хедж удаляется — можно открыть новый при следующей активации'
                        : 'Хедж перезапускается автоматически'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => patch({ after_stop_mode: config.after_stop_mode === 'delete' ? 'restart' : 'delete' })}
                    className="ml-4 shrink-0 text-slate-400"
                  >
                    {config.after_stop_mode === 'delete'
                      ? <ToggleRight size={26} className="text-amber-400" />
                      : <ToggleLeft size={26} />}
                  </button>
                </div>
              </div>

              {/* Ограничения */}
              <div>
                <div className="mb-3 flex items-center gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Ограничения</span>
                  <div className="h-px flex-1 bg-white/[.05]" />
                </div>
                <div className="mb-3 rounded-md border border-amber-900/40 bg-amber-900/[.12] px-3 py-2 text-[11px] leading-snug text-amber-400/90">
                  HedgeBot открывает только один хедж-ордер к уже существующей стратегии —
                  эти лимиты здесь не работают как «сколько пар открыть», в отличие от
                  MatrixBot/SignalBot.
                </div>
                <div className="grid grid-cols-3 gap-3 mb-3">
                  <Field label="Всего стратегий" hint="0 = ∞">
                    <input type="number" min={0} step={1} value={maxStrategies}
                      onChange={e => setMaxStrategies(Math.max(0, parseInt(e.target.value) || 0))}
                      className={inputCls} />
                  </Field>
                  <Field label="Макс. лонг" hint="0 = ∞">
                    <input type="number" min={0} step={1} value={maxLongStrategies}
                      onChange={e => setMaxLongStrategies(Math.max(0, parseInt(e.target.value) || 0))}
                      className={`${inputCls} border-emerald-900/40`} />
                  </Field>
                  <Field label="Макс. шорт" hint="0 = ∞">
                    <input type="number" min={0} step={1} value={maxShortStrategies}
                      onChange={e => setMaxShortStrategies(Math.max(0, parseInt(e.target.value) || 0))}
                      className={`${inputCls} border-rose-900/40`} />
                  </Field>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Лимит маржи, USDT" hint="0 — без ограничений">
                    <input type="number" min={0} step={10} value={maxMarginUsdt}
                      onChange={e => setMaxMarginUsdt(Math.max(0, parseFloat(e.target.value) || 0))}
                      className={inputCls} />
                  </Field>
                  <Field label="Повторов подряд" hint="0 = ∞">
                    <input type="number" min={0} step={1} value={maxSymConsecutiveRuns}
                      onChange={e => setMaxSymConsecutiveRuns(Math.max(0, parseInt(e.target.value) || 0))}
                      className={inputCls} />
                  </Field>
                </div>
              </div>

            </div>
          )}

          {/* ═══════════════════════════ ACTIVATION ══════════════════════════ */}
          {outerTab === 'activation' && (
            <div className="flex flex-col gap-5">

              {!hideFilters && (
              <>
              {/* Фильтр по монетам */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="mb-1.5 flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                    Монеты Whitelist
                    <Tip text="Хедж-бот мониторит только позиции по этим символам. Пусто — без ограничений по монетам." />
                  </div>
                  <CoinMultiPicker
                    values={whitelist}
                    onChange={setWhitelist}
                    color="blue"
                    placeholder="Выбрать монеты для whitelist..."
                    takenSymbols={takenSymbols}
                    exchange={accountExchange === 'binance' ? 'binance' : 'bybit'}
                  />
                </div>
                <div>
                  <div className="mb-1.5 flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                    Монеты Blacklist
                    <Tip text="Позиции по этим символам исключены из мониторинга хедж-бота." />
                  </div>
                  <CoinMultiPicker
                    values={blacklist}
                    onChange={setBlacklist}
                    color="red"
                    placeholder="Выбрать монеты для blacklist..."
                    exchange={accountExchange === 'binance' ? 'binance' : 'bybit'}
                  />
                </div>
              </div>

              {/* ── Фильтр ботов ── */}
              <SectionHeader icon="🤖" color="green">Фильтр по ботам</SectionHeader>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="mb-1.5 flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                    Боты Whitelist
                    <Tip text="Хеджировать только позиции от стратегий этих ботов. Пусто — мониторятся позиции любого бота. Ручные позиции (без бота) проходят, если whitelist пуст." />
                  </div>
                  <BotMultiPicker
                    allBots={availableBots}
                    selected={botWhitelist}
                    onChange={setBotWhitelist}
                    color="blue"
                    placeholder="Добавить бот в whitelist..."
                  />
                </div>

                <div>
                  <div className="mb-1.5 flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                    Боты Blacklist
                    <Tip text="Позиции от стратегий этих ботов исключены из мониторинга хеджа. Blacklist имеет приоритет над whitelist." />
                  </div>
                  <BotMultiPicker
                    allBots={availableBots}
                    selected={botBlacklist}
                    onChange={setBotBlacklist}
                    color="red"
                    placeholder="Добавить бот в blacklist..."
                  />
                </div>
              </div>
              </>
              )}

              {/* ── Направление хеджа ── */}
              <div>
                <label className={labelCls}>
                  Направление хеджа
                  <Tip text="Какую позицию хеджировать. Long — хеджируем только лонги (открываем шорт). Short — только шорты (открываем лонг). Both — любую сторону." />
                </label>
                <Toggle
                  options={[
                    { label: 'Long',  value: 'long'  },
                    { label: 'Short', value: 'short' },
                    { label: 'Both',  value: 'both'  },
                  ]}
                  value={config.direction ?? 'both'}
                  onChange={v => patch({ direction: v as StrategyConfig['direction'] })}
                  optionColors={{ long: 'bg-emerald-700 text-white', short: 'bg-rose-700 text-white' }}
                />
              </div>

              {/* ── Секция: Активация ── */}
              <SectionHeader icon="▶" color="amber">Активация хеджа</SectionHeader>
              {accountExchange === 'bybit' && !selectedPaperId && (
                <StockMetalsConsentField
                  accountId={selectedAccountId}
                  enabled={stockMetalsConsent.auto_agree_bybit_stock_metals}
                  onChange={enabled => patch({
                    auto_agree_bybit_stock_metals: enabled,
                    bybit_stock_metals_account_id: enabled ? selectedAccountId : undefined,
                  })}
                />
              )}

              {/* Принудительная активация */}
              <div className="rounded-lg border border-amber-500/20 bg-amber-950/[.12] p-3 space-y-2">
                <div className="flex items-center gap-2.5">
                  <ToggleSwitch
                    enabled={ha.force_activation}
                    onToggle={() => patchHa({ force_activation: !ha.force_activation })}
                  />
                  <span className="flex items-center gap-1 text-[12px] font-semibold text-amber-300">
                    Принудительная активация
                    <Tip text="Хедж открывается немедленно для каждой подходящей позиции — условие активации ниже игнорируется. Фильтры монет, ботов и направления по-прежнему применяются." />
                  </span>
                </div>
                {ha.force_activation && (
                  <p className="pl-11 text-[11px] leading-relaxed text-amber-400/80">
                    Хедж будет открыт сразу при обнаружении позиции. Порог активации ниже не учитывается.
                  </p>
                )}
              </div>

              {/* Условие активации + Закрыть Safe — одна строка.
                  act_type/act_value is the real activation gate in hedge_engine.go
                  (meetsActivationCriteria) for ALS too — als_thresholds only scales the
                  hedge's own size once it's already open, it is not an activation gate —
                  so this cell must stay visible/editable for ALS, not just non-ALS bots. */}
              <div className={`grid gap-3 grid-cols-2${ha.force_activation ? ' opacity-40 pointer-events-none select-none' : ''}`}>
                <div>
                  <label className={labelCls}>
                    Активировать при
                    <Tip text="Условие на Main-позиции, при котором открывается хедж-позиция." />
                  </label>
                  <div className="flex items-stretch gap-1.5">
                    <div className="w-[70%]">
                      <EnumPicker
                        options={ACT_TYPES}
                        value={ha.act_type}
                        onChange={v => patchHa({ act_type: v })}
                      />
                    </div>
                    <div className="flex w-[30%] items-center gap-1 min-w-0">
                      {ACT_UNITS[ha.act_type] && (
                        <span className="text-[10px] text-slate-500 shrink-0">{ACT_UNITS[ha.act_type]}</span>
                      )}
                      <input
                        type="text"
                        inputMode="decimal"
                        value={actValDraft !== null ? actValDraft : String(ha.act_value)}
                        onChange={e => {
                          const raw = e.target.value;
                          setActValDraft(raw);
                          if (/^-?\d*\.?\d*$/.test(raw) && raw !== '' && raw !== '-') {
                            const v = parseFloat(raw);
                            if (!isNaN(v)) patchHa({ act_value: v });
                          }
                        }}
                        onBlur={() => {
                          if (actValDraft !== null) {
                            const v = parseFloat(actValDraft);
                            patchHa({ act_value: isNaN(v) ? ha.act_value : v });
                            setActValDraft(null);
                          }
                        }}
                        className={`${inputCls} flex-1 min-w-0 text-center`}
                      />
                    </div>
                  </div>
                  <p className="mt-1 text-[10px] text-slate-500 leading-tight">
                    {ha.act_type === 0 && (ha.act_value < 0 ? <>
                      Цена ушла ПРОТИВ позиции от последнего ордера.<br />
                      Long: цена упала на {Math.abs(ha.act_value)}% ниже последнего ордера.<br />
                      Short: цена выросла на {Math.abs(ha.act_value)}% выше последнего ордера.
                    </> : <>
                      Цена ушла В ПОЛЬЗУ позиции от последнего ордера.<br />
                      Long: цена выросла на {ha.act_value}% выше последнего ордера.<br />
                      Short: цена упала на {ha.act_value}% ниже последнего ордера.
                    </>)}
                    {ha.act_type === 1 && (ha.act_value < 0 ? <>
                      Цена ушла ПРОТИВ позиции от ТВХ (просадка).<br />
                      Long: цена упала на {Math.abs(ha.act_value)}% ниже ТВХ.<br />
                      Short: цена выросла на {Math.abs(ha.act_value)}% выше ТВХ.
                    </> : <>
                      Цена ушла В ПОЛЬЗУ позиции от ТВХ (буфер прибыли).<br />
                      Long: цена выросла на {ha.act_value}% выше ТВХ.<br />
                      Short: цена упала на {ha.act_value}% ниже ТВХ.
                    </>)}
                    {ha.act_type === 2 && (ha.act_value < 0 ? <>
                      Хедж активируется при нереализованном убытке ≥ {Math.abs(ha.act_value)} USDT.<br />
                      Пример: −50 = убыток от 50 USDT.
                    </> : <>
                      Хедж активируется при нереализованной прибыли ≥ {ha.act_value} USDT.<br />
                      Пример: +50 = прибыль от 50 USDT.
                    </>)}
                    {ha.act_type === 3 && (ha.act_value < 0 ? <>
                      Хедж активируется при ROI позиции ≤ −{Math.abs(ha.act_value)}%.<br />
                      ROI = PnL / начальная маржа × 100. Пример: −10 = потеряно 10% маржи.
                    </> : <>
                      Хедж активируется при ROI позиции ≥ +{ha.act_value}%.<br />
                      ROI = PnL / начальная маржа × 100. Пример: +10 = заработано 10% маржи.
                    </>)}
                  </p>
                </div>

                <div>
                  <label className={labelCls}>
                    Если занят слот
                    <Tip text="Что делать, если в направлении хеджа уже открыта стратегия. «По завершению цикла» — ждём TP/SL, затем открываем хедж. «Принять убыток» — принудительно останавливаем при достижении заданного убытка и сразу открываем хедж. «Приостановить и восстановить» — отменяем все ордера конфликтующей стратегии, перехватываем управление, а после деактивации хеджа возобновляем её с нового цикла." />
                  </label>
                  <div className="flex items-stretch gap-1.5">
                    <div className="w-[70%]">
                      <EnumPicker
                        options={CLOSE_TYPES}
                        value={ha.close_type}
                        onChange={v => patchHa({ close_type: v })}
                      />
                    </div>
                    {ha.close_type === 1 && (
                      <div className="flex w-[30%] items-center gap-1 min-w-0">
                        <span className="text-[10px] text-slate-500 shrink-0">$</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={closeValDraft !== null ? closeValDraft : String(ha.close_value)}
                          onChange={e => {
                            const raw = e.target.value;
                            setCloseValDraft(raw);
                            if (/^-?\d*\.?\d*$/.test(raw) && raw !== '' && raw !== '-') {
                              const v = parseFloat(raw);
                              if (!isNaN(v)) patchHa({ close_value: v });
                            }
                          }}
                          onBlur={() => {
                            if (closeValDraft !== null) {
                              const v = parseFloat(closeValDraft);
                              patchHa({ close_value: isNaN(v) ? ha.close_value : v });
                              setCloseValDraft(null);
                            }
                          }}
                          className={`${inputCls} flex-1 min-w-0 text-center`}
                        />
                      </div>
                    )}
                  </div>
                  <p className="mt-1 text-[10px] text-slate-500 leading-tight">
                    {ha.close_type === 0 && <>
                      Бот ждёт естественного завершения цикла конкурирующей стратегии (TP или SL),
                      и только после этого открывает хедж.
                    </>}
                    {ha.close_type === 1 && <>
                      Если убыток конкурирующей стратегии достигает {ha.close_value} USDT —
                      бот принудительно её останавливает и немедленно открывает хедж.
                    </>}
                    {ha.close_type === 2 && <>
                      Бот отменяет все ордера конкурирующей стратегии и перехватывает управление.
                      После деактивации хеджа стратегия возобновляется с нового цикла.
                    </>}
                  </p>
                </div>
              </div>

              {/* Сигналы активации */}
              <div>
                <div className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 pb-1 border-b border-white/[.05] mb-2">
                  Сигналы активации
                  <Tip text="AND-логика: все указанные сигналы должны совпасть, чтобы хедж был активирован." />
                </div>
                <SignalPickerField
                  configs={(config.activation_signals as SignalConfig[]) ?? []}
                  onChange={v => patch({ activation_signals: v })}
                />
              </div>

            </div>
          )}

          {/* ════════════════════════ COMPLETION ════════════════════════════ */}
          {outerTab === 'completion' && (
            <div className="flex flex-col gap-5">

              {/* ── Деактивация хеджа ── */}
              <SectionHeader icon="◀" color="blue">Деактивация хеджа</SectionHeader>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>
                    Закрыть обе позиции при
                    <Tip text="Суммарный результат (Main + хедж), при котором обе позиции закрываются. «В безубыток» — закрытие когда совокупный PnL с учётом комиссий биржи ≥ 0." />
                  </label>
                  <div className="flex items-stretch gap-1.5">
                    <div className="w-[70%]">
                      <EnumPicker
                        options={DEACT_CLOSE_TYPES}
                        value={ha.deact_close_type}
                        onChange={v => patchHa({ deact_close_type: v, ...(v === 2 ? { breakeven_profit: 0 } : {}) })}
                      />
                    </div>
                    {ha.deact_close_type !== 2 ? (
                      <div className="flex w-[30%] items-center gap-1 min-w-0">
                        <span className="text-[10px] text-slate-500 shrink-0">
                          {ha.deact_close_type === 0 ? '$' : '%'}
                        </span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={deactCloseValDraft !== null ? deactCloseValDraft : String(ha.deact_close_value)}
                          onChange={e => {
                            const raw = e.target.value;
                            setDeactCloseValDraft(raw);
                            if (/^-?\d*\.?\d*$/.test(raw) && raw !== '' && raw !== '-') {
                              const v = parseFloat(raw);
                              if (!isNaN(v)) patchHa({ deact_close_value: v });
                            }
                          }}
                          onBlur={() => {
                            if (deactCloseValDraft !== null) {
                              const v = parseFloat(deactCloseValDraft);
                              patchHa({ deact_close_value: isNaN(v) ? ha.deact_close_value : v });
                              setDeactCloseValDraft(null);
                            }
                          }}
                          className={`${inputCls} flex-1 min-w-0 text-center`}
                        />
                      </div>
                    ) : (
                      <div className="flex w-[30%] items-center gap-1 min-w-0">
                        <span className="text-[10px] text-slate-500 shrink-0">$</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={breakevenProfitDraft !== null ? breakevenProfitDraft : String(ha.breakeven_profit)}
                          onChange={e => {
                            const raw = e.target.value;
                            setBreakevenProfitDraft(raw);
                            if (/^-?\d*\.?\d*$/.test(raw) && raw !== '' && raw !== '-') {
                              const v = parseFloat(raw);
                              if (!isNaN(v)) patchHa({ breakeven_profit: v });
                            }
                          }}
                          onBlur={() => {
                            if (breakevenProfitDraft !== null) {
                              const v = parseFloat(breakevenProfitDraft);
                              patchHa({ breakeven_profit: isNaN(v) ? ha.breakeven_profit : v });
                              setBreakevenProfitDraft(null);
                            }
                          }}
                          className={`${inputCls} flex-1 min-w-0 text-center`}
                        />
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <label className={labelCls}>
                    Деактивировать хедж при
                    <Tip text="Условие восстановления Main-позиции, при котором хедж закрывается без закрытия Main." />
                  </label>
                  <div className="flex items-stretch gap-1.5">
                    <div className="w-[70%]">
                      <EnumPicker
                        options={DEACT_TYPES}
                        value={ha.deact_type}
                        onChange={v => patchHa({ deact_type: v })}
                      />
                    </div>
                    {DEACT_UNITS[ha.deact_type] && (
                      <div className="flex w-[30%] items-center gap-1 min-w-0">
                        <span className="text-[10px] text-slate-500 shrink-0">{DEACT_UNITS[ha.deact_type]}</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={deactValDraft !== null ? deactValDraft : String(ha.deact_value)}
                          onChange={e => {
                            const raw = e.target.value;
                            setDeactValDraft(raw);
                            if (/^-?\d*\.?\d*$/.test(raw) && raw !== '' && raw !== '-') {
                              const v = parseFloat(raw);
                              if (!isNaN(v)) patchHa({ deact_value: v });
                            }
                          }}
                          onBlur={() => {
                            if (deactValDraft !== null) {
                              const v = parseFloat(deactValDraft);
                              patchHa({ deact_value: isNaN(v) ? ha.deact_value : v });
                              setDeactValDraft(null);
                            }
                          }}
                          className={`${inputCls} flex-1 min-w-0 text-center`}
                        />
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Отложенный профит */}
              <div className="rounded-lg border border-white/[.06] bg-white/[.02] p-3 space-y-3">
                <div className="flex items-center gap-2.5">
                  <ToggleSwitch
                    enabled={ha.profit_lazy}
                    onToggle={() => patchHa({ profit_lazy: !ha.profit_lazy })}
                  />
                  <span className="flex items-center gap-1 text-[12px] font-semibold text-slate-300">
                    Отложенный профит
                    <Tip text="Закрыть только хедж при достижении заданного % прибыли. Main-позиция продолжает работать." />
                  </span>
                </div>
                {ha.profit_lazy && (
                  <div className="pl-11">
                    <Field label="Шаг трейлинга, %">
                      <input
                        type="number" step="0.1" min="0.1"
                        value={ha.profit_lazy_pct}
                        onChange={e => patchHa({ profit_lazy_pct: Number(e.target.value) })}
                        className={`${inputCls} w-28`}
                      />
                    </Field>
                  </div>
                )}
              </div>

              {/* ── Rescue Bot ── */}
              <SectionHeader icon="🛟" color="amber">Rescue — частичное закрытие мэйна</SectionHeader>

              <div className="rounded-lg border border-white/[.06] bg-white/[.02] p-3 space-y-4">
                <div className="flex items-center gap-2.5">
                  <ToggleSwitch
                    enabled={rescueEnabled}
                    onToggle={() => setRescueEnabled(v => !v)}
                  />
                  <span className="flex items-center gap-1 text-[12px] font-semibold text-slate-300">
                    Включить Rescue
                    <Tip text="Когда хедж накопил достаточно PnL — частично закрываем убыточную мэйн-позицию за счёт этого PnL. Все триггеры работают по AND-логике: срабатывают только если выполнены все включённые условия." />
                  </span>
                </div>

                {rescueEnabled && (
                  <div className="space-y-3 pt-1">
                    {/* Триггеры — 2 колонки */}
                    <div className="grid grid-cols-2 gap-2">

                      {/* Движение цены мэйна */}
                      {(() => {
                        const invalid = isNaN(parseFloat(rescuePriceMovePctStr));
                        return (
                          <div className="rounded-lg border border-white/[.06] bg-white/[.02] p-2.5 flex flex-col gap-2">
                            <div className="flex items-center gap-2">
                              <ToggleSwitch
                                enabled={rescuePriceMovePct !== null}
                                onToggle={() => {
                                  if (rescuePriceMovePct === null) { setRescuePriceMovePct(-5); setRescuePriceMovePctStr('-5'); }
                                  else { setRescuePriceMovePct(null); }
                                }}
                              />
                              <div className="flex items-center gap-1 text-[11px] font-medium text-slate-300 leading-tight">
                                Движение мэйна
                                <Tip text="Знак задаёт направление: −5% — цена ушла против мэйна на 5% (убыток); +5% — в сторону мэйна (прибыль)." />
                              </div>
                            </div>
                            <div className="flex items-center gap-1 pl-[26px]">
                              <input
                                type="text" inputMode="decimal"
                                disabled={rescuePriceMovePct === null}
                                value={rescuePriceMovePctStr}
                                onChange={e => setRescuePriceMovePctStr(e.target.value)}
                                onBlur={() => {
                                  const v = parseFloat(rescuePriceMovePctStr);
                                  if (!isNaN(v)) { setRescuePriceMovePct(v); setRescuePriceMovePctStr(String(v)); }
                                  else { setRescuePriceMovePctStr(String(rescuePriceMovePct ?? -5)); }
                                }}
                                className={`${inputCls} w-full text-center disabled:opacity-40 ${invalid ? 'border-red-500/60' : ''}`}
                              />
                              <span className="text-[10px] text-slate-500 shrink-0">%</span>
                            </div>
                            {invalid && <p className="text-[10px] text-red-400 pl-[26px]">Некорректное число</p>}
                          </div>
                        );
                      })()}

                      {/* Движение цены хеджа */}
                      {(() => {
                        const invalid = isNaN(parseFloat(rescueHedgePriceMovePctStr));
                        return (
                          <div className="rounded-lg border border-white/[.06] bg-white/[.02] p-2.5 flex flex-col gap-2">
                            <div className="flex items-center gap-2">
                              <ToggleSwitch
                                enabled={rescueHedgePriceMovePct !== null}
                                onToggle={() => {
                                  if (rescueHedgePriceMovePct === null) { setRescueHedgePriceMovePct(-2); setRescueHedgePriceMovePctStr('-2'); }
                                  else { setRescueHedgePriceMovePct(null); }
                                }}
                              />
                              <div className="flex items-center gap-1 text-[11px] font-medium text-slate-300 leading-tight">
                                Движение хеджа
                                <Tip text="Знак задаёт направление: −2% — цена ушла против хеджа на 2% (убыток хеджа); +2% — в сторону хеджа (прибыль хеджа)." />
                              </div>
                            </div>
                            <div className="flex items-center gap-1 pl-[26px]">
                              <input
                                type="text" inputMode="decimal"
                                disabled={rescueHedgePriceMovePct === null}
                                value={rescueHedgePriceMovePctStr}
                                onChange={e => setRescueHedgePriceMovePctStr(e.target.value)}
                                onBlur={() => {
                                  const v = parseFloat(rescueHedgePriceMovePctStr);
                                  if (!isNaN(v)) { setRescueHedgePriceMovePct(v); setRescueHedgePriceMovePctStr(String(v)); }
                                  else { setRescueHedgePriceMovePctStr(String(rescueHedgePriceMovePct ?? -2)); }
                                }}
                                className={`${inputCls} w-full text-center disabled:opacity-40 ${invalid ? 'border-red-500/60' : ''}`}
                              />
                              <span className="text-[10px] text-slate-500 shrink-0">%</span>
                            </div>
                            {invalid && <p className="text-[10px] text-red-400 pl-[26px]">Некорректное число</p>}
                          </div>
                        );
                      })()}

                      {/* Ценовой уровень */}
                      {(() => {
                        const v = parseFloat(rescuePriceLevelStr);
                        const invalid = isNaN(v) || v < 0;
                        return (
                          <div className="rounded-lg border border-white/[.06] bg-white/[.02] p-2.5 flex flex-col gap-2">
                            <div className="flex items-center gap-2">
                              <ToggleSwitch
                                enabled={rescuePriceLevel !== null}
                                onToggle={() => {
                                  if (rescuePriceLevel === null) { setRescuePriceLevel(0); setRescuePriceLevelStr('0'); }
                                  else { setRescuePriceLevel(null); }
                                }}
                              />
                              <div className="flex items-center gap-1 text-[11px] font-medium text-slate-300 leading-tight">
                                Ценовой уровень
                                <Tip text="Цена, при достижении которой срабатывает rescue. Лонг: уровень ниже ТВХ. Шорт: уровень выше ТВХ." />
                              </div>
                            </div>
                            <div className="flex items-center gap-1 pl-[26px]">
                              <input
                                type="text" inputMode="decimal"
                                disabled={rescuePriceLevel === null}
                                value={rescuePriceLevelStr}
                                onChange={e => setRescuePriceLevelStr(e.target.value)}
                                onBlur={() => {
                                  const parsed = parseFloat(rescuePriceLevelStr);
                                  if (!isNaN(parsed) && parsed >= 0) { setRescuePriceLevel(parsed); setRescuePriceLevelStr(String(parsed)); }
                                  else { setRescuePriceLevelStr(String(rescuePriceLevel ?? 0)); }
                                }}
                                className={`${inputCls} w-full text-center disabled:opacity-40 ${invalid ? 'border-red-500/60' : ''}`}
                              />
                              <span className="text-[10px] text-slate-500 shrink-0">USDT</span>
                            </div>
                            {invalid && <p className="text-[10px] text-red-400 pl-[26px]">Введите число ≥ 0</p>}
                          </div>
                        );
                      })()}

                      {/* Мин. накопленный PnL */}
                      {(() => {
                        const v = parseFloat(rescueAccumMinStr);
                        const invalid = isNaN(v) || v < 0;
                        return (
                          <div className="rounded-lg border border-white/[.06] bg-white/[.02] p-2.5 flex flex-col gap-2">
                            <div className="flex items-center gap-2">
                              <ToggleSwitch
                                enabled={rescueAccumMin !== null}
                                onToggle={() => {
                                  if (rescueAccumMin === null) { setRescueAccumMin(20); setRescueAccumMinStr('20'); }
                                  else { setRescueAccumMin(null); }
                                }}
                              />
                              <div className="flex items-center gap-1 text-[11px] font-medium text-slate-300 leading-tight">
                                Мин. PnL хеджа
                                <Tip text="Rescue срабатывает только если хедж накопил не менее указанной суммы реализованного PnL. Защита от преждевременного закрытия." />
                              </div>
                            </div>
                            <div className="flex items-center gap-1 pl-[26px]">
                              <input
                                type="text" inputMode="decimal"
                                disabled={rescueAccumMin === null}
                                value={rescueAccumMinStr}
                                onChange={e => setRescueAccumMinStr(e.target.value)}
                                onBlur={() => {
                                  const parsed = parseFloat(rescueAccumMinStr);
                                  if (!isNaN(parsed) && parsed >= 0) { setRescueAccumMin(parsed); setRescueAccumMinStr(String(parsed)); }
                                  else { setRescueAccumMinStr(String(rescueAccumMin ?? 20)); }
                                }}
                                className={`${inputCls} w-full text-center disabled:opacity-40 ${invalid ? 'border-red-500/60' : ''}`}
                              />
                              <span className="text-[10px] text-slate-500 shrink-0">USDT</span>
                            </div>
                            {invalid && <p className="text-[10px] text-red-400 pl-[26px]">Введите число ≥ 0</p>}
                          </div>
                        );
                      })()}

                    </div>

                    {/* Trigger: signals */}
                    <div>
                      <div className="flex items-center gap-1 text-[11px] font-medium text-slate-300 mb-1.5">
                        Сигналы (AND)
                        <Tip text="Дополнительное подтверждение от сигнального движка. AND-логика: все добавленные сигналы должны совпасть. Лонг-мэйн: сигнал должен быть Sell. Шорт-мэйн: Buy. Оставьте пустым, если сигнал не нужен." />
                      </div>
                      <SignalPickerField
                        configs={rescueSignalConfigs}
                        onChange={setRescueSignalConfigs}
                      />
                    </div>

                    {/* Warning: rescue enabled but no triggers configured */}
                    {rescuePriceMovePct === null && rescueHedgePriceMovePct === null && rescuePriceLevel === null && rescueAccumMin === null && rescueSignalConfigs.length === 0 && (
                      <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2">
                        <span className="text-amber-400 text-[11px] leading-relaxed">
                          Ни один триггер не настроен — Rescue будет срабатывать на каждом тике без ограничений. Рекомендуется включить хотя бы один триггер (например, мин. накопленный PnL).
                        </span>
                      </div>
                    )}

                    {/* Cooldown */}
                    <div className="pt-2 border-t border-white/[.05]">
                      <Field label="Мин. интервал между шагами" hint="секунды">
                        <input
                          type="number" min={0} step={60}
                          value={rescueIntervalSec}
                          onChange={e => setRescueIntervalSec(Math.max(0, parseInt(e.target.value) || 0))}
                          className={`${inputCls} w-28`}
                        />
                      </Field>
                      <p className="mt-1 text-[10px] text-slate-500">
                        Минимальное время между двумя частичными закрытиями. 0 — без кулдауна.
                      </p>
                    </div>
                  </div>
                )}
              </div>

            </div>
          )}

          {/* ═══════════════════════════ STRATEGY ════════════════════════════ */}
          {outerTab === 'strategy' && (
            <div className="flex flex-col gap-4">

              {bot && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[.08] px-3 py-2.5 text-[11.5px] text-amber-300 leading-relaxed">
                  <span className="mt-px shrink-0 text-amber-400">⚠</span>
                  <span>Изменения применятся только к <strong className="text-amber-200">новым хедж-стратегиям</strong>. Уже запущенные затронуты не будут.</span>
                </div>
              )}

              <div className="flex items-start gap-2.5 rounded-lg border border-[#5b8cff]/20 bg-[#5b8cff]/[.07] px-3 py-2.5">
                <span className="mt-0.5 shrink-0 text-[14px] text-[#5b8cff]">⚡</span>
                <p className="text-[11px] leading-relaxed text-slate-400">
                  Настройки <span className="font-semibold text-slate-300">хедж-позиции</span> — как бот будет торговать после активации. Условия активации задаются на вкладке{' '}
                  <button type="button" onClick={() => setOuterTab('activation')}
                    className="font-semibold text-[#a0b8ff] underline underline-offset-2 hover:text-[#c4d4ff]">
                    Активация
                  </button>.
                </p>
              </div>

              {/* Strategy type selector */}
              <div className="flex items-center gap-3">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Тип стратегии</span>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => patch({ strategy_type: 'matrix' })}
                    className={`rounded-lg border px-4 py-1.5 text-[12px] font-semibold transition-colors ${
                      (config.strategy_type ?? 'matrix') === 'matrix'
                        ? 'border-amber-500/40 bg-amber-500/[.18] text-amber-300'
                        : 'border-white/[.07] bg-white/[.02] text-slate-400 hover:bg-white/[.05]'
                    }`}
                  >
                    Matrix
                  </button>
                  {isAdmin ? (
                    <button
                      type="button"
                      onClick={() => patch({ strategy_type: 'als' })}
                      className={`rounded-lg border px-4 py-1.5 text-[12px] font-semibold transition-colors ${
                        config.strategy_type === 'als'
                          ? 'border-amber-500/40 bg-amber-500/[.18] text-amber-300'
                          : 'border-white/[.07] bg-white/[.02] text-slate-400 hover:bg-white/[.05]'
                      }`}
                    >
                      ALS
                    </button>
                  ) : (
                    <div
                      title="Доступно только администраторам"
                      className="relative rounded-lg border border-white/[.07] bg-white/[.02] px-4 py-1.5 text-[12px] font-semibold text-slate-600 cursor-not-allowed opacity-50"
                    >
                      ALS
                      <span className="ml-1.5 text-[9px] font-bold uppercase tracking-wide text-slate-500">админ</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Strategy sub-tabs */}
              <div className="flex gap-0 rounded-lg border border-white/[.06] bg-white/[.015] p-0.5">
                {stratTabs.map(t => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setStratTab(t.id)}
                    className={`flex-1 rounded-md py-1.5 text-[11px] font-semibold transition-colors ${
                      stratTab === t.id
                        ? 'bg-white/[.07] text-slate-100 shadow-sm'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {/* 1. Базовые */}
              {stratTab === 'entry' && (
                <div className="flex flex-col gap-3">
                  <div>
                    <label className={labelCls}>
                      Направление хеджа
                      <Tip text="Both — хедж открывает позицию в любом направлении. Short — только шорт при просадке лонга. Long — наоборот." />
                    </label>
                    <Toggle
                      options={[
                        { label: 'Long',  value: 'long'  },
                        { label: 'Short', value: 'short' },
                        { label: 'Both',  value: 'both'  },
                      ]}
                      value={config.direction ?? 'both'}
                      onChange={v => patch({ direction: v as StrategyConfig['direction'] })}
                      optionColors={{ long: 'bg-emerald-700 text-white', short: 'bg-rose-700 text-white' }}
                    />
                  </div>

                  <div>
                    <label className={labelCls}>
                      Тип входного ордера
                      <Tip text="Limit — мейкер (дешевле). Stop Market — гарантирует исполнение." />
                    </label>
                    <Toggle
                      options={[
                        { label: 'Limit',       value: 'limit'       },
                        { label: 'Stop Market', value: 'stop_market' },
                      ]}
                      value={config.entry_order_type ?? 'limit'}
                      onChange={v => patch({ entry_order_type: v as StrategyConfig['entry_order_type'] })}
                    />
                  </div>

                  <div>
                    <label className={labelCls}>
                      Тип маржи
                      <Tip text="Isolated — риск ограничен суммой хеджа. Cross — задействована вся маржа." />
                    </label>
                    <Toggle
                      options={[
                        { label: 'Isolated', value: 'isolated' },
                        { label: 'Cross',    value: 'cross'    },
                      ]}
                      value={config.margin_type ?? 'isolated'}
                      onChange={v => patch({ margin_type: v as StrategyConfig['margin_type'] })}
                    />
                  </div>

                  <div>
                    <label className={labelCls}>
                      Хедж режим биржи
                      <Tip text="Лонг и шорт в отдельных слотах — обязательно для хеджа." />
                    </label>
                    <Toggle
                      options={[
                        { label: 'Нет',        value: 'false' },
                        { label: 'Да (Hedge)', value: 'true'  },
                      ]}
                      value={String(config.hedge_mode ?? true)}
                      onChange={v => patch({ hedge_mode: v === 'true' })}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>
                        Активных слотов (0 = все)
                        <Tip text="Скользящее окно: сколько лимитных ордеров матрицы висит на бирже одновременно. 0 = все сразу." />
                      </label>
                      <MxNum
                        value={config.grid_active ?? 0}
                        onChange={v => patch({ grid_active: Math.max(0, Math.round(v)) })}
                        cls={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>
                        Условных стопов (0 = без лимита)
                        <Tip text="Максимум одновременных stop-loss ордеров на бирже. Bybit ограничивает conditional-ордера на символ. 0 = без ограничений." />
                      </label>
                      <MxNum
                        value={config.max_stop_active ?? 0}
                        onChange={v => patch({ max_stop_active: Math.max(0, Math.round(v)) })}
                        cls={inputCls}
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* 2. Пороги (ALS) */}
              {stratTab === 'matrix' && isAls && (
                <div className="flex flex-col gap-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>
                        Депозит
                        {instrInfo && !sizeAsMain && (
                          <span className="ml-1.5 text-[10px] text-slate-500">
                            мин. {instrInfo.min_order_usdt.toFixed(2)}$
                          </span>
                        )}
                        <Tip text="Фиксированный — вводите USDT. Объём Main — размер от текущего объёма мейн-позиции." />
                      </label>
                      {sizeAsMain ? (
                        <div className="flex items-center h-[34px] px-3 rounded-lg border border-amber-500/20 bg-amber-950/20 text-[11px] text-amber-400">
                          = объём Main-позиции
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <MxNum
                            value={config.grid_size_usdt ?? 100}
                            onChange={v => patch({ grid_size_usdt: v })}
                            disabled={minLotEnabled}
                            cls={`${inputCls} ${minLotEnabled ? 'cursor-not-allowed opacity-50' : ''}`}
                          />
                          <button
                            type="button"
                            onClick={() => setMinLotEnabled(v => !v)}
                            className={`shrink-0 rounded-lg border px-3 py-2 text-[11px] font-semibold transition-colors ${
                              minLotEnabled
                                ? 'border-amber-500/40 bg-amber-500/[.18] text-amber-300'
                                : 'border-white/[.07] bg-white/[.02] text-slate-400 hover:bg-white/[.05]'
                            }`}
                          >
                            min
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="flex flex-col justify-end">
                      <label className={labelCls}>
                        Режим депозита
                        <Tip text="Фиксированный — задаёте USDT вручную. Объём Main — каждый порог рассчитывается от объёма мейн-позиции в реальном времени." />
                      </label>
                      <Toggle
                        options={[
                          { label: 'Фикс.',       value: 'fixed' },
                          { label: 'Объём Main',  value: 'main'  },
                        ]}
                        value={sizeAsMain ? 'main' : 'fixed'}
                        onChange={v => setSizeAsMain(v === 'main')}
                        btnClassName="!py-2"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3 items-end">
                    <div>
                      <label className={labelCls}>
                        Плечо&nbsp;
                        <span className="font-bold text-white">×{config.leverage ?? 5}</span>
                        {instrInfo && <span className="ml-1.5 text-[10px] text-slate-500">макс. ×{instrInfo.max_leverage}</span>}
                        <Tip text="Кратность заёмных средств." />
                      </label>
                      <input
                        type="range"
                        min={1}
                        max={instrInfo?.max_leverage ?? 100}
                        step={1}
                        value={config.leverage ?? 5}
                        disabled={leverageMax}
                        onChange={e => { setLeverageMax(false); patch({ leverage: parseInt(e.target.value) }) }}
                        className="w-full h-1.5 mt-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                        style={{ accentColor: BOT_KIND_META['hedge'].color }}
                      />
                      <div className="flex justify-between text-[10px] text-slate-500 mt-0.5">
                        <span>×1</span>
                        <span>×{instrInfo?.max_leverage ?? 100}</span>
                      </div>
                    </div>
                    <div className="flex flex-col justify-end pb-[22px]">
                      <label className={labelCls}>Фикс. / Макс.</label>
                      <Toggle
                        options={[
                          { label: 'Фикс.', value: 'fixed' },
                          { label: 'Макс.', value: 'max'   },
                        ]}
                        value={leverageMax ? 'max' : 'fixed'}
                        onChange={v => {
                          const isMax = v === 'max'
                          setLeverageMax(isMax)
                          if (isMax) patch({ leverage: instrInfo?.max_leverage ?? 100 })
                        }}
                      />
                    </div>
                  </div>

                  {/* ── Режим выставления порогов ── */}
                  <div className="rounded-lg border border-white/[.07] bg-white/[.02] p-3 flex items-center justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <span className="flex items-center gap-1 text-[12px] font-semibold text-slate-300">
                        Биржевые ордера для порогов
                        <Tip text="Виртуальные (по умолчанию) — бот сам отслеживает цену и реагирует маркет-ордером только после того, как порог уже пройден; при резком движении исполнение может произойти заметно дальше цели. Биржевые — бот заранее выставляет условный (stop-market) ордер на бирже прямо по расчётной цене порога и переставляет его при изменении ТВХ main; срабатывает сама биржа — точнее при резких движениях, и ордер виден на графике до срабатывания." />
                      </span>
                      <p className="mt-0.5 text-[10px] text-slate-500 leading-snug">
                        {alsExchangeOrders
                          ? 'Условный ордер выставлен заранее на бирже и переставляется при изменении ТВХ main.'
                          : 'Бот реагирует рыночным ордером только после того, как цена уже прошла порог.'}
                      </p>
                    </div>
                    <Toggle
                      options={[{ label: 'Виртуальные', value: 'false' }, { label: 'Биржевые', value: 'true' }]}
                      value={String(alsExchangeOrders)}
                      onChange={v => patch({ als_exchange_orders: v === 'true' })}
                      btnClassName="!py-2"
                    />
                  </div>

                  {/* ── Пороги хеджа ── */}
                  <div>
                    <div className="text-[9px] text-gray-400 uppercase tracking-wider flex items-center justify-between pb-1 border-b border-gray-800 mb-1">
                      <span>Пороги добора хеджа <span className="normal-case text-gray-600 font-normal">(от ближнего к дальнему)</span></span>
                      <span className="bg-blue-900/60 text-blue-400 rounded px-1.5 py-0.5 text-[8px]">{alsThresholds.length} порогов</span>
                    </div>
                    <div className="grid grid-cols-[24px_1fr_1fr_1fr_18px] gap-[4px] px-1 pb-1">
                      <span />
                      <span className="text-[8px] text-gray-400 text-center">Откуда<Tip text="От последнего ордера main или от его ТВХ." /></span>
                      <span className="text-[8px] text-gray-400 text-center">Триггер %<Tip text="Расстояние цены от выбранной точки main. Отрицательное — против main." /></span>
                      <span className="text-[8px] text-gray-400 text-center">Цель хеджа %<Tip text="Итоговый (не добавочный) объём хеджа как % от ТЕКУЩЕГО объёма main. Бот добавит только разницу с уже открытым объёмом." /></span>
                      <span />
                    </div>
                    {alsThresholds.map((t, idx) => (
                      <div key={idx} className="grid grid-cols-[24px_1fr_1fr_1fr_18px] gap-[4px] px-1 py-1 rounded mb-0.5 bg-blue-950/20">
                        <div className="bg-blue-900 text-blue-300 text-[8px] font-bold rounded text-center py-0.5">{idx + 1}</div>
                        <select
                          value={t.trigger_type}
                          onChange={e => updateAlsThreshold(idx, 'trigger_type', Number(e.target.value))}
                          className="bg-gray-900 border border-gray-700 rounded py-1 px-1 text-[10px] text-gray-100 w-full outline-none focus:border-amber-500"
                        >
                          {ALS_TRIGGER_TYPES.map((label, i) => <option key={i} value={i}>{label}</option>)}
                        </select>
                        <MxNum value={t.trigger_pct} onChange={v => updateAlsThreshold(idx, 'trigger_pct', v)} />
                        <MxNum value={t.target_hedge_pct} onChange={v => updateAlsThreshold(idx, 'target_hedge_pct', v)} />
                        {alsThresholds.length > 1
                          ? <button type="button" onClick={() => removeAlsThreshold(idx)} className="text-center text-xs text-red-500 hover:text-red-400">✕</button>
                          : <span />}
                      </div>
                    ))}
                    <button type="button" onClick={addAlsThreshold}
                      className="w-full border border-dashed border-blue-900 text-blue-600 rounded py-1 text-[10px] hover:border-blue-700 hover:text-blue-400 transition-colors mt-1">
                      + Добавить порог
                    </button>
                  </div>

                  {/* Сигналы */}
                  <div>
                    <div className="flex items-center gap-1 text-[10px] text-gray-400 uppercase tracking-wider pb-1 border-b border-gray-800">
                      Сигналы для входа<Tip text="AND-логика: все сигналы должны совпасть. Если не добавлены — ALS стартует сразу." />
                    </div>
                    <SignalPickerField
                      configs={(config.signal_configs as SignalConfig[]) ?? []}
                      onChange={v => patch({ signal_configs: v })}
                    />
                  </div>
                </div>
              )}

              {/* 2. Матрица */}
              {stratTab === 'matrix' && !isAls && (() => {
                const colGrid = 'grid grid-cols-[30px_1fr_1fr_6px_1fr_1fr_1fr_1fr_42px_36px_18px] gap-[3px] items-center';
                const sep = <div className="flex items-center justify-center"><div className="w-px h-[20px] bg-gray-700/60" /></div>;
                const isShort = config.direction === 'short';
                const numCls = (err: boolean, disabled: boolean) =>
                  `bg-gray-900 border rounded py-1 px-1 text-[11px] text-gray-100 text-center w-full outline-none focus:border-amber-500 ${err ? 'border-red-500' : 'border-gray-700'} ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`;

                const orderTypeBtn = (isVirtual: boolean, onToggle: () => void) => (
                  <button type="button" onClick={onToggle}
                    title={isVirtual ? 'Виртуальный' : 'Биржевой'}
                    className={`text-[8px] leading-4 font-bold rounded w-full py-1 transition-colors ${isVirtual ? 'bg-violet-950/60 text-violet-300 border border-violet-800/50 hover:bg-violet-900/60' : 'bg-gray-800 text-gray-500 border border-gray-700 hover:text-gray-300'}`}>
                    {isVirtual ? 'Virtual' : 'Broker'}
                  </button>
                );

                const colHdrs = () => (
                  <div className={`${colGrid} px-1 pb-1`}>
                    <span />
                    <span className="text-[8px] text-gray-400 text-center">Шаг %<Tip text="% от точки входа до уровня." /></span>
                    <span className="text-[8px] text-gray-400 text-center">Объём %<Tip text="Размер ордера как % от депозита." /></span>
                    <span />
                    <span className="text-[8px] text-gray-400 text-center">Стоп %<Tip text="Расстояние стопа от цены взятия. Пусто = не ставить." /></span>
                    <span className="text-[8px] text-gray-400 text-center">Усл %<Tip text="Условие перевыставления стопа." /></span>
                    <span className="text-[8px] text-gray-400 text-center">Замена %<Tip text="Новое расстояние стопа после перевыставления." /></span>
                    <span className="text-[8px] text-gray-400 text-center">ТП %<Tip text="Тейкпрофит от цены входа. Пусто = не ставить." /></span>
                    <span className="text-[8px] text-gray-400 text-center">Тип<Tip text="Broker — сразу на биржу. Virtual — бот следит." /></span>
                    <span className="text-[8px] text-gray-400 text-center">Сигн<Tip text="Выставлять только при активном сигнале." /></span>
                    <span />
                  </div>
                );

                const levelRow = (direction: 'above' | 'below', level: MatrixLevel, dirIdx: number, labelNum: number, canDelete: boolean) => {
                  const isAbove = direction === 'above';
                  const badgeCls = isAbove
                    ? (isShort ? 'bg-red-900 text-red-300 text-[8px] font-bold rounded text-center py-0.5' : 'bg-emerald-900 text-emerald-300 text-[8px] font-bold rounded text-center py-0.5')
                    : 'bg-blue-900 text-blue-300 text-[8px] font-bold rounded text-center py-0.5';
                  const rowCls = isAbove ? (isShort ? 'bg-red-950/20' : 'bg-emerald-950/20') : 'bg-blue-950/30';
                  const globalIdx = matrixLevels.indexOf(level);
                  const errs = matrixLevelErrors[globalIdx] ?? {};
                  return (
                    <div key={`${direction}-${dirIdx}`} className={`${colGrid} px-1 py-1 rounded mb-0.5 ${rowCls}`}>
                      <div className={badgeCls}>{isAbove ? `L(${labelNum})` : `L(-${labelNum})`}</div>
                      <MxNum value={level.price_step_pct} onChange={v => updateMatrixLevel(direction, dirIdx, 'price_step_pct', v)} err={errs.price_step_pct} cls={numCls(!!errs.price_step_pct, false)} />
                      <MxNum value={level.size_pct} onChange={v => updateMatrixLevel(direction, dirIdx, 'size_pct', v)} err={errs.size_pct} cls={numCls(!!errs.size_pct, false)} />
                      {sep}
                      <MxNull value={level.stop_pct} onChange={v => updateMatrixLevel(direction, dirIdx, 'stop_pct', v)} err={errs.stop_pct} />
                      <MxNull value={level.stop_cond_pct} onChange={v => updateMatrixLevel(direction, dirIdx, 'stop_cond_pct', v)} />
                      <MxNull value={level.stop_replace_pct} onChange={v => updateMatrixLevel(direction, dirIdx, 'stop_replace_pct', v)} />
                      <MxNull value={level.tp_pct} onChange={v => updateMatrixLevel(direction, dirIdx, 'tp_pct', v)} />
                      {orderTypeBtn(level.order_type === 'virtual', () => updateMatrixLevel(direction, dirIdx, 'order_type', level.order_type === 'virtual' ? 'exchange' : 'virtual'))}
                      <button type="button" onClick={() => updateMatrixLevel(direction, dirIdx, 'use_signal', !level.use_signal)}
                        className={`text-[8px] leading-4 font-bold rounded w-full py-1 transition-colors ${level.use_signal ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/50' : 'bg-gray-800 text-gray-600 border border-gray-700 hover:text-gray-400'}`}>
                        {level.use_signal ? 'Signal' : 'No'}
                      </button>
                      {canDelete
                        ? <button type="button" onClick={() => removeMatrixLevel(direction, dirIdx)} className="text-center text-xs text-red-500 hover:text-red-400">✕</button>
                        : <span />}
                    </div>
                  );
                };

                return (
                  <div className="flex flex-col gap-3">
                    {/* ── Строка 1: Депозит + toggle Фикс./Объём Main ── */}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className={labelCls}>
                          Депозит
                          {instrInfo && !sizeAsMain && (
                            <span className="ml-1.5 text-[10px] text-slate-500">
                              мин. {instrInfo.min_order_usdt.toFixed(2)}$
                            </span>
                          )}
                          <Tip text="Фиксированный — вводите USDT. Объём Main — размер от текущего объёма мейн-позиции." />
                        </label>
                        {sizeAsMain ? (
                          <div className="flex items-center h-[34px] px-3 rounded-lg border border-amber-500/20 bg-amber-950/20 text-[11px] text-amber-400">
                            = объём Main-позиции
                          </div>
                        ) : (
                          <div className="flex items-center gap-2">
                            <MxNum
                              value={config.grid_size_usdt ?? 100}
                              onChange={v => patch({ grid_size_usdt: v })}
                              disabled={minLotEnabled}
                              cls={`${inputCls} ${minLotEnabled ? 'cursor-not-allowed opacity-50' : ''}`}
                            />
                            <button
                              type="button"
                              onClick={() => setMinLotEnabled(v => !v)}
                              className={`shrink-0 rounded-lg border px-3 py-2 text-[11px] font-semibold transition-colors ${
                                minLotEnabled
                                  ? 'border-amber-500/40 bg-amber-500/[.18] text-amber-300'
                                  : 'border-white/[.07] bg-white/[.02] text-slate-400 hover:bg-white/[.05]'
                              }`}
                            >
                              min
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="flex flex-col justify-end">
                        <label className={labelCls}>
                          Режим депозита
                          <Tip text="Фиксированный — задаёте USDT вручную. Объём Main — каждый слот размещается от объёма мейн-позиции в реальном времени." />
                        </label>
                        <Toggle
                          options={[
                            { label: 'Фикс.',       value: 'fixed' },
                            { label: 'Объём Main',  value: 'main'  },
                          ]}
                          value={sizeAsMain ? 'main' : 'fixed'}
                          onChange={v => setSizeAsMain(v === 'main')}
                          btnClassName="!py-2"
                        />
                      </div>
                    </div>

                    {/* ── Строка 2: Плечо слайдер (½ ширины) + toggle Фикс./Макс. (½ ширины) ── */}
                    <div className="grid grid-cols-2 gap-3 items-end">
                      <div>
                        <label className={labelCls}>
                          Плечо&nbsp;
                          <span className="font-bold text-white">×{config.leverage ?? 5}</span>
                          {instrInfo && <span className="ml-1.5 text-[10px] text-slate-500">макс. ×{instrInfo.max_leverage}</span>}
                          <Tip text="Кратность заёмных средств." />
                        </label>
                        <input
                          type="range"
                          min={1}
                          max={instrInfo?.max_leverage ?? 100}
                          step={1}
                          value={config.leverage ?? 5}
                          disabled={leverageMax}
                          onChange={e => { setLeverageMax(false); patch({ leverage: parseInt(e.target.value) }) }}
                          className="w-full h-1.5 mt-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                          style={{ accentColor: BOT_KIND_META['hedge'].color }}
                        />
                        <div className="flex justify-between text-[10px] text-slate-500 mt-0.5">
                          <span>×1</span>
                          <span>×{instrInfo?.max_leverage ?? 100}</span>
                        </div>
                      </div>
                      <div className="flex flex-col justify-end pb-[22px]">
                        <label className={labelCls}>Фикс. / Макс.</label>
                        <Toggle
                          options={[
                            { label: 'Фикс.', value: 'fixed' },
                            { label: 'Макс.', value: 'max'   },
                          ]}
                          value={leverageMax ? 'max' : 'fixed'}
                          onChange={v => {
                            const isMax = v === 'max'
                            setLeverageMax(isMax)
                            if (isMax) patch({ leverage: instrInfo?.max_leverage ?? 100 })
                          }}
                        />
                      </div>
                    </div>

                    {/* ABOVE */}
                    <div>
                      <div className="text-[9px] text-gray-400 uppercase tracking-wider flex items-center justify-between pb-1 border-b border-gray-800 mb-1">
                        {isShort
                          ? <span>Выше точки входа <span className="normal-case text-gray-600 font-normal">(против направления)</span></span>
                          : <span>Выше точки входа <span className="normal-case text-gray-600 font-normal">(в сторону)</span></span>}
                        <span className="bg-emerald-900/60 text-emerald-400 rounded px-1.5 py-0.5 text-[8px]">{aboveLevels.length} уровней</span>
                      </div>
                      <button type="button" onClick={addAboveLevel}
                        className="w-full border border-dashed border-emerald-900 text-emerald-700 rounded py-1 text-[10px] hover:border-emerald-700 hover:text-emerald-400 transition-colors mb-2">
                        + Добавить уровень выше
                      </button>
                      {colHdrs()}
                      <div>
                        {[...aboveLevels].reverse().map((level, revIdx) => {
                          const dirIdx = aboveLevels.length - 1 - revIdx;
                          return levelRow('above', level, dirIdx, dirIdx + 1, aboveLevels.length > 1);
                        })}
                      </div>
                    </div>

                    {/* Entry L(0) */}
                    <div className="border border-yellow-700/60 bg-yellow-950/10 rounded-lg p-2">
                      <div className="text-[9px] text-yellow-600 uppercase tracking-wider mb-1.5">⬡ Нулевой уровень — точка входа L(0)</div>
                      {colHdrs()}
                      <div className={`${colGrid} px-1 py-1 rounded bg-yellow-950/20`}>
                        <div className="text-[8px] font-bold rounded text-center py-0.5 bg-yellow-800/60 text-yellow-200">L(0)</div>
                        <MxNull value={matrixEntryLevel.price_step_pct ?? null} onChange={v => updateEntryLevel('price_step_pct', v)} />
                        <MxNum value={matrixEntryLevel.size_pct} onChange={v => updateEntryLevel('size_pct', v)} err={matrixEntryErrors.size_pct} cls={numCls(!!matrixEntryErrors.size_pct, false)} />
                        {sep}
                        <MxNull value={matrixEntryLevel.stop_pct} onChange={v => updateEntryLevel('stop_pct', v)} err={matrixEntryErrors.stop_pct} />
                        <MxNull value={matrixEntryLevel.stop_cond_pct} onChange={v => updateEntryLevel('stop_cond_pct', v)} />
                        <MxNull value={matrixEntryLevel.stop_replace_pct} onChange={v => updateEntryLevel('stop_replace_pct', v)} />
                        <MxNull value={matrixEntryLevel.tp_pct} onChange={v => updateEntryLevel('tp_pct', v)} />
                        {orderTypeBtn(matrixEntryLevel.order_type === 'virtual', () => updateEntryLevel('order_type', matrixEntryLevel.order_type === 'virtual' ? 'exchange' : 'virtual'))}
                        <button type="button" onClick={() => updateEntryLevel('use_signal', !matrixEntryLevel.use_signal)}
                          className={`text-[8px] leading-4 font-bold rounded w-full py-1 transition-colors ${matrixEntryLevel.use_signal ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/50' : 'bg-gray-800 text-gray-600 border border-gray-700 hover:text-gray-400'}`}>
                          {matrixEntryLevel.use_signal ? 'Signal' : 'No'}
                        </button>
                        <span />
                      </div>
                    </div>

                    {/* BELOW */}
                    <div>
                      {colHdrs()}
                      <div>
                        {belowLevels.map((level, dirIdx) =>
                          levelRow('below', level, dirIdx, dirIdx + 1, belowLevels.length > 1)
                        )}
                      </div>
                      <div className="text-[9px] text-gray-400 uppercase tracking-wider flex items-center justify-between pt-1 border-t border-gray-800 mt-1 mb-1">
                        {isShort
                          ? <span>Ниже точки входа <span className="normal-case text-gray-600 font-normal">(в сторону)</span></span>
                          : <span>Ниже точки входа <span className="normal-case text-gray-600 font-normal">(против направления)</span></span>}
                        <span className="bg-blue-900/60 text-blue-400 rounded px-1.5 py-0.5 text-[8px]">{belowLevels.length} уровней</span>
                      </div>
                      <button type="button" onClick={addBelowLevel}
                        className="w-full border border-dashed border-blue-900 text-blue-600 rounded py-1 text-[10px] hover:border-blue-700 hover:text-blue-400 transition-colors">
                        + Добавить уровень ниже
                      </button>
                    </div>

                    {/* Сигналы */}
                    <div>
                      <div className="flex items-center gap-1 text-[10px] text-gray-400 uppercase tracking-wider pb-1 border-b border-gray-800">
                        Сигналы для входа<Tip text="AND-логика: все сигналы должны совпасть. Если не добавлены — матрица стартует сразу." />
                      </div>
                      <SignalPickerField
                        configs={(config.signal_configs as SignalConfig[]) ?? []}
                        onChange={v => patch({ signal_configs: v })}
                      />
                    </div>
                  </div>
                );
              })()}

              {/* 3. Параметры */}
              {stratTab === 'params' && (
                <div className="flex flex-col gap-5">

                  {/* ── Управление Хедж ── */}
                  {isAls ? (
                    <div>
                      <div className="flex items-center gap-1 text-[10px] text-gray-400 uppercase tracking-wider pb-1 border-b border-gray-800 mb-3">
                        Управление Хедж (ALS)
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className={labelCls}>
                            Safe-Zone от SL %
                            <Tip text="После срабатывания стопа хеджа — зона вокруг цены стопа, в которой хедж не переоткрывается, пока цена не отойдёт в сторону main." />
                          </label>
                          <input type="number" step="0.1" min={0}
                            value={config.safe_zone_pct ?? 1.5}
                            onChange={e => patch({ safe_zone_pct: Number(e.target.value) })}
                            className={inputCls} />
                        </div>
                        <div>
                          <label className={labelCls}>
                            Условных стопов ×K
                            <Tip text="Stop Market Size K — множитель объёма стоп-ордера хеджа относительно объёма хеджа, который он защищает." />
                          </label>
                          <input type="number" step="0.1" min={0}
                            value={config.stop_market_size_k ?? 1}
                            onChange={e => patch({ stop_market_size_k: Number(e.target.value) })}
                            className={inputCls} />
                        </div>
                        <div>
                          <label className={labelCls}>
                            Min ROI для стопа хеджа, %
                            <Tip text="Насколько цена должна пройти в пользу хеджа, прежде чем на него впервые выставляется безубыточный стоп." />
                          </label>
                          <input type="number" step="0.1" min={0}
                            value={config.als_stop_cond_pct ?? 3}
                            onChange={e => patch({ als_stop_cond_pct: Number(e.target.value) })}
                            className={inputCls} />
                        </div>
                        <div>
                          <label className={labelCls}>
                            Stop Loss Break Even Hedge, %
                            <Tip text="Итоговое расстояние безубыточного стопа хеджа от цены, после того как условие выше выполнено." />
                          </label>
                          <input type="number" step="0.1" min={0}
                            value={config.als_stop_replace_pct ?? 1}
                            onChange={e => patch({ als_stop_replace_pct: Number(e.target.value) })}
                            className={inputCls} />
                        </div>
                        <div>
                          <label className={labelCls}>
                            Unsafe hedge % мин.
                            <Tip text="Минимальный размер добора хеджа, % от текущего объёма main." />
                          </label>
                          <input type="number" step="0.1" min={0}
                            value={config.unsafe_hedge_min_pct ?? 0}
                            onChange={e => patch({ unsafe_hedge_min_pct: Number(e.target.value) })}
                            className={inputCls} />
                        </div>
                        <div>
                          <label className={labelCls}>
                            Unsafe hedge % макс.
                            <Tip text="Максимальный размер добора хеджа без стопа, % от текущего объёма main. 0 = без ограничения." />
                          </label>
                          <input type="number" step="0.1" min={0}
                            value={config.unsafe_hedge_max_pct ?? 80}
                            onChange={e => patch({ unsafe_hedge_max_pct: Number(e.target.value) })}
                            className={inputCls} />
                        </div>
                        <div>
                          <label className={labelCls}>
                            Контроль ТП на Main
                            <Tip text="Пока хедж открыт — ТП на main-позиции снимается, и восстанавливается после закрытия хеджа." />
                          </label>
                          <Toggle
                            options={[{ label: 'Выкл', value: 'false' }, { label: 'Вкл', value: 'true' }]}
                            value={String(config.tp_control_enabled ?? false)}
                            onChange={v => patch({ tp_control_enabled: v === 'true' })}
                            optionColors={{ true: 'bg-blue-700 text-white' }}
                          />
                        </div>
                        <div>
                          <label className={labelCls}>
                            Initial Stop BE Hedge, %
                            <Tip text="Опционально: безубыточный стоп ставится сразу при открытии хеджа, ещё до того как сработает условие Min ROI выше. Пусто/выкл — стоп ждёт обычного условия." />
                          </label>
                          <div className="flex items-center gap-2">
                            <Toggle
                              options={[{ label: 'Выкл', value: 'false' }, { label: 'Вкл', value: 'true' }]}
                              value={String(config.initial_stop_be_pct !== null && config.initial_stop_be_pct !== undefined)}
                              onChange={v => patch({ initial_stop_be_pct: v === 'true' ? (config.als_stop_replace_pct ?? 1) : null })}
                              optionColors={{ true: 'bg-amber-700 text-white' }}
                            />
                            {config.initial_stop_be_pct !== null && config.initial_stop_be_pct !== undefined && (
                              <input type="number" step="0.1" min={0}
                                value={config.initial_stop_be_pct}
                                onChange={e => patch({ initial_stop_be_pct: Number(e.target.value) })}
                                className={`${inputCls} flex-1`} />
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <div className="flex items-center gap-1 text-[10px] text-gray-400 uppercase tracking-wider pb-1 border-b border-gray-800 mb-3">
                        Управление Хедж
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className={labelCls}>
                            Safe-Zone от SL %
                            <Tip text="После срабатывания SL — зона вокруг цены, в которой новые ордера матрицы не выставляются." />
                          </label>
                          <input type="number" step="0.1" min={0}
                            value={config.safe_zone_pct ?? 1.5}
                            onChange={e => patch({ safe_zone_pct: Number(e.target.value) })}
                            className={inputCls} />
                        </div>
                        <div>
                          <label className={labelCls}>
                            🔒 Защищённое построение
                            <Tip text="Следующий уровень выставляется только после того, как предыдущий прикрыт хотя бы одним стопом." />
                          </label>
                          <Toggle
                            options={[{ label: 'Выкл', value: 'false' }, { label: '🔒 Вкл', value: 'true' }]}
                            value={String(config.protected_build ?? false)}
                            onChange={v => patch({ protected_build: v === 'true' })}
                            optionColors={{ true: 'bg-amber-700 text-white' }}
                          />
                        </div>
                        <div>
                          <label className={labelCls}>
                            ⟳ Перестройка сетки от SZ
                            <Tip text="После SL немедленно переставляет все незаполненные уровни от нижней границы SafeZone." />
                          </label>
                          <Toggle
                            options={[{ label: 'Выкл', value: 'false' }, { label: '⟳ Вкл', value: 'true' }]}
                            value={String(config.matrix_rebuild_on_sl ?? false)}
                            onChange={v => patch(v === 'true' ? { matrix_rebuild_on_sl: true, relative_slots: false } : { matrix_rebuild_on_sl: false })}
                            optionColors={{ true: 'bg-blue-700 text-white' }}
                          />
                        </div>
                        <div>
                          <label className={labelCls}>
                            ⚓ Якорь на точку входа
                            <Tip text="Все уровни строятся от цены заполнения L(0). После SL перезаходит маркетом из SafeZone." />
                          </label>
                          <Toggle
                            options={[{ label: 'Выкл', value: 'false' }, { label: '⚓ Вкл', value: 'true' }]}
                            value={String(config.matrix_rebuild_from_entry ?? false)}
                            onChange={v => patch(v === 'true' ? { matrix_rebuild_from_entry: true, relative_slots: false } : { matrix_rebuild_from_entry: false })}
                            optionColors={{ true: 'bg-violet-700 text-white' }}
                          />
                        </div>
                        <div>
                          <label className={labelCls}>
                            ↻ Относительные слоты (Novabot)
                            <Tip text="После срабатывания SL внутреннего слота остальные перенумеровываются к входу, а следующий слот берётся по параметрам освободившейся глубины. Взаимоисключимо с перестройкой сетки." />
                          </label>
                          <Toggle
                            options={[{ label: 'Выкл', value: 'false' }, { label: '↻ Вкл', value: 'true' }]}
                            value={String(config.relative_slots ?? false)}
                            onChange={v => patch(v === 'true' ? { relative_slots: true, matrix_rebuild_on_sl: false, matrix_rebuild_from_entry: false } : { relative_slots: false })}
                            optionColors={{ true: 'bg-emerald-700 text-white' }}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* ── Управление Мэйн ── */}
                  <div>
                    <div className="flex items-center gap-1 text-[10px] text-gray-400 uppercase tracking-wider pb-1 border-b border-gray-800 mb-3">
                      Управление Мэйн
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className={labelCls}>ТП на Main</label>
                        <div className="grid grid-cols-2 gap-1">
                          {/* Отменять */}
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => patch({ hedge_tp_main_mode: 'cancel' })}
                              className={`flex-1 py-[7px] px-1 rounded-md text-[11px] font-semibold border transition-colors ${
                                (config.hedge_tp_main_mode ?? 'cancel') === 'cancel'
                                  ? 'bg-blue-700 border-blue-600 text-white'
                                  : 'bg-transparent border-gray-700 text-gray-500 hover:border-gray-600'
                              }`}
                            >
                              Отменять
                            </button>
                            <div className="relative group/tpcancel flex-shrink-0">
                              <span className="flex items-center justify-center w-[15px] h-[15px] rounded-full border border-gray-700 text-gray-500 text-[9px] cursor-help select-none">?</span>
                              <div className="pointer-events-none absolute bottom-[calc(100%+6px)] left-1/2 -translate-x-1/2 hidden group-hover/tpcancel:block z-50 w-52 bg-[#1e293b] border border-[#334155] rounded-md p-2 text-[10px] text-slate-300 leading-relaxed shadow-xl whitespace-normal">
                                ТП мейна снимается, пока хедж активен. Бот ждёт парного закрытия в направлении хеджа.
                              </div>
                            </div>
                          </div>
                          {/* Переворот */}
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => patch({ hedge_tp_main_mode: 'flip' })}
                              className={`flex-1 py-[7px] px-1 rounded-md text-[11px] font-semibold border transition-colors ${
                                config.hedge_tp_main_mode === 'flip'
                                  ? 'bg-blue-700 border-blue-600 text-white'
                                  : 'bg-transparent border-gray-700 text-gray-500 hover:border-gray-600'
                              }`}
                            >
                              🔄 Переворот
                            </button>
                            <div className="relative group/tpflip flex-shrink-0">
                              <span className="flex items-center justify-center w-[15px] h-[15px] rounded-full border border-gray-700 text-gray-500 text-[9px] cursor-help select-none">?</span>
                              <div className="pointer-events-none absolute bottom-[calc(100%+6px)] right-0 hidden group-hover/tpflip:block z-50 w-56 bg-[#1e293b] border border-[#334155] rounded-md p-2 text-[10px] text-slate-300 leading-relaxed shadow-xl whitespace-normal">
                                ТП мейна не снимается. При срабатывании — хедж-позиция становится новым мейном, выставляется TP <strong className="text-amber-400">+0.5%</strong>, без SL. Бот продолжает мониторинг.
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                      <div>
                        <label className={labelCls}>
                          Отменять СЛ на Main
                          <Tip text="При активации хеджа — отменяет все СЛ-ордера основного бота." />
                        </label>
                        <Toggle
                          options={[{ label: 'Выкл', value: 'false' }, { label: 'Вкл', value: 'true' }]}
                          value={String(config.hedge_cancel_main_sl ?? false)}
                          onChange={v => patch({ hedge_cancel_main_sl: v === 'true' })}
                          optionColors={{ true: 'bg-rose-700 text-white' }}
                        />
                      </div>
                      <div>
                        <label className={labelCls}>
                          Переводить Main в остановлено
                          <Tip text="При активации хеджа — полностью останавливает основной бот." />
                        </label>
                        <Toggle
                          options={[{ label: 'Выкл', value: 'false' }, { label: 'Вкл', value: 'true' }]}
                          value={String(config.hedge_stop_main ?? false)}
                          onChange={v => patch({ hedge_stop_main: v === 'true' })}
                          optionColors={{ true: 'bg-orange-700 text-white' }}
                        />
                      </div>
                    </div>
                  </div>

                </div>
              )}
            </div>
          )}
        </div>

        {/* ── footer ── */}
        {!embedded && (
        <div className="border-t border-white/[.06] px-5 py-3.5">
          {submitError && (
            <div className="mb-2.5 rounded-lg border border-rose-500/30 bg-rose-500/[.1] px-3 py-2 text-[12px] text-rose-300">
              {submitError}
            </div>
          )}
          {submitWarnings.length > 0 && (
            <div className="mb-2.5 rounded-lg border border-orange-500/30 bg-orange-500/[.08] p-3 flex flex-col gap-1.5">
              <div className="text-[11px] font-bold text-orange-400">⚡ Конфликты символов</div>
              {submitWarnings.map((w, i) => (
                <div key={i} className="text-[11px] text-orange-300/90">{w}</div>
              ))}
              <button
                type="button"
                onClick={onClose}
                className="mt-1 self-start rounded-md bg-orange-500/[.15] px-3 py-1 text-[11px] font-semibold text-orange-300 hover:bg-orange-500/[.25] transition-colors"
              >
                Понятно, закрыть
              </button>
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/[.08] bg-white/[.03] px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-white/[.06] disabled:opacity-40"
            >
              Отмена
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!name.trim() || submitting}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[linear-gradient(180deg,#f59e0b,#d97706)] px-4 py-2 text-xs font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,.18),0_4px_12px_-6px_rgba(245,158,11,.5)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {submitting ? 'Сохранение...' : (bot ? 'Сохранить' : 'Создать')}
            </button>
          </div>
        </div>
        )}
      </div>

      {/* Portaled to document.body: when embedded, this form is mounted inside
          MultiBotForm's tab panel, which is display:none on inactive tabs — an in-place
          dialog would mount but stay invisible/unreachable there, and trySubmit()'s promise
          would never resolve, hanging MultiBotForm's "Сохранить" on whatever tab isn't
          this form's own. */}
      {showResetStatsConfirm && bot && createPortal(
        <ResetStatsConfirmModal
          tradesTotal={bot.tradesTotal ?? 0}
          netPnlTotal={bot.netPnlTotal ?? 0}
          tradesWin={bot.tradesWin ?? 0}
          onConfirm={() => { resetStatsRef.current = true; resetAnsweredRef.current = true; setShowResetStatsConfirm(false); void handleSubmit(); }}
          onKeep={bot.isPublic ? undefined : () => { resetStatsRef.current = false; resetAnsweredRef.current = true; setShowResetStatsConfirm(false); void handleSubmit(); }}
          onCancel={() => { resetAnsweredRef.current = false; setShowResetStatsConfirm(false); resolveEmbedded(null); }}
        />,
        document.body
      )}

      {showApplyActiveConfirm && bot && createPortal(
        <SettingsSyncConfirmModal
          title="Применить к активным стратегиям?"
          description={`У бота «${bot.name}» сейчас есть открытые стратегии (${bot.activeStrategiesCount}). Применить новые настройки к ним прямо сейчас (TP/SL и ордера на бирже будут пересчитаны немедленно), или сохранить только для новых стратегий, не трогая уже открытые?`}
          cancelLabel="Нет, только новые стратегии"
          confirmLabel="Да, применить сейчас"
          onCancel={() => handleApplyActiveConfirm(false)}
          onConfirm={() => handleApplyActiveConfirm(true)}
        />,
        document.body
      )}
    </div>
  );
});

// ─── Helpers ───────────────────────────────────────────────────────────────────

/** Dropdown-пикер: только текст + шеврон (ширина задаётся родителем) */
function EnumPicker({ options, value, onChange }: {
  options: string[];
  value: number;
  onChange: (v: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0, width: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (!btnRef.current?.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node))
        setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const toggle = () => {
    if (!open && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      setPos({ top: r.bottom + 4, left: r.left, width: r.width });
    }
    setOpen(o => !o);
  };

  return (
    <div className="relative w-full h-full">
      <button
        ref={btnRef}
        type="button"
        onClick={toggle}
        className="w-full h-full flex items-center gap-1.5 rounded-lg border border-white/[.08] bg-black/[.25] px-2.5 py-[7px] text-[12px] text-slate-200 outline-none transition-colors hover:border-white/[.16] cursor-pointer"
      >
        <span className="flex-1 text-left truncate">{options[value]}</span>
        <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6"
          strokeLinecap="round" strokeLinejoin="round" className="shrink-0 opacity-40">
          <path d="M6 9l6 6 6-6"/>
        </svg>
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          className="fixed z-[9999] rounded-[9px] p-1 flex flex-col gap-px"
          style={{
            top: pos.top,
            left: pos.left,
            minWidth: Math.max(pos.width, 240),
            background: '#181b28',
            border: '1px solid rgba(255,255,255,.22)',
            boxShadow: '0 8px 32px rgba(0,0,0,.85), 0 0 0 1px rgba(255,255,255,.06)',
          }}
        >
          {options.map((label, i) => (
            <button
              key={i}
              type="button"
              onClick={() => { onChange(i); setOpen(false); }}
              className={`flex items-center gap-2 px-[9px] py-[7px] text-[12px] font-medium text-[#cfd5e1] rounded-[6px] w-full text-left transition-colors hover:bg-white/[.06] ${value === i ? 'bg-white/[.05] text-white' : ''}`}
            >
              <span className={`w-[5px] h-[5px] rounded-full shrink-0 transition-colors ${value === i ? 'bg-amber-400' : 'bg-transparent'}`} />
              {label}
            </button>
          ))}
        </div>,
        document.body
      )}
    </div>
  );
}

function MxNum({ value, onChange, cls, err, disabled }: {
  value: number; onChange: (v: number) => void; cls?: string; err?: string | null; disabled?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="relative group">
      <input
        type="text"
        inputMode="decimal"
        disabled={disabled}
        value={draft !== null ? draft : value}
        onChange={e => { setDraft(e.target.value); const n = parseFloat(e.target.value); if (!isNaN(n)) onChange(n); }}
        onBlur={() => { if (draft !== null && draft !== '' && draft !== '-') { const n = parseFloat(draft); if (!isNaN(n)) onChange(n); } setDraft(null); }}
        onFocus={() => setDraft(String(value))}
        className={cls ?? 'bg-gray-900 border border-gray-700 rounded py-1 px-1 text-[11px] text-gray-100 text-center w-full outline-none focus:border-amber-500'}
      />
      {err && (
        <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1 z-[200] px-2 py-1 text-[9px] bg-red-950 border border-red-600 text-red-200 rounded whitespace-nowrap pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity shadow-lg">
          {err}
        </div>
      )}
    </div>
  );
}

function MxNull({ value, onChange, err }: {
  value: number | null; onChange: (v: number | null) => void; err?: string | null;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const display = draft !== null ? draft : (value === null ? '' : String(value));
  return (
    <div className="relative group">
      <input
        type="text"
        inputMode="decimal"
        placeholder="—"
        value={display}
        onChange={e => {
          setDraft(e.target.value);
          const n = parseFloat(e.target.value);
          if (!isNaN(n)) onChange(n);
          else if (e.target.value === '' || e.target.value === '-') onChange(null);
        }}
        onBlur={() => {
          if (draft !== null) {
            if (draft === '' || draft === '-') onChange(null);
            else { const n = parseFloat(draft); onChange(isNaN(n) ? null : n); }
          }
          setDraft(null);
        }}
        onFocus={() => setDraft(value === null ? '' : String(value))}
        className={`bg-gray-900 border rounded py-1 px-1 text-[11px] text-center w-full outline-none focus:border-amber-500 ${err ? 'border-red-500 text-gray-100' : value === null && draft === null ? 'border-dashed border-gray-700 text-gray-500' : 'border-gray-700 text-gray-100'}`}
      />
      {err && (
        <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1 z-[200] px-2 py-1 text-[9px] bg-red-950 border border-red-600 text-red-200 rounded whitespace-nowrap pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity shadow-lg">
          {err}
        </div>
      )}
    </div>
  );
}

/** Small section divider with icon and color */
function SectionHeader({ children, icon, color }: {
  children: React.ReactNode;
  icon?: string;
  color?: 'amber' | 'blue' | 'green';
}) {
  const cls = color === 'amber' ? 'text-amber-400 border-amber-900/40'
    : color === 'blue'          ? 'text-blue-400  border-blue-900/40'
    :                             'text-green-400 border-green-900/40';
  return (
    <div className={`flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider ${cls} pt-1`}>
      {icon && <span>{icon}</span>}
      <span>{children}</span>
      <div className="h-px flex-1 bg-current opacity-20" />
    </div>
  );
}

/** Simple toggle switch */
function ToggleSwitch({ enabled, onToggle }: { enabled: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className={`w-9 h-5 rounded-full relative transition-colors shrink-0 ${enabled ? 'bg-amber-500' : 'bg-gray-700'}`}
    >
      <span className={`absolute left-0.5 top-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${enabled ? 'translate-x-4' : 'translate-x-0'}`} />
    </button>
  );
}

function Field({ label, children, required, hint }: {
  label: string; children: React.ReactNode; required?: boolean; hint?: string;
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline gap-2">
        <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400">
          {label}{required && <span className="ml-0.5 text-amber-400">*</span>}
        </label>
        {hint && <span className="text-[10px] text-slate-600">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

// ─── BotMultiPicker ────────────────────────────────────────────────────────────

/** Inline multi-select for choosing bots by name (whitelist / blacklist). */
function BotMultiPicker({
  allBots,
  selected,
  onChange,
  color,
  placeholder,
}: {
  allBots:     BotOption[];
  selected:    string[];
  onChange:    (ids: string[]) => void;
  color:       'blue' | 'red';
  placeholder: string;
}) {
  const [search, setSearch] = useState('');
  const [open,   setOpen]   = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const toggle = (id: string) => {
    onChange(selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id]);
  };

  const filtered = allBots.filter(b =>
    !selected.includes(b.id) &&
    b.name.toLowerCase().includes(search.toLowerCase()),
  );

  const tagCls = color === 'blue'
    ? 'border-blue-700/50 bg-blue-900/20 text-blue-300'
    : 'border-rose-700/50 bg-rose-900/20 text-rose-300';

  const dotCls = color === 'blue' ? 'bg-blue-400' : 'bg-rose-400';

  return (
    <div ref={rootRef} className="relative flex flex-col gap-1.5">
      {/* Selected tags */}
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {selected.map(id => {
            const b = allBots.find(x => x.id === id);
            return (
              <span
                key={id}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${tagCls}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${dotCls}`} />
                <span className="max-w-[120px] truncate">{b?.name ?? id}</span>
                <button
                  type="button"
                  onClick={() => toggle(id)}
                  className="ml-0.5 text-current opacity-60 hover:opacity-100"
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}

      {/* Input to open dropdown */}
      <div
        className="flex min-h-[34px] cursor-text items-center gap-2 rounded-lg border border-white/[.08] bg-black/[.25] px-3 py-1.5"
        onClick={() => setOpen(true)}
      >
        {open ? (
          <input
            autoFocus
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={placeholder}
            className="flex-1 bg-transparent text-[12px] text-slate-200 outline-none placeholder:text-slate-500"
          />
        ) : (
          <span className="flex-1 text-[12px] text-slate-500">{placeholder}</span>
        )}
        <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6"
          strokeLinecap="round" strokeLinejoin="round" className="shrink-0 opacity-30 text-slate-400">
          <path d="M6 9l6 6 6-6"/>
        </svg>
      </div>

      {/* Dropdown */}
      {open && (
        <div className="absolute top-full left-0 right-0 z-50 mt-1 max-h-[200px] overflow-y-auto rounded-[9px] border border-white/[.14] bg-[#181b28] p-1 shadow-[0_8px_32px_rgba(0,0,0,.8)]">
          {allBots.length === 0 && (
            <div className="px-3 py-2 text-[11px] text-slate-500">Загрузка ботов...</div>
          )}
          {allBots.length > 0 && filtered.length === 0 && (
            <div className="px-3 py-2 text-[11px] text-slate-500">Ничего не найдено</div>
          )}
          {filtered.map(b => (
            <button
              key={b.id}
              type="button"
              onClick={() => { toggle(b.id); setSearch(''); }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[12px] text-slate-300 transition-colors hover:bg-white/[.06]"
            >
              <div className="flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-md border border-white/[.08] bg-white/[.04] text-slate-500">
                {b.avatarUrl
                  ? <img src={b.avatarUrl} alt="" className="h-full w-full object-cover" />
                  : <Shield size={11} strokeWidth={1.8} />
                }
              </div>
              <span className="flex-1 truncate">{b.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const inputCls =
  'w-full rounded-lg border border-white/[.08] bg-black/[.25] px-3 py-2 text-[13px] text-slate-200 outline-none transition-colors placeholder:text-slate-500 focus:border-amber-500/50';


const labelCls = 'flex items-center text-xs text-gray-500 mb-1';
