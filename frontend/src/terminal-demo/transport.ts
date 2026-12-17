import { apiClient } from '../api/client'

const accountId = 'orion-futures'
const timestamp = '2026-12-15T12:00:00Z'
const account = { id: accountId, exchange: 'bybit', label: 'Orion Futures', is_active: true, api_key_masked: '••••', created_at: timestamp }
const bots = ['Atlas Grid', 'Orion Hedge', 'Vector Matrix'].map((name, i) => ({
  id: 'bot-' + i, name, ownerId: 'alex', ownerName: 'Алекс Ветров', isOwn: true,
  accountId, status: i === 2 ? 'stopped' : 'active', createdAt: timestamp,
  description: '', strategyConfig: { bot_kind: i === 1 ? 'hedge' : i === 2 ? 'matrix' : 'signal' },
  activeStrategiesCount: i === 1 ? 2 : i === 0 ? 1 : 0,
}))
const examples = [
  { id: 'a1000000-demo', symbol: 'BTCUSDT', direction: 'long', kind: 'grid', bot: 0, base: 92000, pnl: 8.4, size: .006 },
  { id: 'a2000000-demo', symbol: 'ETHUSDT', direction: 'long', kind: 'grid', bot: 1, base: 3200, pnl: 5.2, size: .2 },
  { id: 'a3000000-demo', symbol: 'ETHUSDT', direction: 'short', kind: 'matrix', bot: 1, base: 3215, pnl: -1.1, size: .1, main: 'a2000000-demo' },
  { id: 'a4000000-demo', symbol: 'SOLUSDT', direction: 'short', kind: 'matrix', bot: 2, base: 135, pnl: -1.2, size: .8 },
]
type Example = typeof examples[number]
const money = (value: number) => Number(value.toFixed(2))
const side = (s: Example) => s.direction === 'long' ? 'Buy' : 'Sell'
const closeSide = (s: Example) => s.direction === 'long' ? 'Sell' : 'Buy'
const sign = (s: Example) => s.direction === 'long' ? 1 : -1
const mark = (s: Example) => s.symbol === 'ETHUSDT' ? 3226 : money(s.base + s.pnl / s.size * sign(s))
const strategies = examples.map(s => ({
  id: s.id, account_id: accountId, symbol: s.symbol, category: 'linear', direction: s.direction,
  status: 'active', strategy_type: s.kind, hedged_strategy_id: s.main,
  bot_id: bots[s.bot].id, bot_name: bots[s.bot].name,
  grid_levels: 3, grid_active: 2, max_stop_active: 2, grid_step_pct: 1.2, grid_size_usdt: 90,
  tp_mode: 'total', tp_pct: 3, sl_type: 'conditional', sl_pct: 4,
  signal_filter: false, leverage: 3, margin_type: 'isolated', hedge_mode: true, entry_order_type: 'limit',
  signal_configs: [], steps: null, matrix_levels: null, trailing_stop_enabled: false,
  trailing_activation_pct: null, trailing_callback_pct: null, created_at: timestamp, updated_at: timestamp,
  volume_usdt: money(s.size*s.base), active_levels: 1, last_pnl: s.pnl, last_filled_price: s.base, current_cycle_num: 1,
}))
const positionList = examples.map(s => ({
  symbol: s.symbol, side: side(s), size: String(s.size), entryPrice: String(s.base), markPrice: String(mark(s)),
  liqPrice: String(money(s.base*(1-sign(s)*.25))), unrealisedPnl: String(s.pnl), positionIM: String(money(s.base*s.size/3)),
  leverage: '3', positionIdx: s.direction === 'long' ? 1 : 2, category: 'linear',
}))
function order(s: Example, role: 'tp'|'sl'|'lvl', factor: number) {
  const price = String(money(s.base*(1+sign(s)*factor)))
  return { orderId: s.id+'-'+role, orderLinkId: 'SIS_STR-'+s.id.slice(0,8)+ (role==='lvl' ? '-1-2' : '-'+role+'-1-2'),
    symbol: s.symbol, side: role === 'lvl' ? side(s) : closeSide(s), orderType: role === 'sl' ? 'Market' : 'Limit',
    price: role === 'sl' ? '0' : price, triggerPrice: role === 'sl' ? price : '', qty: String(s.size),
    cumExecQty: '0', orderStatus: role === 'sl' ? 'Untriggered' : 'New', category: 'linear', orderFilter: role === 'sl' ? 'StopOrder' : 'Order',
  }
}
const orders = examples.flatMap(s => [order(s,'lvl',-.012),order(s,'tp',.03),order(s,'sl',-.04)])
function state(s: Example) {
  return {
    cycle_num: 1, start_price: s.base, avg_entry: s.base, started_at: timestamp, volume_usdt: s.size*s.base,
    tp_order_id: s.id+'-tp', sl_order_id: s.id+'-sl',
    levels: [1,2,3].map(i=>({level_idx:i,side:side(s),target_price:money(s.base*(1-sign(s)*.012*(i-1))),
      size_usdt:90,status:i===1?'filled':i===2?'placed':'pending',filled_price:i===1?s.base:0,
      exchange_order_id:i===2?s.id+'-lvl':'',slot:s.kind==='matrix'?i:null})).concat(s.id==='a3000000-demo'?[0,-1].map((slot,i)=>({level_idx:4+i,side:side(s),target_price:s.base,size_usdt:48,status:'sl_closed',filled_price:s.base,exchange_order_id:'matrix-stop-'+i,slot})):[]),
  }
}
const entries = examples.map((s,i)=>({
  id:'fill-'+i, account_id: accountId, exchange:'bybit', symbol:s.symbol, category:'linear', side:side(s),
  order_id:'open-'+i, exec_id:'exec-'+i, order_link_id:'SIS_STR-'+s.id.slice(0,8)+'-1-1',
  price:String(s.base), qty:String(s.size), exec_price:String(s.base), exec_qty:String(s.size), exec_fee:'0.15', exec_value:String(money(s.base*s.size)), exec_type:'Trade',
  exec_time:new Date(Date.parse(timestamp)-16*3600000).toISOString(), created_at:timestamp, is_maker:true, fee_rate:'0.0002',
}))
const matrixExits = [{slot:'0',hours:25,price:'3260.50',qty:'0.025'},{slot:'n1',hours:4,price:'3244.10',qty:'0.015'}].map((exit,i)=>({
  ...entries[2], id:'matrix-sl-'+i, exec_id:'matrix-sl-'+i, order_id:'matrix-stop-'+i,
  side:'Buy', order_link_id:'SIS_STR-a3000000-msl-'+exit.slot+'-'+(i+1),
  price:exit.price, qty:exit.qty, exec_price:exit.price, exec_qty:exit.qty,
  exec_value:String(Number(exit.price)*Number(exit.qty)), exec_fee:'0.03', is_maker:false,
  exec_time:new Date(Date.parse(timestamp)-exit.hours*3600000).toISOString(),
}))
const executions = [...entries,...matrixExits].sort((a,b)=>b.exec_time.localeCompare(a.exec_time))
const history = executions.map(e=>({...e, id:e.order_id, status:'Filled', order_status:'Filled', order_type:'Limit',
  price:e.exec_price, qty:e.exec_qty, cum_exec_qty:e.exec_qty, avg_price:e.exec_price, updated_at:timestamp}))
