import * as React from 'react'
import { CoinIcon } from '../common/CoinIcon'

export function StrategyHeading({symbol,avatar,paired,selected,identity,badge,profit,menu}: {
  symbol:string
  avatar?:string | null
  paired?:boolean
  selected?:boolean
  identity:React.ReactNode
  badge?:React.ReactNode
  profit:React.ReactNode
  menu:React.ReactNode
}) {
  const [failed,setFailed] = React.useState('')
  const tint = paired ? '247,166,0' : '158,118,255'
  return <div style={{
    display:'flex',alignItems:'center',gap:9,minWidth:0,width:paired?'100%':undefined,
    margin:paired?0:'-10px -12px 0',padding:'6px 12px',borderRadius:'11px 11px 0 0',
    background:'linear-gradient(105deg,rgba('+tint+',.14),rgba('+tint+',.035) 85%)',
    borderBottom:'1px solid rgba(255,255,255,.055)',
    boxShadow:selected?'inset 3px 0 #6997ff':undefined,
  }}>
    {avatar && failed!==avatar ? <img alt="" src={avatar} onError={()=>setFailed(avatar)}
      style={{width:34,height:34,objectFit:'cover',borderRadius:9,flexShrink:0}}/> :
      <span style={{width:34,height:34,display:'grid',placeItems:'center',flexShrink:0,background:'rgba('+tint+',.1)',borderRadius:9}}>
        <CoinIcon symbol={symbol} className="w-5 h-5 shrink-0"/>
      </span>}
    <div style={{flex:1,minWidth:0,display:'grid',alignItems:'center',gridTemplateRows:badge?'18px 14px':'auto',lineHeight:'18px',gap:2}}>
      {identity}
      {badge && <div className="[&_button]:truncate" style={{display:'flex',minWidth:0,overflow:'hidden',alignItems:'center',lineHeight:'14px',fontSize:11,fontWeight:600,color:paired?'#ffc35c':'#c5afff'}}>{badge}</div>}
    </div>
    <div title="P&L" style={{fontSize:15,fontWeight:700,fontVariantNumeric:'tabular-nums',whiteSpace:'nowrap'}}>{profit}</div>
    {menu}
  </div>
}
