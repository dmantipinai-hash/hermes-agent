/**
 * E2E browser-act hook — the fast (no-LLM) level of the browser e2e gate.
 *
 * Installed ONLY when the app is launched with HERMES_DESKTOP_E2E=1 (the gate
 * lives in electron/preload.ts; see the plan «BrowserHost на CDP, фазы 1–2»
 * §6.1). Playwright drives the REAL preview-act engine through
 * `window.__hermesE2E.browserAct()` — the same code path the agent's
 * pane bridge (browser_* verbs) reaches, minus the gateway round-trip, which the mock-LLM
 * full-chain specs cover separately.
 *
 * The hook is deliberately thin: every verb forwards to the production module
 * it exercises. The ONE thing that must not share the engine's code path is
 * witness reads — `guestEval` calls the webview element's executeJavaScript
 * directly, independent of preview-act's runner registry, so a bug in the
 * engine cannot fabricate its own evidence.
 */

import { $rightRailActiveTabId } from '@/store/layout'
import { setPaneWidthOverride } from '@/store/panes'
import { $browserActiveTabId, openBrowserTab, openPreview } from '@/store/preview'

/** The browser preview tile's pane id in the layout tree: preview tiles are
 *  mirrored panes (`preview-tile:<tabId>`) and the browser tab is a singleton
 *  (`url:browser`, see store/preview.ts). */
const BROWSER_PANE_ID = 'preview-tile:url:browser'

/** Minimal shape of the <webview> element this hook touches. */
interface WebviewLike extends HTMLElement {
  executeJavaScript(code: string): Promise<unknown>
  /** Зонд 15.10 (ax-takeover-probe): sendInputEvent идёт тем же путём, что
   *  живой ввод человека, — main видит его в input-event, страница — как
   *  isTrusted-событие. В отличие от CDP-мыши агента (которая эхом тоже
   *  проходит в input-event) — это и есть канал «Дима взял руль». */
  sendInputEvent(event: Record<string, unknown>): boolean
}

/** The payload shape preview-act accepts (verb + target + modifiers). */
export type BrowserActPayload = Record<string, unknown> & { kind?: string }

export interface HermesE2EHook {
  /** Open (or re-front) the Browser preview tab at `url` — same store path a
   *  tool-driven preview open takes. Фаза 5.2-3: `opts.newTab` открывает
   *  ВТОРУЮ вкладку с явным id (как browser_navigate new_tab=true). */
  openUrl(url: string, opts?: { newTab?: boolean; tabId?: string }): void
  /** Run one preview-act verb against the active preview (or the tab named by
   *  `tabId`), exactly as the gateway event handler would. Resolves with the
   *  engine's verdict. */
  browserAct(action: BrowserActPayload, tabId?: string): Promise<Record<string, unknown>>
  /** Evaluate JS in the ACTIVE guest page (or the tab named by `tabId`) — the
   *  witness channel. Independent of preview-act by construction. Rejects
   *  when no live webview exists. */
  guestEval<T = unknown>(expr: string, tabId?: string): Promise<T>
  /** Wait until a guest page is live and reports its witness object. */
  guestReady(timeoutMs?: number): Promise<boolean>
  /** Resize the browser pane (the matrix's width axis). */
  setRailWidth(px: null | number): void
  /** Фаза 4.0: режим подтверждений вкладки браузера (тот же IPC, что UI). */
  setMode(mode: 'auto' | 'confirm', scope?: 'site' | 'task'): void
  /** Фаза 4.0 (D): доверенный ввод человека в гостя — клик/клавиша тем же
   *  путём, что живой ввод (не CDP агента). */
  humanInput(event: { keyCode?: string; type: string }): boolean
  /** Фаза 4.0 (D): вернуть руль агенту — тот же IPC, что кнопка «Вернуть». */
  handBack(): void
  /** Фаза 4.2: видна ли плашка «Ты за рулём» в чате (push owner-changed). */
  bannerVisible(): boolean
  /** The webview element's current rendered width, in host CSS px. */
  railWidth(): number
}

