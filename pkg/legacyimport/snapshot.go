package legacyimport

import "time"

// Snapshot is the narrowly scoped, in-memory legacy export. API credentials and
// password hashes are intentionally kept out of all report/output structures.
type Snapshot struct {
	User       LegacyUser     `json:"user"`
	Account    LegacyAccount  `json:"account"`
	Main       LegacyParam    `json:"main"`
	Hedge      LegacyParam    `json:"hedge"`
	SafeMode   SafeMode       `json:"safe_mode"`
	Orders     []LegacyOrder  `json:"orders"`
	Matches    []LegacyMatch  `json:"matches"`
	Positions  []LivePosition `json:"positions"`
	OpenOrders []LiveOrder    `json:"open_orders"`
}

// BatchSnapshot is a source-account export containing several explicitly
// approved strategy pairs. Orders and account-level matches are kept as flat
// lists so the builder can verify every row belongs to exactly one selected
// pair/symbol before planning any writes.
type BatchSnapshot struct {
	User       LegacyUser     `json:"user"`
	Account    LegacyAccount  `json:"account"`
	Pairs      []PairSnapshot `json:"pairs"`
	Orders     []LegacyOrder  `json:"orders"`
	Matches    []LegacyMatch  `json:"matches"`
	Positions  []LivePosition `json:"positions"`
	OpenOrders []LiveOrder    `json:"open_orders"`
}

type PairSnapshot struct {
	Main     LegacyParam `json:"main"`
	Hedge    LegacyParam `json:"hedge"`
	SafeMode SafeMode    `json:"safe_mode"`
}

type LegacyUser struct {
	ID           int    `json:"id"`
	Username     string `json:"username"`
	Email        string `json:"email"`
	PasswordHash string `json:"password_hash"`
}

type LegacyAccount struct {
	ID        int    `json:"id"`
	BrokerID  int    `json:"broker_id"`
	Title     string `json:"title"`
	Enabled   bool   `json:"enabled"`
	APIKey    string `json:"api_key"`
	APISecret string `json:"api_secret"`
}

type LegacyParam struct {
	ID              int     `json:"id"`
	Symbol          string  `json:"symbol"`
	TradeSide       int     `json:"trade_side"`
	IsSafeMode      bool    `json:"is_safe_mode"`
	TradeEnabled    bool    `json:"trade_enabled"`
	TradeUSD        float64 `json:"trade_usd"`
	Leverage        int     `json:"leverage"`
	MarginType      string  `json:"margin_type"`
	TradePyramid    string  `json:"trade_pyramid"`
	PyramidSteps    string  `json:"pyramid_steps"`
	TakeProfitType  int     `json:"take_profit_type"`
	TakeProfit1     float64 `json:"take_profit_1"`
	TakeProfit2     float64 `json:"take_profit_2"`
	StopLossEnabled bool    `json:"stop_loss_enabled"`
}

type SafeMode struct {
	TradeLine         map[string]string `json:"trade_line"`
	StepsLine         map[string]string `json:"steps_line"`
	StepsStopPartLine map[string]string `json:"steps_stop_part_line"`
	StepsStopLine     map[string]string `json:"steps_stop_line"`
	TriggerStopLine   map[string]string `json:"trigger_stop_line"`
	TakeProfitLine    map[string]string `json:"take_profit_line"`
	SafeZoneLine      map[string]string `json:"safe_zone_line"`
}

type LegacyOrder struct {
	ID            int64      `json:"id"`
	ParamID       int        `json:"param_id"`
	Symbol        string     `json:"symbol"`
	Side          string     `json:"side"`
	OrderType     string     `json:"type"`
	OrigQty       float64    `json:"orig_qty"`
	Price         *float64   `json:"price"`
	TriggerPrice  *float64   `json:"trigger_price"`
	Status        string     `json:"status"`
	ExecutedQty   float64    `json:"executed_qty"`
	ExecutedValue float64    `json:"executed_value"`
	ExecutedFee   float64    `json:"executed_fee"`
	OrderID       string     `json:"order_id"`
	ClientOrderID string     `json:"client_order_id"`
	CreatedAt     *time.Time `json:"created_at"`
	UpdatedAt     *time.Time `json:"updated_at"`
}

type LegacyMatch struct {
	ID           int64     `json:"id"`
	ParamID      int       `json:"param_id"`
	Symbol       string    `json:"symbol"`
	Side         string    `json:"side"`
	Qty          float64   `json:"qty"`
	BuyAvgPrice  float64   `json:"buy_avg_price"`
	SellAvgPrice float64   `json:"sell_avg_price"`
	VolumeUSD    float64   `json:"volume_usdt"`
	ProfitUSD    float64   `json:"profit_usd"`
	ProfitPct    float64   `json:"profit_pct"`
	Fees         float64   `json:"fees"`
	OpenedAt     time.Time `json:"opened_at"`
	ClosedAt     time.Time `json:"closed_at"`
}

type LivePosition struct {
	Symbol      string `json:"symbol"`
	Side        string `json:"side"`
	Size        string `json:"size"`
	EntryPrice  string `json:"entry_price"`
	PositionIdx int    `json:"position_idx"`
}

type LiveOrder struct {
	OrderID string `json:"order_id"`
	Symbol  string `json:"symbol"`
	Status  string `json:"status"`
}
