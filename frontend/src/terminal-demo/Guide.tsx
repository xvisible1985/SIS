import { useCallback, useEffect, useRef, useState } from 'react'
import './guide.css'

const cues: {start:number; label:string; tab?:string; card?:string; chart?:string; filter?:string; enabled?:boolean}[] = [
  { start: 0, label: 'Стратегии', tab: 'Стратегии', card: 'ATLAS GRID' },
  { start: 9, label: 'Лонг-нога пары', tab: 'Стратегии', card: 'MAIN GRID' },
  { start: 18, label: 'Шорт-нога пары', tab: 'Стратегии', card: 'HEDGE MATRIX' },
  { start: 26, label: 'Позиции', tab: 'Позиции' },
  { start: 34, label: 'Ордера', tab: 'Ордера' },
  { start: 42, label: 'История', tab: 'История' },
  { start: 50, label: 'Сделки', tab: 'Сделки' },
  { start: 58, label: 'P&L', tab: 'P&L' },
  { start: 66, label: 'Боты', tab: 'Боты' },
  { start: 74, label: 'График · уровни сетки', tab: 'Стратегии', card: 'ATLAS GRID' },
  { start: 85, label: 'Выставленные и виртуальные уровни', chart: 'L2' },
  { start: 97, label: 'Тейк-профит и стоп-лосс', chart: 'TP_LONG' },
  { start: 108, label: 'Частичные стоп-лоссы', tab: 'Стратегии', card: 'HEDGE MATRIX' },
  { start: 113, label: 'Маркеры закрытых слотов', chart: 'markers' },
  { start: 122, label: 'Таймфрейм 15 минут', tab: '15м' },
  { start: 133, label: 'Таймфрейм 4 часа', tab: '4ч' },
  { start: 143, label: 'Таймфрейм 1 час', tab: '1ч' },
  { start: 152, label: 'Фильтры · слои графика', filter: 'open' },
  { start: 166, label: 'Скрываем маркеры SL', filter: 'Маркеры SL', enabled: false },
  { start: 176, label: 'Возвращаем маркеры SL', filter: 'Маркеры SL', enabled: true },
  { start: 185, label: 'Фильтр направления', filter: 'Оба направления', enabled: false },
  { start: 196, label: 'Оба направления', filter: 'Оба направления', enabled: true },
]
const animatedTabs = new Set([...cues.map(cue=>cue.tab).filter((tab): tab is string=>!!tab),'Торговля','Лог','Дебаг','1м','5м','1д','Настройки графика','Выставленные ордера','Взятые ордера','ТейкПрофит','СтопЛосс','Safe Zone','Маркеры SL','Оба направления'])
const strategyHeader = '.rounded-t-xl.cursor-pointer'
const buttonLabel=(button:HTMLElement)=>button.innerText.trim().replace(/\s+/g,' ')
function findButton(title:string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.demo-terminal button')).find(button=>{
    if(button.getClientRects().length&&button.title===title)return true
    const text=buttonLabel(button)
    return (text===title||text.startsWith(title+' ')||(text.startsWith(title)&&/^\d/.test(text.slice(title.length))))&&button.getClientRects().length
  })
}

