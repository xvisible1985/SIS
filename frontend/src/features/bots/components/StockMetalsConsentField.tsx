import { useState } from 'react';
import { createPortal } from 'react-dom';
import { ShieldCheck } from 'lucide-react';
import type { StrategyConfig } from '../types';
import { SettingsSyncConfirmModal } from './SettingsSyncConfirmModal';

const agreementUrl = 'https://www.bybit.com/en/legal/service-specific-terms/Derivative-Contract-Terms-TradFi-Perps';

export function stockMetalsConsentFields(config: StrategyConfig, accountId: string) {
  const enabled = config.auto_agree_bybit_stock_metals === true &&
    config.bybit_stock_metals_account_id === accountId;
  return {
    auto_agree_bybit_stock_metals: enabled,
    bybit_stock_metals_account_id: enabled ? accountId : undefined,
  };
}

type Props = {
  accountId: string;
  enabled: boolean;
  onChange: (enabled: boolean) => void;
};

export function StockMetalsConsentField({ accountId, enabled, onChange }: Props) {
  const [pendingAccount, setPendingAccount] = useState<string | null>(null);
  return (
    <>
      <label className="mt-3 flex items-start gap-2 rounded-lg border border-white/10 p-3 text-xs text-slate-200">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={enabled}
          onChange={e => {
            if (e.target.checked) setPendingAccount(accountId);
            else onChange(false);
          }}
        />
        <span>
          Автоматически принимать соглашение Bybit для акций и металлов
          <span className="mt-1 block text-slate-400">При выключении бот не отправляет новые заявки на вход и добор по этим контрактам. Защита открытых позиций продолжает работать.</span>
          <a className="mt-1 inline-block text-blue-300 underline" href={agreementUrl} target="_blank" rel="noreferrer">Условия Bybit</a>
        </span>
      </label>

      {pendingAccount === accountId && createPortal(
        <SettingsSyncConfirmModal
          title="Разрешить торговлю акциями и металлами?"
          icon={<ShieldCheck size={16} className="text-[#5b8cff]" aria-hidden="true" />}
          description={
            <>
              <p>Если Bybit потребует согласие для торговли этими контрактами, NovaBot сможет принять соглашение от вашего имени. Оно распространяется на основной аккаунт Bybit и все его субаккаунты.</p>
              <a className="mt-2 inline-block text-blue-300 underline" href={agreementUrl} target="_blank" rel="noreferrer">Прочитать соглашение Bybit</a>
            </>
          }
          cancelLabel="Отмена"
          confirmLabel="Разрешить"
          captureEscape
          onCancel={() => setPendingAccount(null)}
          onConfirm={() => {
            onChange(true);
            setPendingAccount(null);
          }}
        />,
        document.body
      )}
    </>
  );
}
