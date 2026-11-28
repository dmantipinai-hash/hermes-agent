import { atom, computed } from 'nanostores'

import { persistentAtom } from '@/lib/persisted'
import { normalize } from '@/lib/text'

import { $rightRailActiveTabId, type RightRailTabId, selectRightRailTab } from './layout'

/**
 * PREVIEW RAIL — one list of tabs, one way in.
 *
 * Everything the rail can show is a `PreviewTarget` in `$previewTabs`: a file
 * on disk, a live URL, or a generated artifact. There is no privileged "live
 * preview" slot alongside the tabs; `openPreview` is the only entry point, so
 * a tool result, a file-browser click, and an artifact card all travel the
 * same road and behave identically once open.
 *
 * Tabs are global and outlive the session that created them, like tabs
 * anywhere else — they close when you close them.
 */

export interface PreviewTarget {
  binary?: boolean
  byteSize?: number
  /** Inline image bytes (a `data:` URL) when the renderer already holds them —
   * e.g. a pasted/dropped screenshot whose only on-disk copy is a transient
   * path the preview can't reliably re-read. Rendered directly and NOT
   * persisted (it would bloat localStorage). */
  dataUrl?: string
  /** `artifact` targets have nothing behind them on disk or on the network —
   * `url` is an id into the artifact registry, which owns the content. They
   * are what lets the rail preview generated HTML the workspace never saw. */
  kind: 'artifact' | 'file' | 'url'
  label: string
  large?: boolean
  language?: string
  mimeType?: string
  path?: string
  previewKind?: 'binary' | 'html' | 'image' | 'pdf' | 'text'
  renderMode?: 'preview' | 'source'
  source: string
  /** Runtime-only target that cannot be restored from persisted state. */
  transient?: boolean
  url: string
}

export interface PreviewServerRestart {
  message?: string
  status: 'complete' | 'error' | 'running'
  taskId: string
  url: string
}

/** Where an open came from. Only affects how an HTML file is first rendered:
 *  browsing files is "peek at the source", a tool/link handing you something is
 *  "run it". Not a separate code path — just a property of the target. */
export type PreviewRecordSource = 'explicit-link' | 'file-browser' | 'manual' | 'tool-result'

export interface PreviewTab {
  id: RightRailTabId
  target: PreviewTarget
}

const TABS_STORAGE_KEY = 'hermes.desktop.previewTabs.v2'
/** Superseded by the tab list above; cleared so it can't leak forever. */
const LEGACY_SESSION_REGISTRY_KEY = 'hermes.desktop.sessionPreviews.v1'

function isPreviewTarget(value: unknown): value is PreviewTarget {
  if (!value || typeof value !== 'object') {
    return false
  }

  const r = value as Record<string, unknown>

  return (
    (r.kind === 'artifact' || r.kind === 'file' || r.kind === 'url') &&
    typeof r.label === 'string' &&
    typeof r.source === 'string' &&
    typeof r.url === 'string'
  )
}

// Artifact tabs are never written (their registry is memory-only), so a
// restored artifact row is stale storage — drop it rather than reviving a tab
// with nothing behind it.
function isPreviewTab(value: unknown): value is PreviewTab {
  if (!value || typeof value !== 'object') {
    return false
  }

  const r = value as Record<string, unknown>

  return typeof r.id === 'string' && (r.id.startsWith('file:') || r.id.startsWith('url:')) && isPreviewTarget(r.target)
}

function isPdfFileTarget(target: PreviewTarget): boolean {
  if (target.kind !== 'file') {
    return false
  }

  if (target.mimeType?.toLowerCase() === 'application/pdf') {
    return true
  }

  if ([target.path, target.source].some(value => (value ? /\.pdf$/i.test(value) : false))) {
    return true
  }

  try {
    return /\.pdf$/i.test(new URL(target.url).pathname)
  } catch {
    return false
  }
}

/** Upgrade tabs persisted by builds that classified PDFs as generic binary.
 * Without this restore-time migration, an already-open PDF keeps taking the
 * obsolete raw-binary path after Desktop itself has been upgraded. */
export function decodePreviewTabs(raw: string): PreviewTab[] {
  const parsed = JSON.parse(raw) as unknown

  const tabs = (Array.isArray(parsed) ? parsed.filter(isPreviewTab) : []).map(tab =>
    isPdfFileTarget(tab.target) && tab.target.previewKind === 'binary'
      ? { ...tab, target: { ...tab.target, previewKind: 'pdf' as const } }
      : tab
  )

  // One Browser: rekey restored URL tabs onto the singleton id (rows written
  // before the id existed carried one id per address) and keep only the
  // LAST — the most recently opened page is the one the browser shows.
  const lastUrl = tabs.findLast(tab => tab.target.kind === 'url')

  return tabs
    .filter(tab => tab.target.kind !== 'url' || tab === lastUrl)
    .map(tab => (tab.target.kind === 'url' ? { ...tab, id: previewTabId(tab.target) } : tab))
}

