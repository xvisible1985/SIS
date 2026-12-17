package legacyimport

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"sis/pkg/strategy"
)

const (
	legacyAccountID = 299
	legacyMainID    = 13193
	legacyHedgeID   = 13192
	pilotSymbol     = "AVAXUSDT"
)

type approvedPair struct {
	mainID  int
	hedgeID int
}

var approvedKilmaniPairs = map[string]approvedPair{
	"ADAUSDT":  {mainID: 13133, hedgeID: 13134},
	"ATOMUSDT": {mainID: 13195, hedgeID: 13194},
	"HYPEUSDT": {mainID: 13493, hedgeID: 13494},
	"LTCUSDT":  {mainID: 14098, hedgeID: 14097},
	"UNIUSDT":  {mainID: 13423, hedgeID: 13424},
	"XLMUSDT":  {mainID: 13239, hedgeID: 13240},
	"XRPUSDT":  {mainID: 13238, hedgeID: 13237},
	"AVAXUSDT": {mainID: legacyMainID, hedgeID: legacyHedgeID},
}

type StrategyConfig struct {
	Symbol                string                      `json:"symbol"`
	Direction             string                      `json:"direction"`
	StrategyType          string                      `json:"strategy_type"`
	Status                string                      `json:"status"`
	GridSizeUSDT          float64                     `json:"grid_size_usdt"`
	GridLevels            int                         `json:"grid_levels"`
	Leverage              int                         `json:"leverage"`
	MarginType            string                      `json:"margin_type"`
	HedgeMode             bool                        `json:"hedge_mode"`
	Steps                 []strategy.GridStep         `json:"steps,omitempty"`
	TrailingStopEnabled   bool                        `json:"trailing_stop_enabled"`
	TrailingActivationPct float64                     `json:"trailing_activation_pct"`
	TrailingCallbackPct   float64                     `json:"trailing_callback_pct"`
	StopLossPct           float64                     `json:"stop_loss_pct"`
	SizeAsMain            bool                        `json:"size_as_main"`
	MatrixEntry           *strategy.MatrixEntryLevel  `json:"matrix_entry_level,omitempty"`
	MatrixLevels          []strategy.MatrixLevel      `json:"matrix_levels,omitempty"`
	AdoptPositionData     *strategy.AdoptPositionData `json:"adopt_position_data,omitempty"`
}

type Adoption struct {
	StrategyRole string `json:"strategy_role"`
	Symbol       string `json:"symbol"`
	Side         string `json:"side"`
	Size         string `json:"size"`
	EntryPrice   string `json:"entry_price"`
	PositionIdx  int    `json:"position_idx"`
}

type Plan struct {
	Main          StrategyConfig
	Hedge         StrategyConfig
	LiveAdoptions []Adoption
	OrderCounts   []StatusCount
	OrderTotal    int
	ZeroQtyOrders int
	MatchTotal    int
	MatchLong     int
	MatchShort    int
	MatchFrom     time.Time
	MatchTo       time.Time
	MatchLongPnL  float64
	MatchShortPnL float64
	MatchFees     float64
	NoOpenOrders  bool
	user          LegacyUser
	account       LegacyAccount
	orders        []LegacyOrder
	matches       []LegacyMatch
}

type StatusCount struct {
	ParamID int    `json:"param_id"`
	Status  string `json:"status"`
	Count   int    `json:"count"`
}

