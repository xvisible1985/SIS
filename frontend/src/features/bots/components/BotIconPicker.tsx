import { useState } from 'react'
import { useAuth } from '../../../hooks/useAuth'

// ── Preset bot icons ──────────────────────────────────────────────────────────

export const BOT_ICONS: { id: string; label: string; url: string }[] = [{"id":"nova-0","label":"Смайл","url":"/bot-icons/nova-0.png"},
  {"id":"nova-1","label":"Кот","url":"/bot-icons/nova-1.png"},
  {"id":"nova-2","label":"Импульс","url":"/bot-icons/nova-2.png"},
  {"id":"nova-3","label":"Росток","url":"/bot-icons/nova-3.png"},
  {"id":"nova-4","label":"Пиксель","url":"/bot-icons/nova-4.png"},
  {"id":"nova-5","label":"Заяц","url":"/bot-icons/nova-5.png"},
  {"id":"nova-6","label":"Корона","url":"/bot-icons/nova-6.png"},
  {"id":"nova-7","label":"Амур","url":"/bot-icons/nova-7.png"},
  {"id":"nova-8","label":"Страж","url":"/bot-icons/nova-8.png"},
  {"id":"nova-9","label":"Тень","url":"/bot-icons/nova-9.png"},
  {"id":"nova-10","label":"Пилот","url":"/bot-icons/nova-10.png"},
  {"id":"nova-11","label":"Титан","url":"/bot-icons/nova-11.png"},
  {"id":"nova-12","label":"Самурай","url":"/bot-icons/nova-12.png"},
  {"id":"nova-13","label":"Вектор","url":"/bot-icons/nova-13.png"},
  {"id":"nova-14","label":"Монарх","url":"/bot-icons/nova-14.png"},
  {"id":"nova-15","label":"Валькирия","url":"/bot-icons/nova-15.png"},
  {"id":"nova-16","label":"Бык","url":"/bot-icons/nova-16.png"},
  {"id":"nova-17","label":"Медведь","url":"/bot-icons/nova-17.png"},
  {"id":"nova-18","label":"Лис","url":"/bot-icons/nova-18.png"},
  {"id":"nova-19","label":"Волк","url":"/bot-icons/nova-19.png"},
  {"id":"nova-20","label":"Сова","url":"/bot-icons/nova-20.png"},
  {"id":"nova-21","label":"Орёл","url":"/bot-icons/nova-21.png"},
  {"id":"nova-22","label":"Тигр","url":"/bot-icons/nova-22.png"},
  {"id":"nova-23","label":"Дракон","url":"/bot-icons/nova-23.png"},
  {"id":"nova-24","label":"Биткоин","url":"/bot-icons/nova-24.png"},
  {"id":"nova-25","label":"Эфир","url":"/bot-icons/nova-25.png"},
  {"id":"nova-26","label":"Лонг","url":"/bot-icons/nova-26.png"},
  {"id":"nova-27","label":"Шорт","url":"/bot-icons/nova-27.png"},
  {"id":"nova-28","label":"Кошелёк","url":"/bot-icons/nova-28.png"},
  {"id":"nova-29","label":"Капитал","url":"/bot-icons/nova-29.png"},
  {"id":"nova-30","label":"Ракета","url":"/bot-icons/nova-30.png"},
  {"id":"nova-31","label":"Защита","url":"/bot-icons/nova-31.png"},
  {"id":"nova-32","label":"Нейрочип","url":"/bot-icons/nova-32.png"},
  {"id":"nova-33","label":"Блокчейн","url":"/bot-icons/nova-33.png"},
  {"id":"nova-34","label":"Орбита","url":"/bot-icons/nova-34.png"},
  {"id":"nova-35","label":"Молния","url":"/bot-icons/nova-35.png"},
  {"id":"nova-36","label":"Радар","url":"/bot-icons/nova-36.png"},
  {"id":"nova-37","label":"Обмен","url":"/bot-icons/nova-37.png"},
  {"id":"nova-38","label":"Пламя","url":"/bot-icons/nova-38.png"},
  {"id":"nova-39","label":"Чемпион","url":"/bot-icons/nova-39.png"},{"label":"Эхо","id":"nova-40","url":"/bot-icons/nova-40.webp"},{"label":"Мур","id":"nova-41","url":"/bot-icons/nova-41.webp"},{"label":"Искра","id":"nova-42","url":"/bot-icons/nova-42.webp"},{"label":"Монарх‑X","id":"nova-43","url":"/bot-icons/nova-43.webp"},{"label":"Винт","id":"nova-44","url":"/bot-icons/nova-44.webp"},{"label":"Мята","id":"nova-45","url":"/bot-icons/nova-45.webp"},{"label":"Авиатор","id":"nova-46","url":"/bot-icons/nova-46.webp"},{"label":"Симпатия","id":"nova-47","url":"/bot-icons/nova-47.webp"},{"label":"Визор","id":"nova-48","url":"/bot-icons/nova-48.webp"},{"label":"Гермес","id":"nova-49","url":"/bot-icons/nova-49.webp"},{"label":"Лев","id":"nova-50","url":"/bot-icons/nova-50.webp"},{"label":"Панда","id":"nova-51","url":"/bot-icons/nova-51.webp"},{"label":"Кролик","id":"nova-52","url":"/bot-icons/nova-52.webp"},{"label":"Сиба","id":"nova-53","url":"/bot-icons/nova-53.webp"},{"label":"Енот","id":"nova-54","url":"/bot-icons/nova-54.webp"},{"label":"Горилла","id":"nova-55","url":"/bot-icons/nova-55.webp"},{"label":"Рысь","id":"nova-56","url":"/bot-icons/nova-56.webp"},{"label":"Акула","id":"nova-57","url":"/bot-icons/nova-57.webp"},{"label":"Крокодил","id":"nova-58","url":"/bot-icons/nova-58.webp"},{"label":"Сокол","id":"nova-59","url":"/bot-icons/nova-59.webp"},{"label":"Космонавт","id":"nova-60","url":"/bot-icons/nova-60.webp"},{"label":"Самурай","id":"nova-61","url":"/bot-icons/nova-61.webp"},{"label":"Меха","id":"nova-62","url":"/bot-icons/nova-62.webp"},{"label":"Аврора","id":"nova-63","url":"/bot-icons/nova-63.webp"},{"label":"Череп","id":"nova-64","url":"/bot-icons/nova-64.webp"},{"label":"Ниндзя","id":"nova-65","url":"/bot-icons/nova-65.webp"},{"label":"Штурман","id":"nova-66","url":"/bot-icons/nova-66.webp"},{"label":"Неон","id":"nova-67","url":"/bot-icons/nova-67.webp"},{"label":"Кобальт","id":"nova-68","url":"/bot-icons/nova-68.webp"},{"label":"Гелиос","id":"nova-69","url":"/bot-icons/nova-69.webp"},{"label":"BTC","id":"nova-70","url":"/bot-icons/nova-70.webp"},{"label":"ETH","id":"nova-71","url":"/bot-icons/nova-71.webp"},{"label":"SOL","id":"nova-72","url":"/bot-icons/nova-72.webp"},{"label":"BNB","id":"nova-73","url":"/bot-icons/nova-73.webp"},{"label":"XRP","id":"nova-74","url":"/bot-icons/nova-74.webp"},{"label":"DOGE","id":"nova-75","url":"/bot-icons/nova-75.webp"},{"label":"LTC","id":"nova-76","url":"/bot-icons/nova-76.webp"},{"label":"ADA","id":"nova-77","url":"/bot-icons/nova-77.webp"},{"label":"USDT","id":"nova-78","url":"/bot-icons/nova-78.webp"},{"label":"TRX","id":"nova-79","url":"/bot-icons/nova-79.webp"},{"label":"Свечи","id":"nova-80","url":"/bot-icons/nova-80.webp"},{"label":"Пробой","id":"nova-81","url":"/bot-icons/nova-81.webp"},{"label":"Золото","id":"nova-82","url":"/bot-icons/nova-82.webp"},{"label":"Капитал‑Х","id":"nova-83","url":"/bot-icons/nova-83.webp"},{"label":"Магнит","id":"nova-84","url":"/bot-icons/nova-84.webp"},{"label":"Сейф","id":"nova-85","url":"/bot-icons/nova-85.webp"},{"label":"Время","id":"nova-86","url":"/bot-icons/nova-86.webp"},{"label":"Баланс","id":"nova-87","url":"/bot-icons/nova-87.webp"},{"label":"Таурус","id":"nova-88","url":"/bot-icons/nova-88.webp"},{"label":"Лапа","id":"nova-89","url":"/bot-icons/nova-89.webp"},{"label":"НЛО","id":"nova-90","url":"/bot-icons/nova-90.webp"},{"label":"Спутник","id":"nova-91","url":"/bot-icons/nova-91.webp"},{"label":"Шаттл","id":"nova-92","url":"/bot-icons/nova-92.webp"},{"label":"Комета","id":"nova-93","url":"/bot-icons/nova-93.webp"},{"label":"Галактика","id":"nova-94","url":"/bot-icons/nova-94.webp"},{"label":"Атом","id":"nova-95","url":"/bot-icons/nova-95.webp"},{"label":"Кристаллы","id":"nova-96","url":"/bot-icons/nova-96.webp"},{"label":"Вихрь","id":"nova-97","url":"/bot-icons/nova-97.webp"},{"label":"Энергия","id":"nova-98","url":"/bot-icons/nova-98.webp"},{"label":"Звезда","id":"nova-99","url":"/bot-icons/nova-99.webp"},
  {"id":"admin-n2-01","label":"N2 Неон","url":"/bot-icons/admin-n2-01.svg"},
  {"id":"admin-n2-02","label":"N2 Щит","url":"/bot-icons/admin-n2-02.svg"},
  {"id":"admin-n2-03","label":"Матрица","url":"/bot-icons/admin-n2-03.svg"},
  {"id":"admin-n2-04","label":"Хедж","url":"/bot-icons/admin-n2-04.svg"},
  {"id":"admin-n2-05","label":"Лонг / шорт","url":"/bot-icons/admin-n2-05.svg"},
  {"id":"admin-n2-06","label":"Сетка ордеров","url":"/bot-icons/admin-n2-06.svg"},
  {"id":"admin-n2-07","label":"Терминал N2","url":"/bot-icons/admin-n2-07.svg"},
  {"id":"admin-n2-08","label":"Защитный хедж","url":"/bot-icons/admin-n2-08.svg"},
  {"id":"admin-n2-09","label":"Сигнал N2","url":"/bot-icons/admin-n2-09.svg"},
  {"id":"admin-n2-10","label":"Арбитраж","url":"/bot-icons/admin-n2-10.svg"}]