export const $previewTabs = persistentAtom<PreviewTab[]>(TABS_STORAGE_KEY, [], {
  decode: decodePreviewTabs,
  // Inline bytes are not restorable. Strip them from images, and skip remote
  // HTML and artifact tabs that cannot render without their in-memory payload.
  encode: tabs =>
    JSON.stringify(
      tabs.filter(
        tab =>
          tab.target.kind !== 'artifact' &&
          !tab.target.transient &&
          !(tab.target.previewKind === 'html' && tab.target.dataUrl)
      ),
      (key, value) => (key === 'dataUrl' ? undefined : value)
    )
})

if (typeof window !== 'undefined') {
  try {
    window.localStorage.removeItem(LEGACY_SESSION_REGISTRY_KEY)
  } catch {
    // Storage access can throw in locked-down contexts; nothing depends on it.
  }
}

/** The tab the rail actually shows. A stale or missing selection falls back to
 *  the first tab, so the strip, `⌘W`, and the pane never disagree about which
 *  tab is on screen. */
function resolveActiveTab(tabs: PreviewTab[], activeTabId: RightRailTabId | null): PreviewTab | null {
  return tabs.find(tab => tab.id === activeTabId) ?? tabs[0] ?? null
}

function activePreviewTab(): PreviewTab | null {
  return resolveActiveTab($previewTabs.get(), $rightRailActiveTabId.get())
}

// A restored active id whose tab didn't survive validation would leave the rail
// pointing at nothing.
selectRightRailTab(activePreviewTab()?.id ?? null)

/** The target the rail is currently showing, or null when it has no tabs. */
export const $previewTarget = computed(
  [$previewTabs, $rightRailActiveTabId],
  (tabs, activeTabId) => resolveActiveTab(tabs, activeTabId)?.target ?? null
)

/** Raw `source` strings of every open tab, for the composer rows that toggle a
 *  preview open and closed by the target they were handed. */
export const $previewTabSources = computed($previewTabs, tabs => tabs.map(tab => tab.target.source))

export const $previewReloadRequest = atom(0)
export const $previewServerRestart = atom<PreviewServerRestart | null>(null)
export const $previewServerRestartStatus = computed($previewServerRestart, restart => restart?.status ?? 'idle')

/** The one Browser tab's id. URL targets all share it: the tab names the
 *  SURFACE (Browser), not the page, so opening a second URL navigates the
 *  browser it already has — re-front the tab, swap its target, and the pane
 *  rebuilds its webview against the new url. Files and artifacts stay keyed
 *  by identity; only the web surface is a singleton. */
const BROWSER_TAB_ID: RightRailTabId = 'url:browser'

export function previewTabId(target: PreviewTarget): RightRailTabId {
  return target.kind === 'url' ? BROWSER_TAB_ID : `${target.kind}:${target.url}`
}

// ── Вкладки браузера (редизайн 28.11, прототип plans/2026-11-28) ────────────
// Одна панель 'url:browser' + таб-бар; каждая вкладка — своя PreviewPane со
// своим webview-гостем (реестр main, рефы, руль — per вкладки). Предел —
// процессы Chromium; число зеркалит MAX_BROWSER_TABS в tools/browser_pane_backend.py.
export const MAX_BROWSER_TABS = 7

export interface BrowserPaneTab {
  id: RightRailTabId
  target: PreviewTarget
}

/** Живые вкладки браузерной панели. Не персистится: гости умирают с окном. */
export const $browserTabs = atom<BrowserPaneTab[]>([])

/** Какая вкладка панели видна человеку (панель одна — это НЕ rail-выбор). */
export const $browserActiveTabId = atom<RightRailTabId | null>(null)

/** Панельная запись 'url:browser' носит target АКТИВНОЙ вкладки — для
 *  заголовка зоны и legacy-потребителей target. */
function syncBrowserPaneTarget(): void {
  const tabs = $browserTabs.get()
  const activeId = $browserActiveTabId.get()
  const active = tabs.find(tab => tab.id === activeId) ?? tabs[0]

  if (!active) {
    return
  }

  const current = $previewTabs.get()
  const index = current.findIndex(tab => tab.id === BROWSER_TAB_ID)

  if (index === -1) {
    return
  }

  const paneTab: PreviewTab = { id: BROWSER_TAB_ID, target: active.target }

  if (JSON.stringify(current[index].target) !== JSON.stringify(active.target)) {
    $previewTabs.set(current.map((item, i) => (i === index ? paneTab : item)))
  }
}