func BuildPlan(s Snapshot) (Plan, error) {
	if s.User.ID != 145 || strings.TrimSpace(s.User.Username) != "Kilmani" || strings.TrimSpace(s.User.Email) == "" {
		return Plan{}, fmt.Errorf("legacy user does not match approved Kilmani source")
	}
	if !strings.HasPrefix(s.User.PasswordHash, "$2y$") && !strings.HasPrefix(s.User.PasswordHash, "$2b$") && !strings.HasPrefix(s.User.PasswordHash, "$2a$") {
		return Plan{}, fmt.Errorf("legacy password hash is not a supported bcrypt hash")
	}
	if s.Account.ID != legacyAccountID || s.Account.BrokerID != 2 || !s.Account.Enabled || s.Account.APIKey == "" || s.Account.APISecret == "" {
		return Plan{}, fmt.Errorf("legacy exchange account is not a valid enabled Bybit account 299")
	}
	symbol := strings.ToUpper(strings.TrimSpace(s.Main.Symbol))
	pair, approved := approvedKilmaniPairs[symbol]
	if !approved || s.Main.ID != pair.mainID || s.Hedge.ID != pair.hedgeID || s.Hedge.Symbol != symbol ||
		s.Main.Symbol != symbol || s.Main.IsSafeMode || !s.Hedge.IsSafeMode ||
		(s.Main.TradeSide != 1 && s.Main.TradeSide != -1) || s.Hedge.TradeSide != -s.Main.TradeSide {
		return Plan{}, fmt.Errorf("legacy rows do not match an approved Main/Safe pair")
	}
	if s.Main.TradeUSD <= 0 || s.Main.Leverage <= 0 || s.Main.StopLossEnabled || !supportedMargin(s.Main.MarginType) {
		return Plan{}, fmt.Errorf("main configuration has unsupported base, leverage, or stop-loss values")
	}
	if s.Hedge.Leverage <= 0 || !supportedMargin(s.Hedge.MarginType) {
		return Plan{}, fmt.Errorf("hedge leverage is invalid")
	}
	if len(s.Positions) != 2 || len(s.OpenOrders) != 0 {
		return Plan{}, fmt.Errorf("live Bybit snapshot for %s changed: expected both position sides and no open orders", symbol)
	}

	mainSteps, err := mapGridSteps(s.Main.TradePyramid, s.Main.PyramidSteps)
	if err != nil {
		return Plan{}, fmt.Errorf("map main grid: %w", err)
	}
	levels, entry, err := mapMatrix(s.SafeMode)
	if err != nil {
		return Plan{}, fmt.Errorf("map hedge matrix: %w", err)
	}
	positions, err := mapPositionsForPair(s.Positions, symbol, s.Main.TradeSide, s.Hedge.TradeSide)
	if err != nil {
		return Plan{}, err
	}
	counts := make(map[string]int)
	zeroQtyOrders := 0
	for _, o := range s.Orders {
		if o.Symbol != symbol || (o.ParamID != s.Main.ID && o.ParamID != s.Hedge.ID) || o.ID <= 0 {
			return Plan{}, fmt.Errorf("legacy order falls outside the approved %s pair scope", symbol)
		}
		if (strings.ToUpper(strings.TrimSpace(o.Side)) != "BUY" && strings.ToUpper(strings.TrimSpace(o.Side)) != "SELL") || o.OrigQty < 0 {
			return Plan{}, fmt.Errorf("legacy order is missing a valid side or has a negative original quantity")
		}
		if o.OrigQty == 0 {
			if o.ExecutedQty != 0 || o.ExecutedValue != 0 || strings.TrimSpace(o.Status) != "" || strings.TrimSpace(o.OrderType) != "" {
				return Plan{}, fmt.Errorf("legacy order has zero original quantity but non-empty execution or state")
			}
			zeroQtyOrders++
		}
		status := normalizedStatus(o.Status)
		counts[fmt.Sprintf("%d:%s", o.ParamID, status)]++
	}
	statusCounts := make([]StatusCount, 0, len(counts))
	for key, count := range counts {
		parts := strings.SplitN(key, ":", 2)
		paramID, _ := strconv.Atoi(parts[0])
		statusCounts = append(statusCounts, StatusCount{ParamID: paramID, Status: parts[1], Count: count})
	}
	sort.Slice(statusCounts, func(i, j int) bool {
		if statusCounts[i].ParamID != statusCounts[j].ParamID {
			return statusCounts[i].ParamID < statusCounts[j].ParamID
		}
		return statusCounts[i].Status < statusCounts[j].Status
	})
	var matchLong, matchShort int
	var longPnL, shortPnL, fees float64
	var matchFrom, matchTo time.Time
	for _, m := range s.Matches {
		if m.Symbol != symbol || m.ParamID != 0 || m.ID <= 0 {
			return Plan{}, fmt.Errorf("legacy match falls outside the approved account-level %s history scope", symbol)
		}
		if matchFrom.IsZero() || m.OpenedAt.Before(matchFrom) {
			matchFrom = m.OpenedAt
		}
		if m.ClosedAt.After(matchTo) {
			matchTo = m.ClosedAt
		}
		switch strings.ToUpper(m.Side) {
		case "LONG":
			matchLong++
			longPnL += m.ProfitUSD
		case "SHORT":
			matchShort++
			shortPnL += m.ProfitUSD
		default:
			return Plan{}, fmt.Errorf("legacy match has unsupported side")
		}
		fees += m.Fees
	}
	return Plan{
		Main: StrategyConfig{Symbol: symbol, Direction: legacyDirection(s.Main.TradeSide), StrategyType: "grid", Status: "paused", GridSizeUSDT: s.Main.TradeUSD, GridLevels: len(mainSteps), Leverage: s.Main.Leverage, MarginType: "cross", HedgeMode: true, Steps: mainSteps, TrailingStopEnabled: s.Main.TakeProfitType == 2, TrailingActivationPct: s.Main.TakeProfit1, TrailingCallbackPct: s.Main.TakeProfit2, StopLossPct: 0,
			AdoptPositionData: &strategy.AdoptPositionData{Size: positions["main"].Size, EntryPrice: positions["main"].EntryPrice}},
		Hedge: StrategyConfig{Symbol: symbol, Direction: legacyDirection(s.Hedge.TradeSide), StrategyType: "matrix", Status: "paused", GridSizeUSDT: s.Main.TradeUSD, GridLevels: 1 + len(levels), Leverage: s.Hedge.Leverage, MarginType: "cross", HedgeMode: true, SizeAsMain: true, MatrixEntry: entry, MatrixLevels: levels,
			AdoptPositionData: &strategy.AdoptPositionData{Size: positions["hedge"].Size, EntryPrice: positions["hedge"].EntryPrice}},
		LiveAdoptions: []Adoption{positions["main"], positions["hedge"]}, OrderCounts: statusCounts, OrderTotal: len(s.Orders), ZeroQtyOrders: zeroQtyOrders, MatchTotal: len(s.Matches), MatchLong: matchLong, MatchShort: matchShort, MatchFrom: matchFrom, MatchTo: matchTo, MatchLongPnL: longPnL, MatchShortPnL: shortPnL, MatchFees: fees, NoOpenOrders: len(s.OpenOrders) == 0,
		user: s.User, account: s.Account, orders: append([]LegacyOrder(nil), s.Orders...), matches: append([]LegacyMatch(nil), s.Matches...),
	}, nil
}

