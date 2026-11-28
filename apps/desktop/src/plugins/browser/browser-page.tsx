/**
 * BROWSER PAGE — the full-screen face of the SAME preview tab list the chat's
 * zone tiles render (Jarvis plan Р12: the browser is dual-purpose — Dmitry's
 * web in one window, the agent's cheap web contour over DOM text instead of
 * screenshots).
 *
 * The page owns only chrome: a tab strip over `$previewTabs`, a new-tab
 * button, and an empty state. The body is the app's own `PreviewTilePane` —
 * webview + address bar + console/DevTools/annotate — so there is exactly one
 * implementation of the pane and the agent bridges (preview.read / preview.act
 * / tour) resolve the page this page is showing through the same per-tab
 * registries the rail tile registers. No second webview: while a full page is
 * showing, the workspace pane renders the page INSTEAD of the chat, so the
 * chat's zone tiles (and their webviews) are unmounted.
 */

import {
  $previewTabs,
  $rightRailActiveTabId,
  closeRightRailTab,
  cn,
  Codicon,
  EmptyState,
  forgetPreviewConsole,
  loadPreviewTilePane,
  openBrowserPane,
  type PreviewTab,
  selectRightRailTab,
  Tip,
  useValue
} from '@hermes/plugin-sdk'
import { lazy, Suspense } from 'react'

import { useBrowser } from './i18n'

// The pane body arrives lazily (see the SDK export's comment): a full page
// should not put the contrib/panes graph on the app's boot path, and tests
// keep a lean module graph. The stub matches PreviewTilePane's whole props
// surface — one tab id.
const PreviewTilePane = lazy(() => loadPreviewTilePane().then(component => ({ default: component })))

/** A short chip label: URLs name the site (hostname), files/artifacts the item. */
function chipLabel(tab: PreviewTab): string {
  const target = tab.target

  if (target.kind === 'url') {
    if (target.url === 'about:blank') {
      return target.label || 'Browser'
    }

    try {
      return new URL(target.url).hostname || target.label || target.url
    } catch {
      return target.label || target.url
    }
  }

  if (target.kind === 'artifact') {
    return target.label || 'Artifact'
  }

  const value = target.label || target.path || target.source || target.url

  return value.split(/[\\/]/).filter(Boolean).at(-1) || value
}

function ChipLead({ tab }: { tab: PreviewTab }) {
  const name = tab.target.kind === 'url' ? 'globe' : tab.target.kind === 'artifact' ? 'sparkle' : 'file'

  return <Codicon className="opacity-70" name={name} size="0.6875rem" />
}

export function BrowserPage() {
  const k = useBrowser()
  const tabs = useValue($previewTabs)
  const activeId = useValue($rightRailActiveTabId)
  // The store's selection is the source of truth; fall back to the first tab
  // so a page opened cold still shows something without stealing selection.
  const active = tabs.find(tab => tab.id === activeId) ?? tabs[0]

  // Same verbs the zone tile's strip uses: console state is per-tab, and the
  // store-level close re-points selection itself.
  const close = (tab: PreviewTab) => {
    forgetPreviewConsole(tab.id)
    closeRightRailTab(tab.id)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-border/60 px-2 py-1.5">
        {tabs.map(tab => {
          const isActive = active?.id === tab.id

          return (
            <Tip key={tab.id} label={tab.target.url}>
              <button
                aria-current={isActive || undefined}
                className={cn(
                  'inline-flex h-6 max-w-40 items-center gap-1.5 rounded-md px-2 text-xs transition-colors',
                  isActive
                    ? 'bg-(--chrome-action-hover) text-foreground'
                    : 'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground'
                )}
                onClick={() => selectRightRailTab(tab.id)}
                type="button"
              >
                <ChipLead tab={tab} />
                <span className="truncate">{chipLabel(tab)}</span>
                <span
                  aria-label={k.closeTab(chipLabel(tab))}
                  className="ml-0.5 rounded p-0.5 hover:bg-(--chrome-action-hover)"
                  onClick={event => {
                    event.stopPropagation()
                    close(tab)
                  }}
                  role="button"
                >
                  <Codicon name="close" size="0.625rem" />
                </span>
              </button>
            </Tip>
          )
        })}
        <Tip label={k.newTabTip}>
          <button
            aria-label={k.newTab}
            className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-(--ui-text-tertiary) transition-colors hover:bg-(--chrome-action-hover) hover:text-foreground"
            onClick={() => openBrowserPane()}
            type="button"
          >
            <Codicon name="add" size="0.75rem" />
          </button>
        </Tip>
      </div>
      <div className="min-h-0 flex-1">
        {active ? (
          <Suspense fallback={null}>
            <PreviewTilePane tabId={active.id} />
          </Suspense>
        ) : (
          <div className="grid h-full place-items-center">
            <div className="flex flex-col items-center gap-3">
              <EmptyState description={k.emptyBody} title={k.emptyTitle} />
              <button
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-3 text-xs transition-colors hover:bg-(--chrome-action-hover)"
                onClick={() => openBrowserPane()}
                type="button"
              >
                <Codicon name="add" size="0.75rem" />
                {k.emptyButton}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
