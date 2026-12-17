param(
    [string]$SshKey = "$env:USERPROFILE\.ssh\sis-client-db-import-codex",
    [string]$LegacyTarget = 'sql@172.16.1.58',
    [string]$OutputPath = (Join-Path $env:LOCALAPPDATA 'Temp\kilmani-remaining-snapshot.json')
)

$ErrorActionPreference = 'Stop'

# This snapshot contains the legacy password hash and Bybit API credentials.
# Never write it to the repository or print it; the file ACL is restricted below.
$sql = @'
SELECT JSON_OBJECT(
  'user', (SELECT JSON_OBJECT('id',id,'username',username,'email',email,'password_hash',password) FROM users WHERE id=145),
  'account', (SELECT JSON_OBJECT('id',id,'broker_id',broker_id,'title',title,'enabled',enable=1,'api_key',apiKey,'api_secret',apiSecret) FROM accounts WHERE id=299),
  'pairs', (SELECT JSON_ARRAYAGG(JSON_OBJECT(
      'main', (SELECT JSON_OBJECT('id',id,'symbol',symbol,'trade_side',tradeSide,'is_safe_mode',isSafeMode=1,'trade_enabled',tradeEnable=1,
                'trade_usd',tradeUsd,'leverage',leverage,'margin_type',marginType,'trade_pyramid',tradePiramida,'pyramid_steps',piramidaStep,
                'take_profit_type',takeProfitType,'take_profit_1',takeProfit1,'take_profit_2',takeProfit2,'stop_loss_enabled',stoplossEnable=1)
               FROM params WHERE id=p.main_id),
      'hedge', (SELECT JSON_OBJECT('id',id,'symbol',symbol,'trade_side',tradeSide,'is_safe_mode',isSafeMode=1,'trade_enabled',tradeEnable=1,
                'trade_usd',tradeUsd,'leverage',leverage,'margin_type',marginType,'trade_pyramid',tradePiramida,'pyramid_steps',piramidaStep,
                'take_profit_type',takeProfitType,'take_profit_1',takeProfit1,'take_profit_2',takeProfit2,'stop_loss_enabled',stoplossEnable=1)
                FROM params WHERE id=p.hedge_id),
      'safe_mode', (SELECT JSON_OBJECT('trade_line',tradeLine,'steps_line',stepsLine,'steps_stop_part_line',stepsStopPartLine,
                'steps_stop_line',stepsStopLine,'trigger_stop_line',triggerStopLine,'take_profit_line',takeProfitLine,'safe_zone_line',safeZoneLine)
                FROM safe_modes WHERE id=p.hedge_id)
    )) FROM (
      SELECT 13133 AS main_id,13134 AS hedge_id UNION ALL
      SELECT 13195,13194 UNION ALL SELECT 13493,13494 UNION ALL SELECT 14098,14097 UNION ALL
      SELECT 13423,13424 UNION ALL SELECT 13239,13240 UNION ALL SELECT 13238,13237
    ) p),
  'orders', (SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'id',id,'param_id',param_id,'symbol',symbol,'side',side,'type',type,'orig_qty',origQty,'price',price,'trigger_price',stopPrice,
      'status',status,'executed_qty',executedQty,'executed_value',executedVolumeUsd,'executed_fee',commission,
      'order_id',orderId,'client_order_id',clientOrderId,
      'created_at',IF(placeTime IS NULL,NULL,DATE_FORMAT(placeTime,'%Y-%m-%dT%H:%i:%sZ')),
      'updated_at',IF(modified IS NULL,NULL,DATE_FORMAT(modified,'%Y-%m-%dT%H:%i:%sZ'))
    )),JSON_ARRAY()) FROM orders WHERE account_id=299 AND (
      (symbol='ADAUSDT' AND param_id IN (13133,13134)) OR (symbol='ATOMUSDT' AND param_id IN (13195,13194)) OR
      (symbol='HYPEUSDT' AND param_id IN (13493,13494)) OR (symbol='LTCUSDT' AND param_id IN (14098,14097)) OR
      (symbol='UNIUSDT' AND param_id IN (13423,13424)) OR (symbol='XLMUSDT' AND param_id IN (13239,13240)) OR
      (symbol='XRPUSDT' AND param_id IN (13238,13237))
    )),
  'matches', (SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'id',id,'param_id',param_id,'symbol',symbol,'side',side,'qty',qty,
      'buy_avg_price',buyAvgPrice,'sell_avg_price',sellAvgPrice,'volume_usdt',volumeUsd,'profit_usd',profitUsd,'profit_pct',profitPl,'fees',fees,
      'opened_at',DATE_FORMAT(openTime,'%Y-%m-%dT%H:%i:%sZ'),'closed_at',DATE_FORMAT(closeTime,'%Y-%m-%dT%H:%i:%sZ')
    )),JSON_ARRAY()) FROM matches WHERE account_id=299 AND param_id=0 AND
    symbol IN ('ADAUSDT','ATOMUSDT','HYPEUSDT','LTCUSDT','UNIUSDT','XLMUSDT','XRPUSDT')),
  'positions', JSON_ARRAY(),
  'open_orders', JSON_ARRAY()
)
'@

if (-not (Test-Path -LiteralPath $SshKey)) { throw 'Migration SSH key was not found.' }
$sqlBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($sql))
$remoteCommand = "echo $sqlBase64 | base64 -d | mysql --batch --raw --skip-column-names -u sql futures"
$lines = & ssh -i $SshKey -o BatchMode=yes -o ConnectTimeout=15 $LegacyTarget $remoteCommand 2>$null
if ($LASTEXITCODE -ne 0) { throw 'Read-only legacy export failed; no data was written.' }
$json = ($lines -join "`n").Trim()
try { $snapshot = $json | ConvertFrom-Json } catch { throw 'Legacy export was not valid JSON; no data was written.' }
if ($snapshot.user.id -ne 145 -or $snapshot.account.id -ne 299 -or $snapshot.pairs.Count -ne 7 -or $snapshot.orders.Count -ne 4070 -or $snapshot.matches.Count -ne 1966) {
    throw 'Legacy export scope or row counts differ from the preflight; no data was written.'
}

$directory = Split-Path -Parent $OutputPath
New-Item -ItemType Directory -Force -Path $directory | Out-Null
[System.IO.File]::WriteAllText($OutputPath, $json, [System.Text.UTF8Encoding]::new($false))
$currentPrincipal = "$($env:USERDOMAIN)\$($env:USERNAME):(F)"
& icacls $OutputPath /inheritance:r /grant:r $currentPrincipal '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' | Out-Null
if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $OutputPath -Force -ErrorAction SilentlyContinue
    throw 'Could not restrict access to the temporary snapshot; the file was removed.'
}
Write-Output "snapshot_saved=true pairs=$($snapshot.pairs.Count) orders=$($snapshot.orders.Count) matches=$($snapshot.matches.Count) path=$OutputPath"
