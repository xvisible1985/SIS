param(
    [string]$SshKey = "$env:USERPROFILE\.ssh\sis-client-db-import-codex",
    [string]$LegacyTarget = 'sql@172.16.1.58'
)

$ErrorActionPreference = 'Stop'

# WARNING: stdout contains the raw legacy password hash and Bybit API credentials.
# This script is intended to be invoked as a pipe into the private migration CLI;
# never run it interactively or redirect its output to a normal log/file.
$sql = @'
SELECT JSON_OBJECT(
  'user', (SELECT JSON_OBJECT('id',id,'username',username,'email',email,'password_hash',password)
           FROM users WHERE id=145),
  'account', (SELECT JSON_OBJECT('id',id,'broker_id',broker_id,'title',title,'enabled',enable=1,'api_key',apiKey,'api_secret',apiSecret)
              FROM accounts WHERE id=299),
  'main', (SELECT JSON_OBJECT('id',id,'symbol',symbol,'trade_side',tradeSide,'is_safe_mode',isSafeMode=1,'trade_enabled',tradeEnable=1,
              'trade_usd',tradeUsd,'leverage',leverage,'margin_type',marginType,'trade_pyramid',tradePiramida,'pyramid_steps',piramidaStep,
              'take_profit_type',takeProfitType,'take_profit_1',takeProfit1,'take_profit_2',takeProfit2,'stop_loss_enabled',stoplossEnable=1)
           FROM params WHERE id=13193),
  'hedge', (SELECT JSON_OBJECT('id',id,'symbol',symbol,'trade_side',tradeSide,'is_safe_mode',isSafeMode=1,'trade_enabled',tradeEnable=1,
              'trade_usd',tradeUsd,'leverage',leverage,'margin_type',marginType,'trade_pyramid',tradePiramida,'pyramid_steps',piramidaStep,
              'take_profit_type',takeProfitType,'take_profit_1',takeProfit1,'take_profit_2',takeProfit2,'stop_loss_enabled',stoplossEnable=1)
            FROM params WHERE id=13192),
  'safe_mode', (SELECT JSON_OBJECT('trade_line',tradeLine,'steps_line',stepsLine,'steps_stop_part_line',stepsStopPartLine,
              'steps_stop_line',stepsStopLine,'trigger_stop_line',triggerStopLine,'take_profit_line',takeProfitLine,'safe_zone_line',safeZoneLine)
                FROM safe_modes WHERE id=13192),
  'orders', (SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
              'id',id,'param_id',param_id,'symbol',symbol,'side',side,'type',type,'orig_qty',origQty,'price',price,'trigger_price',stopPrice,
              'status',status,'executed_qty',executedQty,'executed_value',executedVolumeUsd,'executed_fee',commission,
              'order_id',orderId,'client_order_id',clientOrderId,
              'created_at',IF(placeTime IS NULL,NULL,DATE_FORMAT(placeTime,'%Y-%m-%dT%H:%i:%sZ')),
              'updated_at',IF(modified IS NULL,NULL,DATE_FORMAT(modified,'%Y-%m-%dT%H:%i:%sZ'))
            )),JSON_ARRAY()) FROM orders WHERE account_id=299 AND symbol='AVAXUSDT' AND param_id IN (13192,13193)),
  'matches', (SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
              'id',id,'param_id',param_id,'symbol',symbol,'side',side,'qty',qty,
              'buy_avg_price',buyAvgPrice,'sell_avg_price',sellAvgPrice,'volume_usdt',volumeUsd,'profit_usd',profitUsd,'profit_pct',profitPl,'fees',fees,
              'opened_at',DATE_FORMAT(openTime,'%Y-%m-%dT%H:%i:%sZ'),'closed_at',DATE_FORMAT(closeTime,'%Y-%m-%dT%H:%i:%sZ')
            )),JSON_ARRAY()) FROM matches WHERE account_id=299 AND symbol='AVAXUSDT' AND param_id=0),
  'positions', JSON_ARRAY(),
  'open_orders', JSON_ARRAY()
)
'@

$sqlBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($sql))
$remoteCommand = "echo $sqlBase64 | base64 -d | mysql --batch --raw --skip-column-names -u sql futures"
$lines = & ssh -i $SshKey -o BatchMode=yes -o ConnectTimeout=10 $LegacyTarget $remoteCommand 2>$null
if ($LASTEXITCODE -ne 0) {
    throw 'Legacy scoped export failed; no data was written.'
}
$json = ($lines -join "`n").Trim()
if ($json -notmatch '"account"\s*:\s*\{\s*"id"\s*:\s*299' -or
    $json -notmatch '"main"\s*:\s*\{\s*"id"\s*:\s*13193' -or
    $json -notmatch '"hedge"\s*:\s*\{\s*"id"\s*:\s*13192') {
    throw 'Legacy export scope validation failed; no data was written.'
}
[Console]::Out.Write($json)
