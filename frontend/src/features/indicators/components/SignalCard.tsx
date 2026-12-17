import { SignalCardFrame } from './SignalCardFrame';
import { useRef, useState } from 'react';
import { ChevronUp, Settings } from 'lucide-react';
import { TFS } from '../categories';
import type { SignalDef, Candle, SignalState } from '../types';
import { SignalPill } from './SignalPill';
import { ParamNumber, ParamSegmented, useParams } from './Params';

type Props<P extends Record<string, unknown>> = {
  signal: SignalDef<P>;
  candles?: Candle[];
  value?: P;
  onChange?: (next: P) => void;
  defaultExpanded?: boolean;
  onSettingsClick?: (rect: DOMRect) => void;
  hideBadge?: boolean;
  onChartClick?: () => void;
  /** Extra content rendered inside the card body, below the formula box — e.g. RSI Test's
   * manual override slider (AdminPage.tsx). Keeps signal-specific controls visually inside
   * the card's own border instead of floating as a separate block below it. */
  extra?: React.ReactNode;
};

export function SignalCard<P extends Record<string, unknown>>({ signal, candles, value, onChange, defaultExpanded, onSettingsClick, hideBadge, onChartClick, extra }: Props<P>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(defaultExpanded ?? false);
  const [innerParams, setInner] = useParams<P>(signal.defaults);
  const params = value ?? innerParams;
  const setParam = <K extends keyof P>(k: K, v: P[K]) => {
    if (onChange) onChange({ ...params, [k]: v });
    else setInner(k, v);
  };
  const liveState: SignalState | undefined = signal.compute
    ? signal.compute(params, candles ?? [])
    : signal.state;

  return (
    <SignalCardFrame rootRef={rootRef} title={signal.name} description={signal.desc}
      state={liveState} badge={!hideBadge && liveState && <SignalPill signal={{ state: liveState }} />}
      formula={signal.formula(params)} onChartClick={onChartClick}>

      {extra && <div className="px-3 pb-2.5">{extra}</div>}

      {expanded && (
        <div className="flex flex-col gap-2.5 border-t border-white/[.06] px-3 pt-2.5 pb-3">
          {signal.about && (
            <p className="text-[11px] leading-relaxed text-slate-400 border-b border-white/[.04] pb-2.5">{signal.about}</p>
          )}
          {signal.params.map(p => {
            const key = p.key as keyof P;
            if (p.kind === 'number') {
              return (
                <ParamNumber key={p.key} label={p.label} hint={p.hint}
                  value={params[key] as unknown as number}
                  step={p.step} min={p.min} max={p.max} suffix={p.suffix} decimals={p.decimals}
                  onChange={v => setParam(key, v as P[keyof P])} />
              );
            }
            return (
              <ParamSegmented key={p.key} label={p.label} hint={p.hint}
                value={params[key] as unknown as string}
                options={p.options}
                onChange={v => setParam(key, v as P[keyof P])} />
            );
          })}
          {'tf' in (params as object) && (
            <ParamSegmented label="Таймфрейм" value={(params as any).tf} options={TFS}
              onChange={v => setParam('tf' as keyof P, v as P[keyof P])} />
          )}
        </div>
      )}

      <button type="button" onClick={() => {
          if (onSettingsClick && rootRef.current) onSettingsClick(rootRef.current.getBoundingClientRect())
          else setExpanded(v => !v)
        }}
        className="mt-auto flex items-center gap-1.5 border-t border-white/[.06] px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400 hover:bg-white/[.02]">
        {expanded ? <><ChevronUp size={11} />Свернуть</> : <><Settings size={11} />Настроить</>}
        <span className="ml-auto font-mono text-[10px] text-slate-500">{signal.params.length} парам.</span>
      </button>
    </SignalCardFrame>
  );
}