func (p Plan) ReportJSON() string {
	report := struct {
		Source        string         `json:"source"`
		User          map[string]any `json:"user"`
		Account       map[string]any `json:"account"`
		Main          StrategyConfig `json:"main"`
		Hedge         StrategyConfig `json:"hedge"`
		LiveAdoptions []Adoption     `json:"live_adoptions"`
		OrderTotal    int            `json:"order_total"`
		ZeroQtyOrders int            `json:"zero_quantity_technical_orders"`
		OrderCounts   []StatusCount  `json:"order_counts"`
		MatchTotal    int            `json:"account_level_matches"`
		MatchLong     int            `json:"match_long_count"`
		MatchShort    int            `json:"match_short_count"`
		MatchFrom     time.Time      `json:"match_from"`
		MatchTo       time.Time      `json:"match_to"`
		MatchLongPnL  float64        `json:"match_long_profit_usdt"`
		MatchShortPnL float64        `json:"match_short_profit_usdt"`
		MatchFees     float64        `json:"match_fees_usdt"`
		Executions    int            `json:"individual_executions_imported"`
	}{
		Source:  "legacy account 299, AVAXUSDT params 13192/13193",
		User:    map[string]any{"id": p.user.ID, "username": p.user.Username, "email": p.user.Email, "password_hash_action": "replace existing SIS password with legacy bcrypt hash"},
		Account: map[string]any{"id": p.account.ID, "exchange": "bybit", "label": "Bybit", "active": true, "credentials": "re-encrypted with SIS key"},
		Main:    p.Main, Hedge: p.Hedge, LiveAdoptions: p.LiveAdoptions,
		OrderTotal: p.OrderTotal, ZeroQtyOrders: p.ZeroQtyOrders, OrderCounts: p.OrderCounts, MatchTotal: p.MatchTotal, MatchLong: p.MatchLong, MatchShort: p.MatchShort, MatchFrom: p.MatchFrom, MatchTo: p.MatchTo, MatchLongPnL: p.MatchLongPnL, MatchShortPnL: p.MatchShortPnL, MatchFees: p.MatchFees, Executions: 0,
	}
	b, _ := json.MarshalIndent(report, "", "  ")
	return string(b)
}

