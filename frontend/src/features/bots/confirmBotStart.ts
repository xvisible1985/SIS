export function confirmBotStart(name: string, account: string, instruments: string) {
  return window.confirm(
    `Запустить бота «${name}»?\nАккаунт: ${account}\nИнструменты: ${instruments}\nПосле запуска бот может выставлять реальные ордера на бирже.`,
  )
}