// ── Component ─────────────────────────────────────────────────────────────────

interface Props {
  value: string    // current avatarUrl
  onChange: (url: string) => void
  onClose: () => void
}

export function BotIconPicker({ value, onChange, onClose }: Props) {
  const [hovered, setHovered] = useState<string | null>(null)
  const { isAdmin } = useAuth()
  const visibleIcons = isAdmin ? BOT_ICONS : BOT_ICONS.filter(icon => !icon.id.startsWith('admin-n2-'))

  function handleSelect(url: string) {
    onChange(url)
    onClose()
  }

  return (
    <div className="absolute top-full left-0 z-50 mt-2 w-[280px] rounded-[14px] border border-white/[.08] bg-[#101828] shadow-2xl p-3">
      {/* header */}
      <div className="flex items-center justify-between mb-3">
        <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Выберите иконку</span>
        <button
          type="button"
          onClick={onClose}
          className="text-slate-500 hover:text-slate-300 text-lg leading-none"
        >×</button>
      </div>

      {/* grid */}
      <div className="grid grid-cols-6 gap-1.5" style={{maxHeight:"min(44vh,270px)",overflowY:"auto",padding:3}}>
        {visibleIcons.map((icon,idx) => {
          const isActive = value === icon.url
          return (
            <button
              key={icon.id}
              type="button"
              title={icon.label}
              onClick={() => handleSelect(icon.url)}
              onMouseEnter={() => setHovered(icon.id)}
              onMouseLeave={() => setHovered(null)}
              className={`
                relative aspect-square w-full rounded-[8px] overflow-hidden border transition-all
                ${isActive
                  ? 'border-[#5b8cff] ring-1 ring-[#5b8cff]/50 scale-105'
                  : 'border-white/[.06] hover:border-white/25 hover:scale-105'
                }
              `}
            >
              {icon.id.startsWith('admin-n2-') ? <img src={icon.url} alt="" className="block h-full w-full object-cover" /> : <span role="img" aria-label={icon.label} style={{backgroundImage:"url(/bot-icons/picker100.webp)",backgroundSize:"1000% 1000%",backgroundPosition:(idx%10*100/9)+"% "+(Math.floor(idx/10)*100/9)+"%",display:"block",width:"100%",aspectRatio:"1"}} />}
              {/* tooltip on hover */}
              {hovered === icon.id && (
                <div className="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-gray-900 px-2 py-0.5 text-[10px] text-slate-200 border border-white/[.08]">
                  {icon.label}
                </div>
              )}
            </button>
          )
        })}
      </div>

      {/* clear button */}
      {value && value.startsWith('/bot-icons/') && (
        <button
          type="button"
          onClick={() => { onChange(''); onClose() }}
          className="mt-3 w-full text-center text-[11px] text-rose-400 hover:text-rose-300"
        >
          Убрать иконку
        </button>
      )}
    </div>
  )
}
