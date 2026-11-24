/**
 * Browser guard mode (фаза 4.0) — UI-состояние кнопки 🛡/⚡ в адресной строке.
 *
 * Источник истины — main (taskMode вкладки + карта сайтов): агент может
 * исполнять уровень 1 или спрашивать, но переключает режим только человек.
 * Здесь — только зеркало для рендера: атом + два действия (переключить /
 * перечитать). Перечитываем на маунте панели и на смене URL — режим сайта
 * привязан к хосту.
 */

import { atom } from 'nanostores'

export interface BrowserGuardMode {
  mode: 'auto' | 'confirm'
  /** Откуда режим: явный «на задачу», запись «всегда для сайта» или дефолт. */
  scope: 'default' | 'site' | 'task'
}

/** Зеркало эффективного режима вкладки браузера (url:browser); null —
 *  вкладки ещё нет в main (панель не регистрировалась). */
export const $browserGuardMode = atom<BrowserGuardMode | null>(null)

/** Браузерный синглтон-таб (store/preview.ts): режим — свойство его вкладки. */
const BROWSER_TAB = 'url:browser'

export async function refreshBrowserGuardMode(): Promise<void> {
  const mode = await window.hermesDesktop?.browserHost?.getMode(BROWSER_TAB)

  $browserGuardMode.set(mode ?? null)
}

/** Клик человека в меню кнопки. Ошибка IPC не молчит: состояние остаётся
 *  прежним, панель перечитает его при следующем url-эффекте. */
export async function setBrowserGuardMode(mode: 'auto' | 'confirm', scope: 'site' | 'task'): Promise<void> {
  await window.hermesDesktop?.browserHost?.setMode({ mode, scope, tabId: BROWSER_TAB })
  await refreshBrowserGuardMode()
}

/** Фаза 4.1-G: владелец руля вкладки браузера. 'agent' — норма (null =
 *  вкладки нет); 'user' — человек за рулём (takeover): адресная строка
 *  показывает кнопку возврата. */
export const $browserWheelOwner = atom<'agent' | 'paused' | 'user' | null>(null)

export async function refreshBrowserWheelOwner(): Promise<void> {
  const owner = await window.hermesDesktop?.browserHost?.getOwner(BROWSER_TAB)

  $browserWheelOwner.set(owner ?? null)
}

/** Фаза 4.2 (руль-UX): push из main о смене владельца — takeover, ручной
 *  возврат и автовозврат по бездействию приходят в атом мгновенно. Плашка в
 *  чате и кнопка ↩ в баре не ждут поллинга; сам поллинг (2 c, preview-pane)
 *  остаётся страховкой на случай потерянного push. Идемпотентен. */
export function subscribeBrowserWheelOwner(): () => void {
  const off = window.hermesDesktop?.browserHost?.onOwnerChanged?.(payload => {
    if (payload && typeof payload.owner === 'string' && payload.tabId === BROWSER_TAB) {
      $browserWheelOwner.set(payload.owner)
    }
  })

  return off ?? (() => {})
}

/** Кнопка «Вернуть руль» — рука человека (тот же IPC, что e2e-хук handBack).
 *  Живой setOwner в main сам пришлёт owner-changed — атом обновится push'ом. */
export async function handBrowserWheelBack(): Promise<void> {
  await window.hermesDesktop?.browserHost?.setOwner({ owner: 'agent', tabId: BROWSER_TAB })
  await refreshBrowserWheelOwner()
}