const pnl = examples.filter(s=>!s.main).map((s,i)=>({
  symbol:s.symbol, side:closeSide(s), qty:String(s.size), avgEntryPrice:String(s.base), avgExitPrice:String(mark(s)),
  cumEntryValue:String(s.base*s.size), cumExitValue:String(mark(s)*s.size),
  closedPnl:['12.40','4.85','-1.20'][i], leverage:'3', fee:'0.15',
  createdTime:String(new Date(timestamp).getTime()-i*3600000), updatedTime:String(new Date(timestamp).getTime()-i*3600000), category:'linear',
}))
function response(path: string, params: Record<string,string> = {}) {
  const match = path.match(/^\/strategies\/([^/]+)\/state$/)
  if (match) return state(examples.find(s=>s.id===match[1]) ?? examples[0])
  if (path==='/accounts') return [account]
  if (path.endsWith('/balance')) return {ok:true,equity:2480.6,available:1240,equity_change_usd:16.05,equity_change_percent:.65}
  if (path.endsWith('/positions')) return {ok:true,positions:positionList}
  if (path.startsWith('/accounts/')) return account
  if (path==='/account/profile') return {email:'alex@example.com',username:'Алекс Ветров',is_admin:false,novabot_balance:180}
  if (path==='/strategies') return strategies
  if (path==='/bots') return {catalog:[],mine:bots}
  if (path==='/trader/orders') return {orders:history,total:history.length,page:1,limit:50}
  if (path==='/trader/executions') { const filtered=params.symbol?executions.filter(e=>e.symbol===params.symbol):executions;return {executions:filtered,total:filtered.length,page:1,limit:50} }
  if (path==='/trader/pnl') return {list:params.category && params.category!=='linear'?[]:pnl,nextCursor:''}
  if (path.endsWith('/events')) return {total:0,events:[]}
  return []
}
const marketScale = {BTCUSDT:1,ETHUSDT:1.28,SOLUSDT:1.65}
const regimes = [
  {drift:.00008,vol:.0009}, {drift:.00044,vol:.0026},
  {drift:-.00067,vol:.0062}, {drift:.00007,vol:.0017},
  {drift:.00058,vol:.0038}, {drift:-.00022,vol:.0022},
]
function variation(seed:number,index:number,channel:number) {
  let n=Math.imul(index+channel*271+seed,0x45d9f3b)
  n=Math.imul(n^(n>>>16),0x45d9f3b)
  return ((n^(n>>>16))>>>0)/4294967296
}
function market(url:URL) {
  const symbol=url.searchParams.get('symbol')??'BTCUSDT'
  const example=examples.find(s=>s.symbol===symbol)??examples[0]
  if(url.pathname.endsWith('/tickers'))return {result:{list:[{lastPrice:String(mark(example)),turnover24h:'38120000'}]}}
  const interval=url.searchParams.get('interval')??'60'
  const minutes=Number(interval)||({D:1440,W:10080,M:43200}[interval as 'D'|'W'|'M']??1440)
  const duration=minutes*60_000
  const anchor=Math.floor(Date.parse(timestamp)/duration)*duration
  const end=Number(url.searchParams.get('end')||anchor)
  const last=Math.min(0,Math.floor((end-anchor)/duration))
  const count=Math.min(200,Math.max(1,Number(url.searchParams.get('limit'))||120))
  const first=Math.max(-4000,last-count+1)
  const seed=Array.from(symbol).reduce((hash,ch)=>Math.imul(hash,31)+ch.charCodeAt(0),minutes)
  const scale=(marketScale[symbol as keyof typeof marketScale]??1)*Math.min(1.85,Math.sqrt(minutes/60))
  const list:string[][]=[]
  let close=mark(example)
  for(let index=0;index>=first;index--){
    const regime=regimes[Math.floor(-index/27)%regimes.length]
    const noise=variation(seed,index,1)+variation(seed,index,2)+variation(seed,index,3)-1.5
    const shock=variation(seed,index,4)>.965?(variation(seed,index,5)-.5)*regime.vol*7:0
    const move=(regime.drift+noise*regime.vol+shock)*scale
    const open=close*Math.exp(-move)
    const wick=regime.vol*scale*(.14+Math.abs(noise)*.3+Math.abs(shock)*20)
    const high=Math.max(open,close)*(1+wick*variation(seed,index,6)**1.3)
    const low=Math.min(open,close)*(1-wick*variation(seed,index,7)**1.3)
    const volume=Math.round((18+variation(seed,index,8)*105)*(1+Math.abs(move)*160+regime.vol*90))
    if(index<=last)list.push([anchor+index*duration,money(open),money(high),money(low),money(close),volume,Math.round(volume*close)].map(String))
    close=open
  }
  return {result:{list}}
}
class DemoSocket {
  static OPEN=1
  readyState=0
  onopen: ((event: Event)=>void)|null=null
  onmessage: ((event: MessageEvent)=>void)|null=null
  private timer: ReturnType<typeof setTimeout>
  constructor(url: string) {
    this.timer=setTimeout(()=>{
      this.readyState=1;this.onopen?.(new Event('open'))
      if(!url.includes('/ws/trader/positions'))return
      for(const value of [
        {type:'account',accountName:account.label},{type:'wallet',availableBalance:1240},
        {type:'position',dataType:'snapshot',data:positionList},{type:'order',dataType:'snapshot',data:orders},
        {type:'log',message:'Atlas Grid · уровень L1 исполнен',error:false},
      ]) this.onmessage?.(new MessageEvent('message',{data:JSON.stringify(value)}))
    },30)
  }
  send() {}
  addEventListener() {}
  removeEventListener() {}
  close(){clearTimeout(this.timer);this.readyState=3}
}
export function installDemoTransport() {
  apiClient.defaults.adapter=async config=>{
    const method=(config.method??'get').toLowerCase()
    if(method!=='get')throw new Error('Торговые действия в демонстрации отключены')
    return {data:response(config.url??'',config.params),status:200,statusText:'OK',headers:{},config}
  }
  window.fetch=async input=>{
    const url=new URL(input instanceof Request?input.url:String(input),location.origin)
    if(url.hostname==='api.bybit.com')return Response.json(market(url))
    return Response.json(response(url.pathname,Object.fromEntries(url.searchParams)))
  }
  window.WebSocket=DemoSocket as unknown as typeof WebSocket
}