func mapGridSteps(pyramid, steps string) ([]strategy.GridStep, error) {
	sizes, err := parseFloatList(pyramid)
	if err != nil {
		return nil, err
	}
	prices, err := parseFloatList(steps)
	if err != nil {
		return nil, err
	}
	if len(sizes) == 0 || len(sizes) != len(prices) {
		return nil, fmt.Errorf("grid multiplier and price-step counts differ")
	}
	out := make([]strategy.GridStep, len(sizes))
	for i := range sizes {
		out[i] = strategy.GridStep{PriceMovePct: prices[i], SizePct: sizes[i] * 100}
	}
	return out, nil
}

func parseFloatList(raw string) ([]float64, error) {
	parts := strings.Split(raw, "-")
	values := make([]float64, len(parts))
	for i, part := range parts {
		value, err := strconv.ParseFloat(strings.ReplaceAll(strings.TrimSpace(part), ",", "."), 64)
		if err != nil {
			return nil, fmt.Errorf("invalid numeric list value")
		}
		values[i] = value
	}
	return values, nil
}

func mapMatrix(s SafeMode) ([]strategy.MatrixLevel, *strategy.MatrixEntryLevel, error) {
	entrySize, err := value(s.TradeLine, "step0")
	if err != nil {
		return nil, nil, err
	}
	entry := &strategy.MatrixEntryLevel{SizePct: entrySize}
	levels := make([]strategy.MatrixLevel, 0, 12)
	for slot := 1; slot <= 10; slot++ {
		key := fmt.Sprintf("step%d", slot)
		size, present, e := optionalSlotValue(s.TradeLine, key)
		if e != nil {
			return nil, nil, e
		}
		if !present {
			if hasConfiguredSlotAfter(s.TradeLine, "step", slot+1, 10) {
				return nil, nil, fmt.Errorf("matrix has a gap after %s", key)
			}
			break
		}
		step, e := value(s.StepsLine, key)
		if e != nil {
			return nil, nil, e
		}
		level := strategy.MatrixLevel{Direction: "above", PriceStepPct: step, SizePct: size}
		if v, e := optionalValue(s.StepsStopPartLine, key); e != nil {
			return nil, nil, e
		} else if v != nil {
			level.StopPct = v
		}
		if v, e := optionalValue(s.TriggerStopLine, key); e != nil {
			return nil, nil, e
		} else if v != nil {
			level.StopCondPct = v
		}
		if v, e := optionalValue(s.StepsStopLine, key); e != nil {
			return nil, nil, e
		} else if v != nil {
			level.StopReplacePct = v
		}
		if v, e := optionalValue(s.SafeZoneLine, key); e != nil {
			return nil, nil, e
		} else if v != nil {
			level.SafeZonePct = v
		}
		levels = append(levels, level)
	}
	for slot := 1; slot <= 10; slot++ {
		key := fmt.Sprintf("stepm%d", slot)
		size, present, e := optionalSlotValue(s.TradeLine, key)
		if e != nil {
			return nil, nil, e
		}
		if !present {
			if hasConfiguredSlotAfter(s.TradeLine, "stepm", slot+1, 10) {
				return nil, nil, fmt.Errorf("counter matrix has a gap after %s", key)
			}
			break
		}
		step, e := value(s.StepsLine, key)
		if e != nil {
			return nil, nil, e
		}
		level := strategy.MatrixLevel{Direction: "below", PriceStepPct: step, SizePct: size}
		if v, e := optionalValue(s.TakeProfitLine, key); e != nil {
			return nil, nil, e
		} else if v != nil {
			level.TPPct = v
		}
		levels = append(levels, level)
	}
	return levels, entry, nil
}

