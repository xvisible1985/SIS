import { NavLink } from 'react-router-dom'

export function SignalsSectionTabs() {
  return <nav aria-label="Раздел сигналов" className="flex h-11 shrink-0 items-center gap-1 border-b border-white/[.06] bg-[#0c1018] px-4">
    <NavLink to="/signals" end className={({ isActive }) => `rounded-lg px-4 py-1.5 text-xs font-semibold ${isActive ? 'bg-[#3b6ef5] text-white' : 'text-slate-400 hover:bg-white/[.05] hover:text-slate-200'}`}>Сигналы</NavLink>
    <NavLink to="/webhooks" className={({ isActive }) => `rounded-lg px-4 py-1.5 text-xs font-semibold ${isActive ? 'bg-[#3b6ef5] text-white' : 'text-slate-400 hover:bg-white/[.05] hover:text-slate-200'}`}>Оповещения</NavLink>
  </nav>
}
