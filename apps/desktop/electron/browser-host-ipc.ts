/**
 * IPC wiring for BrowserHost (фаза 1b): builds the core with real Electron
 * dependencies and exposes it on the app's channel conventions. Handler
 * registration is import-side-effect-free — main.ts calls this once.
 */

import { randomUUID } from 'node:crypto'

import { ipcMain, session, webContents } from 'electron'

import { BrowserHostCore, type BrowserHostGuestWebContents } from './browser-host'
import { appendBrowserActionEntry } from './browser-host-journal'
import { BROWSER_GUEST_PARTITION } from './browser-host-policy'
import { loadSiteModes, saveSiteModes } from './browser-host-site-modes'

interface RegisterPayload {
  tabId?: unknown
  webContentsId?: unknown
  sessionId?: unknown
}

interface ActPayload {
  actionId?: unknown
  payload?: unknown
  tabId?: unknown
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function registerBrowserHostIpc(): BrowserHostCore {
  const core = new BrowserHostCore({
    // webContents.fromId returns the typed WebContents; the core's narrower
    // structural interface keeps it unit-testable.
    webContentsFromId: id =>
      webContents.fromId(id) as unknown as BrowserHostGuestWebContents | undefined,
    // Лениво: session.fromPartition до app 'ready' бросает; регистрация гостя
    // происходит много позже. Идентичность стабильна — Electron кэширует.
    partitionSession: () => session.fromPartition(BROWSER_GUEST_PARTITION),
    deliverExecute: (hostWebContentsId, request) => {
      const host = webContents.fromId(hostWebContentsId)

      // A dead host window leaves the action to its 20 s budget — the honest
      // «uncertain», not a silent loss.
      if (host && !host.isDestroyed()) {
        host.send('hermes:browser-host:execute', request)
      }
    },
    newActionId: () => 'a_' + randomUUID().replace(/-/g, '').slice(0, 10),
    now: () => Date.now(),
    // Журнал действий (фаза 4.0): сбои записи не ломают действия — глотаем
    // здесь, чтобы ядро осталось чистым.
    appendJournal: entry => {
      try {
        appendBrowserActionEntry(entry)
      } catch {
        /* диск/права — действие важнее журнала */
      }
    },
    loadSiteModes: () => loadSiteModes(),
    saveSiteMode: (host, mode) => {
      const modes = loadSiteModes()

      if (mode === 'confirm') {
        delete modes[host]
      } else {
        modes[host] = mode
      }

      saveSiteModes(modes)
    },
    // Фаза 4.2: push смены владельца в окно-хост — плашка «Вернуть руль» в
    // чате и кнопка ↩ в баре обновляются мгновенно, без 2с-поллинга.
    notifyOwnerChange: (hostWebContentsId, payload) => {
      const host = webContents.fromId(hostWebContentsId)

      if (host && !host.isDestroyed()) {
        host.send('hermes:browser-host:owner-changed', payload)
      }
    },
    // Фаза 5.2-3 (вкладки): панельные просьбы main — показать вкладку
    // человеку (focus) или закрыть (close). Окно резолвит id по $previewTabs.
    notifyTabEvent: (hostWebContentsId, payload) => {
      const host = webContents.fromId(hostWebContentsId)

      if (host && !host.isDestroyed()) {
        host.send('hermes:browser-host:tab-event', payload)
      }
    },
    // Фаза 4.2: e2e-гейт не ждёт 45 с — окно автовозврата в гейте сужено
    // (2 с: шаг «продление вводом» должен успеть между двумя кликами).
    // Фаза 5.2: окно тишины в гейте — 1.2 с (короче окна автовозврата: шаг
    // «под активной рукой агент ждёт» должен успеть до idle-возврата).
    ...(process.env.HERMES_DESKTOP_E2E === '1' ? { wheelIdleReturnMs: 2000, wheelQuietMs: 1200 } : {}),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: handle => clearTimeout(handle as Parameters<typeof clearTimeout>[0])
  })

  ipcMain.handle('hermes:browser-host:register', (event, raw: RegisterPayload) => {
    const tabId = typeof raw?.tabId === 'string' ? raw.tabId : ''
    const webContentsId = typeof raw?.webContentsId === 'number' ? raw.webContentsId : NaN

    if (!tabId || !Number.isFinite(webContentsId)) {
      return { ok: false, error: 'register needs { tabId: string, webContentsId: number }' }
    }

    return core.register(
      {
        tabId,
        webContentsId,
        sessionId: typeof raw?.sessionId === 'string' ? raw.sessionId : undefined
      },
      event.sender.id
    )
  })

  ipcMain.handle('hermes:browser-host:unregister', (_event, raw: unknown) => {
    // Прогон 3 Локи (П1): причина смерти вкладки едет с вызовом — крестик
    // человека отличим от browser_tab_close агента в «is gone»-ошибке.
    // Back-compat: строка tabId без причины.
    if (typeof raw === 'string') {
      core.unregister(raw)
    } else if (raw && typeof raw === 'object') {
      const { reason, tabId } = raw as { reason?: unknown; tabId?: unknown }

      if (typeof tabId === 'string') {
        core.unregister(tabId, typeof reason === 'string' && reason ? reason : undefined)
      }
    }

    return { ok: true }
  })

  // Прогон 3 Локи (П1): вкладка открывается — гость ещё монтируется.
  ipcMain.handle('hermes:browser-host:opening', (_event, tabId: unknown) => {
    if (typeof tabId === 'string') {
      core.noteOpening(tabId)
    }

    return { ok: true }
  })

  ipcMain.handle('hermes:browser-host:act', (event, raw: ActPayload) => {
    const actionId = typeof raw?.actionId === 'string' ? raw.actionId : undefined
    const tabId = typeof raw?.tabId === 'string' ? raw.tabId : undefined

    if (!raw?.payload || typeof raw.payload !== 'object') {
      return Promise.resolve({
        v: 2,
        actionId: actionId ?? 'invalid',
        verdict: 'failed',
        path: 'legacy-engine',
        success: false,
        error: 'act needs { payload: object }',
        events_since_last: []
      })
    }

    return core.act({ actionId, tabId, payload: asRecord(raw.payload), senderWebContentsId: event.sender.id })
  })

  ipcMain.handle('hermes:browser-host:act-result', (_event, raw: { actionId?: unknown; error?: unknown; result?: unknown }) => {
    const actionId = typeof raw?.actionId === 'string' ? raw.actionId : ''

    if (!actionId) {
      return { ok: false }
    }

    return {
      ok: core.actResult(
        actionId,
        raw?.result && typeof raw.result === 'object' ? asRecord(raw.result) : null,
        typeof raw?.error === 'string' ? raw.error : undefined
      )
    }
  })

  ipcMain.handle('hermes:browser-host:set-owner', (_event, raw: { owner?: unknown; tabId?: unknown }) => {
    if (typeof raw?.tabId === 'string' && (raw?.owner === 'agent' || raw?.owner === 'paused' || raw?.owner === 'user')) {
      core.setOwner(raw.tabId, raw.owner)
    }

    return { ok: true }
  })

  // Фаза 4.0: режим 🛡/⚡. Вызывается UI-кнопкой (клик человека) или e2e;
  // агентским глаголам метод недоступен. scope 'site' пишет карту сайтов —
  // только отсюда, «всегда для сайта» доступно лишь за компьютером (ТЗ §7).
  ipcMain.handle(
    'hermes:browser-host:set-mode',
    (_event, raw: { mode?: unknown; scope?: unknown; tabId?: unknown }) => {
      const tabId = typeof raw?.tabId === 'string' ? raw.tabId : ''
      const mode = raw?.mode === 'auto' || raw?.mode === 'confirm' ? raw.mode : null
      const scope = raw?.scope === 'site' ? 'site' : 'task'

      if (!tabId || !mode) {
        return { ok: false, error: 'set-mode needs { tabId: string, mode: "auto"|"confirm", scope?: "task"|"site" }' }
      }

      return core.setMode(tabId, mode, scope)
    }
  )

  // Фаза 4.0: чтение эффективного режима для кнопки 🛡/⚡ (галочка меню).
  ipcMain.handle('hermes:browser-host:get-mode', (_event, tabId: unknown) => {
    if (typeof tabId !== 'string') {
      return undefined
    }

    return core.getMode(tabId)
  })

  // Фаза 4.1-G: владелец вкладки — индикатор/кнопка «Вернуть руль».
  ipcMain.handle('hermes:browser-host:get-owner', (_event, tabId: unknown) => {
    if (typeof tabId !== 'string') {
      return undefined
    }

    return core.getOwner(tabId)
  })

  return core
}
