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