export function DemoGuide() {
  const [label,setLabel]=useState('Обзор терминала')
  const [indicator,setIndicator]=useState<{rect:DOMRect;pressed:boolean}>()
  const previous=useRef(-1)
  const chapterStart=useRef(0)
  const [chapter,setChapter]=useState(false)
  const timers=useRef<number[]>([])
  const replay=useRef(false)
  const cancel=useCallback(()=>{
    timers.current.forEach(window.clearTimeout)
    timers.current=[]
    setIndicator(undefined)
  },[])
  const later=useCallback((action:()=>void,delay:number)=>{timers.current.push(window.setTimeout(action,delay))},[])
  const animate=useCallback((target:HTMLElement,after?:()=>void)=>{
    target.scrollIntoView({block:'nearest',inline:'nearest'})
    const rect=target.getBoundingClientRect()
    setIndicator({rect,pressed:false})
    later(()=>setIndicator({rect,pressed:true}),320)
    later(()=>{
      if(!target.isConnected)return
      replay.current=true
      try { target.click() } finally { replay.current=false }
      after?.()
    },500)
    later(()=>setIndicator(current=>current?.rect===rect?{rect,pressed:false}:current),670)
  },[later])
  useEffect(()=>{
    const intercept=(event:MouseEvent)=>{
      if(replay.current||event.button!==0||event.ctrlKey||event.shiftKey||event.metaKey||event.altKey||!(event.target instanceof Element))return
      if(!event.target.closest('.demo-terminal'))return
      const button=event.target.closest('button')
      const name=button?buttonLabel(button):''
      const tab=button&&[...animatedTabs].some(t=>button.title===t||name===t||name.startsWith(t+' ')||name.replace(/\d+$/,'')===t)
      const leg=button&&/^(MAIN|HEDGE)\b/.test(name)
      const target=(tab||leg)?button:!button?event.target.closest<HTMLElement>(strategyHeader):null
      if(!target)return
      event.preventDefault()
      event.stopImmediatePropagation()
      cancel()
      animate(target,()=>later(()=>setIndicator(undefined),550))
    }
    document.addEventListener('click',intercept,true)
    return ()=>{
      document.removeEventListener('click',intercept,true)
      timers.current.forEach(window.clearTimeout)
    }
  },[animate,cancel,later])
  function sync(time:number,force=false) {
    let index=cues.length-1
    while(index>0&&cues[index].start>time)index--
    if(!force&&previous.current===index)return
    previous.current=index
    const cue=cues[index]
    setLabel(cue.label)
    // Keep the previous cursor position while it travels to the next target.
    timers.current.forEach(window.clearTimeout)
    timers.current=[]
        if(cue.chart){
      const canvas=document.querySelector<HTMLCanvasElement>('.demo-terminal canvas')
      const targets=Array.from(document.querySelectorAll<HTMLElement>('.demo-terminal div, .demo-terminal span'))
      const priceTag=targets.find(el=>el.childElementCount===0&&el.textContent?.trim().startsWith(cue.chart+' ')&&el.getClientRects().length)
      const chartRect=canvas?.getBoundingClientRect()
      const rect=cue.chart==='markers'&&chartRect
        ?new DOMRect(chartRect.left+chartRect.width*.59,chartRect.top+chartRect.height*.16,chartRect.width*.27,chartRect.height*.32)
        :(priceTag??canvas)?.getBoundingClientRect()
      if(rect)setIndicator({rect,pressed:false})
      return
    }
    if(cue.filter){
      const settings=findButton('Настройки графика')
      const filter=()=>findButton('Маркеры SL')?.parentElement?.parentElement?.querySelectorAll<HTMLButtonElement>('button')
      const applyFilter=()=>{
        const target=Array.from(filter()??[]).find(button=>buttonLabel(button).startsWith(cue.filter!))
        if(!target)return
        const enabled=!!target.querySelector('.text-slate-200')
        if(enabled!==cue.enabled)animate(target)
        else setIndicator({rect:target.getBoundingClientRect(),pressed:false})
      }
      if(cue.filter==='open'){
        if(settings&&!filter())animate(settings)
        else if(settings)setIndicator({rect:settings.getBoundingClientRect(),pressed:false})
      }else if(filter()) applyFilter()
      else if(settings)animate(settings,()=>later(applyFilter,180))
      return
    }
    const tab=cue.tab?findButton(cue.tab):undefined
    const cardTarget=()=>{
      const button=cue.card?findButton(cue.card):undefined
      return cue.card==='ATLAS GRID'?button?.closest<HTMLElement>(strategyHeader):button
    }
    const card=cardTarget()
    if(card)animate(card)
    else if(tab)animate(tab,()=> {
      if(cue.card)later(()=>{
        const target=cardTarget()
        if(target)animate(target)
      },180)
    })
  }
  const audio=useRef<HTMLAudioElement>(null)
  function openChapter(chart:boolean) {
    const player=audio.current
    if(!player)return
    cancel()
    chapterStart.current=chart?74:0
    previous.current=-1
    setChapter(chart)
    player.src=chart?'./terminal-guide-chart.wav':'./terminal-guide-overview.wav'
    void player.play().catch(()=>{})
  }
  const rect=indicator?.rect
  const cursorX=rect?rect.left+Math.min(rect.width*.74,220):0
  const cursorY=rect?rect.top+rect.height*.55:0
  return <div className="demo-guide">
    <audio ref={audio} controls preload="metadata" src="./terminal-guide-overview.wav"
      onPlay={e=>sync(chapterStart.current+e.currentTarget.currentTime,true)}
      onTimeUpdate={e=>{if(!e.currentTarget.paused)sync(chapterStart.current+e.currentTarget.currentTime)}}
      onSeeked={e=>sync(chapterStart.current+e.currentTarget.currentTime,true)} onPause={cancel} onEnded={cancel}/>
    <button type="button" className="demo-chapter" onClick={()=>openChapter(!chapter)}>{chapter?'Вернуться к обзору':'Глава «График»'}</button><strong>{label}</strong><a href="./terminal-guide.txt">Текст озвучки</a>
    {rect&&<div className="demo-highlight" aria-hidden style={{left:rect.left,top:rect.top,width:rect.width,height:rect.height}}/>}
    <div className={`demo-cursor${indicator?.pressed?' is-pressed':''}`} aria-hidden
      style={{left:cursorX,top:cursorY,opacity:indicator?1:0}}><span/><i/></div>
  </div>
}