func value(values map[string]string, key string) (float64, error) {
	v, ok := values[key]
	if !ok || strings.TrimSpace(v) == "" || strings.TrimSpace(v) == "-" {
		return 0, fmt.Errorf("missing required matrix value %s", key)
	}
	n, err := strconv.ParseFloat(strings.ReplaceAll(strings.TrimSpace(v), ",", "."), 64)
	if err != nil {
		return 0, fmt.Errorf("invalid matrix value %s", key)
	}
	return n, nil
}

func optionalValue(values map[string]string, key string) (*float64, error) {
	v, ok := values[key]
	if !ok || strings.TrimSpace(v) == "" || strings.TrimSpace(v) == "-" {
		return nil, nil
	}
	n, err := strconv.ParseFloat(strings.ReplaceAll(strings.TrimSpace(v), ",", "."), 64)
	if err != nil {
		return nil, fmt.Errorf("invalid optional matrix value %s", key)
	}
	return &n, nil
}

func mapPositions(rows []LivePosition) (map[string]Adoption, error) {
	return mapPositionsForPair(rows, pilotSymbol, 1, -1)
}

func mapPositionsForPair(rows []LivePosition, symbol string, mainTradeSide, hedgeTradeSide int) (map[string]Adoption, error) {
	out := make(map[string]Adoption, 2)
	for _, p := range rows {
		if p.Symbol != symbol {
			return nil, fmt.Errorf("live position falls outside %s scope", symbol)
		}
		size, err := strconv.ParseFloat(p.Size, 64)
		if err != nil || size <= 0 {
			return nil, fmt.Errorf("invalid live position size")
		}
		entry, err := strconv.ParseFloat(p.EntryPrice, 64)
		if err != nil || entry <= 0 {
			return nil, fmt.Errorf("invalid live position entry price")
		}
		role, side := "", ""
		if p.Side == "Buy" && p.PositionIdx == 1 {
			side = "Buy"
		} else if p.Side == "Sell" && p.PositionIdx == 2 {
			side = "Sell"
		} else {
			return nil, fmt.Errorf("live position direction/index does not match the selected hedge-mode pair")
		}
		tradeSide := 1
		if side == "Sell" {
			tradeSide = -1
		}
		switch tradeSide {
		case mainTradeSide:
			role = "main"
		case hedgeTradeSide:
			role = "hedge"
		default:
			return nil, fmt.Errorf("live position side does not map to either pair leg")
		}
		if _, ok := out[role]; ok {
			return nil, fmt.Errorf("duplicate live position for pair leg")
		}
		out[role] = Adoption{StrategyRole: role, Symbol: p.Symbol, Side: side, Size: p.Size, EntryPrice: p.EntryPrice, PositionIdx: p.PositionIdx}
	}
	if len(out) != 2 {
		return nil, fmt.Errorf("both live position sides are required for this pilot")
	}
	return out, nil
}

func normalizedStatus(raw string) string {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "NEW":
		return "New"
	case "FILLED":
		return "Filled"
	case "CANCELED", "CANCELLED":
		return "Cancelled"
	case "DEACTIVATED":
		return "Deactivated"
	case "UNTRIGGERED":
		return "Untriggered"
	case "REJECTED":
		return "Rejected"
	default:
		return "LegacyUnknown"
	}
}

func legacyDirection(tradeSide int) string {
	if tradeSide < 0 {
		return "short"
	}
	return "long"
}

func supportedMargin(raw string) bool {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "CROSSED", "CROSS":
		return true
	default:
		return false
	}
}

func optionalSlotValue(values map[string]string, key string) (float64, bool, error) {
	v, ok := values[key]
	if !ok || strings.TrimSpace(v) == "" || strings.TrimSpace(v) == "-" {
		return 0, false, nil
	}
	n, err := strconv.ParseFloat(strings.ReplaceAll(strings.TrimSpace(v), ",", "."), 64)
	if err != nil {
		return 0, false, fmt.Errorf("invalid matrix value %s", key)
	}
	return n, true, nil
}

func hasConfiguredSlotAfter(values map[string]string, prefix string, start, end int) bool {
	for slot := start; slot <= end; slot++ {
		if v, ok := values[fmt.Sprintf("%s%d", prefix, slot)]; ok && strings.TrimSpace(v) != "" && strings.TrimSpace(v) != "-" {
			return true
		}
	}
	return false
}