/** Открыть (или переоткрыть/навигировать) вкладку браузера. `id` по умолчанию —
 *  дефолтная вкладка 'url:browser' (навигация на месте, прежняя семантика).
 *  `background` — не переводить панель на вкладку (руль у человека).
 *  Предел MAX_BROWSER_TABS — честный отказ без создания вкладки. */
export function openBrowserTab(
  target: PreviewTarget,
  opts: { background?: boolean; id?: string } = {}
): { error?: string; ok: boolean } {
  const id = (typeof opts.id === 'string' && opts.id ? opts.id : BROWSER_TAB_ID) as RightRailTabId
  const tabs = $browserTabs.get()
  const existing = tabs.find(tab => tab.id === id)
  let next: BrowserPaneTab[]

  if (existing) {
    next = tabs.map(tab => (tab.id === id ? { ...tab, target } : tab))
  } else {
    if (tabs.length >= MAX_BROWSER_TABS) {
      return { ok: false, error: `browser tab limit (${MAX_BROWSER_TABS}) reached — close one first` }
    }

    next = [...tabs, { id, target }]
  }

  $browserTabs.set(next)

  // Прогон 3 Локи (П1): сообщить main до монтажа гостя — действие в свежей
  // вкладке честно ждёт («is mounting»), а не путается с «закрыта».
  try {
    void window.hermesDesktop?.browserHost?.noteOpening?.(id)
  } catch {
    /* моста нет (юнит-тесты) — main ответит прежним «not mounted yet» */
  }

  if (!opts.background) {
    $browserActiveTabId.set(id)
  }

  // панель браузера существует, пока есть хоть одна вкладка
  const current = $previewTabs.get()

  if (!current.some(tab => tab.id === BROWSER_TAB_ID)) {
    $previewTabs.set([...current, { id: BROWSER_TAB_ID, target: (next.find(tab => tab.id === (opts.background ? BROWSER_TAB_ID : id)) ?? next[0]).target }])
  }

  syncBrowserPaneTarget()

  if (!opts.background) {
    selectRightRailTab(BROWSER_TAB_ID)
  }

  return { ok: true }
}

/** Показать вкладку (клик по табу человеком, browser_tab_focus агентом). */
export function selectBrowserTab(id: RightRailTabId): void {
  if (!$browserTabs.get().some(tab => tab.id === id)) {
    return
  }

  $browserActiveTabId.set(id)
  syncBrowserPaneTarget()
  selectRightRailTab(BROWSER_TAB_ID)
}

/** Закрыть вкладку (крестик человека, browser_tab_close агента). Последнюю не
 *  закрываем — панель не должна пустеть незванно (прототип Димы). */
export function closeBrowserTab(id: string): { closed: boolean } {
  const tabs = $browserTabs.get()
  const index = tabs.findIndex(tab => tab.id === id)

  if (index === -1) {
    return { closed: false }
  }

  if (tabs.length <= 1) {
    return { closed: false }
  }

  const next = tabs.filter(tab => tab.id !== id)

  // Крестик человека: причина смерти едет в main до cleanup-размонтирования
  // — «is gone» в ошибке действия назовёт автора (browser_tab_close агента
  // unregister'нет сам со своей причиной).
  try {
    void window.hermesDesktop?.browserHost?.unregister?.(id, 'user closed (tab strip ×)')
  } catch {
    /* без моста cleanup PreviewPane всё равно unregister'нет */
  }

  $browserTabs.set(next)

  if ($browserActiveTabId.get() === id) {
    $browserActiveTabId.set(next[Math.min(index, next.length - 1)].id)
  }

  syncBrowserPaneTarget()

  return { closed: true }
}

// Browsing files is "peek at the source"; a tool or an explicit link handing
// you an HTML file means "run it".
function isFilePreviewSource(source: PreviewRecordSource): boolean {
  return source === 'file-browser' || source === 'manual'
}

function previewTargetForSource(target: PreviewTarget, source: PreviewRecordSource): PreviewTarget {
  if (target.kind !== 'file' || target.previewKind !== 'html' || target.renderMode === 'source') {
    return target
  }

  return { ...target, renderMode: isFilePreviewSource(source) ? 'source' : 'preview' }
}

/** Open (or re-front) the tab for `target`. Re-opening an existing tab refreshes
 *  its target so a stale label/path can't outlive the thing it points at. The
 *  only way anything reaches a preview.
 *
 * Фаза 5.2-3 (вкладки): `opts.id` задаёт вкладку ЯВНЫМ id (браузерные вкладки
 * агента, 'url:t<uid>' — иначе все url делят единственный BROWSER_TAB_ID);
 * `opts.background` открывает вкладку, НЕ перетаскивая панель на неё (руль у
 * человека — панель не дёргается, агент работает в фоне). */
