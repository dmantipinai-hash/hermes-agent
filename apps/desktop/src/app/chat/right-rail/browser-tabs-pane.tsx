/**
 * BrowserTabsPane (редизайн 28.11, прототип plans/2026-11-28-browser-tabs-prototype.html):
 * единая браузерная панель с вкладками КАК В ОБЫЧНОМ БРАУЗЕРЕ — таб-бар над
 * адресной строкой, страница активной вкладки всегда ПОЛНОЙ ширины.
 *
 * До редизайна каждая url-вкладка была отдельной плитой-сплитом зоны: вторая
 * вкладка делила экран пополам, третья — натрое (находка Димы, прогон 6).
 * Теперь панель 'url:browser' одна; внутри — стопка PreviewPane, по одной на
 * вкладку: активная с полным хромом, фоновые — guestOnly (только webview) и
 * скрыты с СОХРАНЕНИЕМ геометрии (visibility, не display:none — гость,
 * регистрация в main, рефы и руль per-вкладки живут; агент действует в
 * фоне, панель человека не дёргается).
 *
 * Таб-бар — общий для человека и агента: клик переключает, × закрывает
 * (последнюю не даём — панель не должна пустеть), «+» открывает новую;
 * счётчик N/7 напоминает о пределе (процессы Chromium, Mac mini).
 */

import { useStore } from '@nanostores/react'

import { PanelEmpty } from '@/app/overlays/panel'
import { useI18n } from '@/i18n'
import {
  $browserActiveTabId,
  $browserTabs,
  closeBrowserTab,
  MAX_BROWSER_TABS,
  openBrowserTab,
  selectBrowserTab,
  type BrowserPaneTab
} from '@/store/preview'

import { PreviewPane } from './preview-pane'

interface BrowserTabsPaneProps {
  embedded?: boolean
  onRestartServer?: (url: string, context?: string) => Promise<string>
  reloadRequest?: number
}

/** Стабильный цвет-«фавикон» вкладки — по хосту, чтобы вкладки одного сайта
 *  были одного цвета (как в прототипе). */
function tabHue(url: string): number {
  let hash = 0

  for (let i = 0; i < url.length; i++) {
    hash = (hash * 31 + url.charCodeAt(i)) | 0
  }

  return Math.abs(hash) % 360
}

function tabLabel(tab: BrowserPaneTab): string {
  if (tab.target.label && tab.target.label !== tab.target.url) {
    return tab.target.label
  }

  try {
    return new URL(tab.target.url).hostname.replace(/^www\./, '') || tab.target.url
  } catch {
    return tab.target.url || 'about:blank'
  }
}

function BrowserTabStrip({ tabs, activeId }: { activeId: string | null; tabs: BrowserPaneTab[] }) {
  const { t } = useI18n()

  return (
    <div className="flex items-stretch gap-1 border-b border-border/60 bg-background/70 px-1.5 pt-1.5" data-browser-tabs>
      {tabs.map(tab => {
        const active = tab.id === activeId

        return (
          <button
            key={tab.id}
            className={`group flex min-w-0 max-w-56 flex-1 items-center gap-2 rounded-t-md border border-b-0 px-2.5 py-1.5 text-left text-xs transition-colors ${
              active
                ? 'border-border bg-background text-foreground'
                : 'border-transparent text-muted-foreground hover:bg-background/50 hover:text-foreground'
            }`}
            data-browser-tab={tab.id}
            onClick={() => selectBrowserTab(tab.id)}
            title={tab.target.url}
            type="button"
          >
            <span
              className="size-2.5 shrink-0 rounded-[4px]"
              style={{ backgroundColor: `hsl(${tabHue(tab.target.url)} 55% 55%)` }}
            />
            <span className="min-w-0 truncate">{tabLabel(tab)}</span>
            {tabs.length > 1 && (
              <span
                className="ml-auto shrink-0 rounded px-1 text-muted-foreground/70 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground"
                data-browser-tab-close={tab.id}
                onClick={event => {
                  event.stopPropagation()
                  closeBrowserTab(tab.id)
                }}
                role="button"
                tabIndex={-1}
                title={t.preview.web.browserCloseTab}
              >
                ×
              </span>
            )}
          </button>
        )
      })}
      <button
        className="shrink-0 self-center rounded-md px-2 py-1 text-sm text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
        data-browser-tab-new=""
        disabled={tabs.length >= MAX_BROWSER_TABS}
        onClick={() =>
          openBrowserTab({ kind: 'url', label: '', source: 'about:blank', url: 'about:blank' })
        }
        title={tabs.length >= MAX_BROWSER_TABS ? t.preview.web.browserTabLimit : t.preview.web.browserNewTab}
        type="button"
      >
        +
      </button>
      <span className="ml-auto shrink-0 self-center pr-2 text-[10.5px] tabular-nums text-muted-foreground/60" data-browser-tab-count>
        {tabs.length} / {MAX_BROWSER_TABS}
      </span>
    </div>
  )
}

export function BrowserTabsPane({ embedded = false, onRestartServer, reloadRequest = 0 }: BrowserTabsPaneProps) {
  const { t } = useI18n()
  const tabs = useStore($browserTabs)
  const activeId = useStore($browserActiveTabId) ?? tabs[0]?.id ?? null

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <BrowserTabStrip activeId={activeId} tabs={tabs} />
      <div className="relative min-h-0 flex-1">
        {tabs.map(tab => {
          const active = tab.id === activeId

          return (
          <div
            className="absolute inset-0"
            key={tab.id}
            style={
              active
                ? { zIndex: 1 }
                : // ЗОНД гейта (28.11): visibility:hidden гасил рендер webview —
                  // CDP-скриншот фоновой вкладки возвращался пустым. Скрываем
                  // прозрачностью: поверхность композитится (скриншоты и AX
                  // живы), клики не проходят, активная вкладка непрозрачна
                  // поверх. Геометрия та же — координаты CDP-ввода валидны.
                  { opacity: 0, pointerEvents: 'none', zIndex: 0 }
            }
          >
            <PreviewPane
              embedded={embedded}
              guestOnly={!active}
              onRestartServer={onRestartServer}
              reloadRequest={reloadRequest}
              tabId={tab.id}
              target={tab.target}
            />
          </div>
          )
        })}
        {tabs.length === 0 && (
          <div className="absolute inset-0 grid bg-background">
            <PanelEmpty description={t.preview.web.blankPageBody} icon="globe" />
          </div>
        )}
      </div>
    </div>
  )
}