declare global {
  interface Window {
    __hermesE2E?: HermesE2EHook
  }
}

/** Фаза 5.2-3: webview КОНКРЕТНОЙ вкладки — по панельному атрибуту хоста
 *  (data-preview-browser="<tabId>"), независимому от реестров движка. */
function tabWebview(tabId: string): WebviewLike | null {
  return document.querySelector<WebviewLike>(`[data-preview-browser="${tabId}"] webview`)
}

function activeWebview(): WebviewLike | null {
  // Редизайн 28.11: панель браузера одна ('url:browser'); активная ВКЛАДКА
  // таб-бара живёт в $browserActiveTabId. Порядок DOM скрытых гостей
  // активность не отражает.
  if ($rightRailActiveTabId.get() === 'url:browser') {
    const browserActive = $browserActiveTabId.get()

    if (browserActive) {
      const byId = tabWebview(browserActive)

      if (byId) {
        return byId
      }
    }
  }

  const rail = $rightRailActiveTabId.get()

  if (rail && rail !== 'url:browser') {
    const byId = tabWebview(rail)

    if (byId) {
      return byId
    }
  }

  return document.querySelector<WebviewLike>('[data-preview-browser] webview') ?? document.querySelector<WebviewLike>('webview')
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export function installBrowserE2EHook(target: Window = window): void {
  if (target.__hermesE2E) {
    return
  }

  target.__hermesE2E = {
    openUrl(url, opts) {
      const target = { kind: 'url', label: 'E2E', source: url, url } as const

      if (opts?.newTab && opts.tabId) {
        openBrowserTab(target, { id: opts.tabId })

        return
      }

      openPreview(target)
    },

    async browserAct(action, tabId?: string) {
      // Фаза 1b: действие идёт через BrowserHost в main — тот же путь, что и
      // у шлюза (реестр + очередь + вердикт v2). Без моста (юнит-тесты) —
      // прямой вызов движка, чтобы хук остался работоспособным в jsdom.
      const relay = target.hermesDesktop?.browserHost?.act

      if (relay) {
        return (await relay({ payload: action as Record<string, unknown>, tabId })) as Record<string, unknown>
      }

      const mod = await import('@/app/chat/right-rail/preview-act')
      const verdict: unknown = await mod.actOnPreviewTab(
        tabId,
        action as Parameters<typeof mod.actOnPreviewTab>[1]
      )

      return verdict as Record<string, unknown>
    },

    async guestEval<T>(expr: string, tabId?: string) {
      const wv = (tabId ? tabWebview(tabId) : activeWebview()) ?? activeWebview()

      if (!wv) {
        throw new Error('no live webview')
      }

      return (await wv.executeJavaScript(expr)) as T
    },

    async guestReady(timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs

      while (Date.now() < deadline) {
        const wv = activeWebview()

        if (wv) {
          try {
            const ready = await wv.executeJavaScript(
              'document.readyState === "complete" && typeof window.__e2e !== "undefined"'
            )

            if (ready === true) {
              return true
            }
          } catch {
            // The guest is mid-navigation; keep polling until it settles.
          }
        }

        await sleep(120)
      }

      return false
    },

    setMode(mode, scope) {
      void target.hermesDesktop?.browserHost?.setMode({ mode, scope, tabId: 'url:browser' })
    },

    humanInput(event) {
      const wv = activeWebview()

      if (!wv) {
        return false
      }

      return wv.sendInputEvent(event)
    },

    handBack() {
      void target.hermesDesktop?.browserHost?.setOwner({ owner: 'agent', tabId: 'url:browser' })
    },

    bannerVisible() {
      return target.document.querySelector('[data-wheel-takeover-banner]') !== null
    },

    setRailWidth(px) {
      setPaneWidthOverride(BROWSER_PANE_ID, px ?? undefined)
    },

    railWidth() {
      return activeWebview()?.getBoundingClientRect().width ?? 0
    }
  }
}

// Self-install: the only production import site (src/main.tsx) already gates
// on HERMES_DESKTOP_E2E=1, so reaching this line means the gate was open.
installBrowserE2EHook()
