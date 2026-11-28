/**
 * BrowserHost tab events (фаза 5.2-3, вкладки): панельные просьбы main.
 *
 * Реестр main не владеет панелями окна, поэтому browser_tab_focus /
 * browser_tab_close приходят сюда событием: focus — показать вкладку
 * человеку (панель переезжает, руль вкладки не трогаем — это показ, не
 * ввод); close — закрыть панельную вкладку (гость в реестре main уже
 * вычищен самим глаголом; последующий detach webview дедуплицирован).
 *
 * Устанавливается один раз из main.tsx рядом с executor'ом; no-op без
 * моста (юнит-тесты, старый preload).
 */

import { selectRightRailTab, type RightRailTabId } from '@/store/layout'
import { closeBrowserTab, closeRightRailTab, selectBrowserTab } from '@/store/preview'

export function installBrowserTabEvents(): void {
  const bridge = window.hermesDesktop?.browserHost

  if (!bridge?.onTabEvent) {
    return
  }

  bridge.onTabEvent(payload => {
    const tabId = typeof payload?.tabId === 'string' ? payload.tabId : ''

    if (!tabId) {
      return
    }

    if (payload.type === 'focus') {
      // Реестровые id гостей совпадают с панельными RightRailTabId по
      // формату (`url:…`/`file:…`); скастовано после строковой проверки.
      // Редизайн 28.11: url-вкладка — это вкладка ТАБ-БАРА браузерной панели
      // (панель одна), файловая — по-прежнему панель зоны.
      if (tabId.startsWith('url:')) {
        selectBrowserTab(tabId as RightRailTabId)
      } else {
        selectRightRailTab(tabId.includes(':') ? (tabId as RightRailTabId) : null)
      }
    } else if (payload.type === 'close') {
      if (tabId.startsWith('url:')) {
        closeBrowserTab(tabId)
      } else {
        closeRightRailTab(tabId)
      }
    }
  })
}