export function openPreview(
  target: PreviewTarget,
  source: PreviewRecordSource = 'manual',
  opts: { background?: boolean; id?: string } = {}
) {
  const resolved = previewTargetForSource(target, source)

  // Редизайн 28.11 (прототип Димы): url-таргеты живут ВКЛАДКАМИ единой
  // браузерной панели (таб-бар над адресной строкой), а не плитками-сплитами.
  // Панель одна ('url:browser'); дефолтная вкладка навигируется на месте.
  if (resolved.kind === 'url') {
    openBrowserTab(resolved, { background: opts.background, id: opts.id })

    return
  }

  const id = (typeof opts.id === 'string' && opts.id ? opts.id : previewTabId(resolved)) as RightRailTabId
  const current = $previewTabs.get()
  const index = current.findIndex(tab => tab.id === id)
  const tab: PreviewTab = { id, target: resolved }

  $previewTabs.set(index === -1 ? [...current, tab] : current.map((item, i) => (i === index ? tab : item)))
  if (!opts.background) {
    selectRightRailTab(id)
  }
}

/** Open the Browser pane — the surface, not a page. Keeps whatever it was last
 *  showing so the hotkey re-fronts your page instead of wiping it; a fresh
 *  session lands on `about:blank`, where the empty state invites an address.
 *  (Редизайн 28.11: бывший openBrowserTab — имя отдано вкладочному API.) */
export function openBrowserPane() {
  const existing = $previewTabs.get().find(tab => tab.id === BROWSER_TAB_ID)
  const front = $browserTabs.get()[0]?.target

  openPreview(front ?? existing?.target ?? { kind: 'url', label: 'Browser', source: 'about:blank', url: 'about:blank' })
}

export function closeRightRailTab(tabId: string) {
  const current = $previewTabs.get()
  const index = current.findIndex(tab => tab.id === tabId)

  if (index === -1) {
    return
  }

  const next = current.filter(tab => tab.id !== tabId)

  // Редизайн 28.11: человек закрыл панель Браузер целиком (зона/⌘W) — вкладки
  // и гости умирают вместе с панелью; следующий open начнёт с чистого окна.
  if (tabId === BROWSER_TAB_ID) {
    $browserTabs.set([])
    $browserActiveTabId.set(null)
  }

  $previewTabs.set(next)

  if ($rightRailActiveTabId.get() === tabId) {
    selectRightRailTab(next[Math.min(index, next.length - 1)]?.id ?? null)
  }

  if (next.length === 0) {
    selectRightRailTab(null)
  }
}

/** Close the tab showing `source`, if one is open. Returns whether it closed. */
export function closePreviewForSource(source: string): boolean {
  const tab = $previewTabs.get().find(item => item.target.source === source)

  if (!tab) {
    return false
  }

  closeRightRailTab(tab.id)

  return true
}

/** Artifact tabs can't outlive the registry they read from, so clearing it
 *  closes them. File and URL tabs re-read from their source and are left alone. */
export function closeArtifactPreviewTabs() {
  for (const tab of $previewTabs.get()) {
    if (tab.target.kind === 'artifact') {
      closeRightRailTab(tab.id)
    }
  }
}

/** Close every tab so the rail's panes leave the tree. */
export function closeRightRail() {
  $previewTabs.set([])
  selectRightRailTab(null)
}

export function requestPreviewReload() {
  $previewReloadRequest.set($previewReloadRequest.get() + 1)
}

export function beginPreviewServerRestart(taskId: string, url: string) {
  $previewServerRestart.set({ status: 'running', taskId, url })
}

export function completePreviewServerRestart(taskId: string, text: string) {
  const current = $previewServerRestart.get()

  if (current?.taskId !== taskId) {
    return
  }

  $previewServerRestart.set({
    ...current,
    message: text,
    status: normalize(text).startsWith('error:') ? 'error' : 'complete'
  })
}

export function progressPreviewServerRestart(taskId: string, text: string) {
  const current = $previewServerRestart.get()

  if (current?.taskId !== taskId || current.status !== 'running') {
    return
  }

  $previewServerRestart.set({
    ...current,
    message: text
  })
}

export function failPreviewServerRestart(taskId: string, message: string) {
  const current = $previewServerRestart.get()

  if (current?.taskId !== taskId || current.status !== 'running') {
    return
  }

  $previewServerRestart.set({
    ...current,
    message,
    status: 'error'
  })
}
