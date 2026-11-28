/**
 * BrowserHost — phase 1b transport (план «BrowserHost на CDP», §2–3).
 *
 * The main process becomes the single owner of browser-driven actions: a
 * registry of live preview guests, a lazy CDP attach per tab, a strict
 * per-tab FIFO action queue with idempotent actionIds and a 20 s budget
 * (inside the gateway's 45 s), and a normalized event buffer. Verb EXECUTION
 * in 1b still delegates to the renderer's legacy engine (preview-act) — one
 * change at a time: transport now, CDP engine in phase 2. The spike (14.10)
 * additionally proved main-side guest.sendInputEvent works on Electron 40,
 * so phase 2 needs no renderer round-trip for input either.
 *
 * Everything time-ful and Electron-ful is injected, so the queue/registry
 * semantics are unit-testable on fakes (browser-host.test.ts).
 */

import { BrowserHostInput, type CdpVerbOutcome } from './browser-host-input'
import { type BrowserActionLogEntry, type BrowserJournalActor, type BrowserJournalEvent } from './browser-host-journal'
import {
  BROWSER_GUEST_PARTITION,
  BROWSER_HOST_CDP_ATTACH,
  guestRegistrationError,
  isPreviewPartitionSession
} from './browser-host-policy'
import { type SiteMode } from './browser-host-site-modes'
import type { AxRefLedger } from './browser-host-snapshot'

/** One normalized browser event (§2.6), as actions and future listeners see it. */
export interface BrowserHostEvent {
  seq: number
  kind: 'crash' | 'detach' | 'dialog' | 'nav' | 'popup' | 'takeover' | 'wheel_return'
  at: number
  /** Для dialog — текст сообщения; для nav/popup — URL. */
  message?: string
  url?: string
}

export type BrowserHostVerdict = 'done' | 'failed' | 'handoff' | 'awaiting_confirmation' | 'navigated' | 'uncertain'

/** The v2 answer every action resolves with (§3.3). Engine fields ride along. */
export interface BrowserHostActResult extends Record<string, unknown> {
  v: 2
  actionId: string
  verdict: BrowserHostVerdict
  path: 'cdp' | 'legacy-engine'
  success: boolean
  events_since_last: BrowserHostEvent[]
}

export interface GuestRegistration {
  tabId: string
  webContentsId: number
  sessionId?: string
}

/** The Electron surface the core needs — fakes in tests, real in main.ts. */
export interface BrowserHostGuestWebContents {
  id: number
  /** Electron exposes the kind as getType() — a method, not a property. */
  getType(): string
  isDestroyed(): boolean
  session: unknown
  hostWebContents: { id: number } | null
  on(event: string, listener: (...args: unknown[]) => void): void
  send(channel: string, ...args: unknown[]): void
  loadURL(url: string): Promise<unknown>
  setWindowOpenHandler(handler: (details: { url: string }) => { action: string }): void
  debugger: BrowserHostDebugger
  /** Фаза 5.2-3: заголовок страницы для browser_tabs. Optional — интерфейс
   *  структурный, фейки юнитов могут не иметь метода. */
  getTitle?(): string
  /** К4: живой адрес до первого CDP-attach (events ещё пусты). */
  getURL?(): string
}

export interface BrowserHostDebugger {
  attach(protocolVersion?: string): void
  detach(): void
  on(event: 'detach' | 'message', listener: (...args: unknown[]) => void): void
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>
}

export interface BrowserHostDeps {
  webContentsFromId(id: number): BrowserHostGuestWebContents | undefined
  /** Таймеры сна для CDP-глаголов; в тестах — мгновенные. */
  sleep?(ms: number): Promise<void>
  /** Фаза 4.0: журнал действий (он же аудит) — каждая запись о settle'd
   *  действии. Задел недельной сводки качества (шаг 6 по коррекции курса).
   *  Сбои журнала НЕ ломают действия. */
  appendJournal?(entry: BrowserActionLogEntry): void
  /** Фаза 4.0: постоянные режимы сайтов (~/.hermes/browser-site-modes.json,
   *  пишет только main по клику человека). */
  loadSiteModes?(): Record<string, SiteMode>
  saveSiteMode?(host: string, mode: SiteMode): void
  /** Resolves the preview-partition session for identity comparison. Lazy:
   *  session.fromPartition is illegal before app 'ready', and register only
   *  ever happens on a live guest, i.e. long after it. Electron caches the
   *  session object per partition, so identity stays stable across calls. */
  partitionSession(): unknown
  /** Delivers the execution request to the registering window's renderer.
   *  Фаза 5.2-3: request несёт tabId — renderer-исполнитель обязан резолвить
   *  КОНКРЕТНУЮ вкладку (фоновые вкладки живы), а не активную панель. */
  deliverExecute(hostWebContentsId: number, request: { actionId: string; payload: Record<string, unknown>; tabId?: string }): void
  /** Фаза 4.2 (руль-UX, предложение Локи 24.11): push о смене владельца
   *  вкладки в окно-хост. Плашка «Вернуть руль» в чате и кнопка ↩ в баре
   *  обновляются мгновенно; 2с-поллинг в preview-pane остаётся страховкой. */
  notifyOwnerChange?(hostWebContentsId: number, payload: { auto?: boolean; from: string; owner: string; tabId: string }): void
  /** Фаза 5.2-3 (вкладки): просьба окну-хосту о ПАНЕЛЬНОМ действии с
   *  вкладкой — показать человеку (focus) или закрыть (close). Реестр main
   *  не владеет панелями; окно резолвит id по своим $previewTabs. */
  notifyTabEvent?(hostWebContentsId: number, payload: { type: 'focus' | 'close'; tabId: string }): void
  /** Фаза 4.2: окно бездействия для автовозврата руля (юниты/e2e сужают). */
  wheelIdleReturnMs?: number
  /** Фаза 5.2: окно тишины и потолок ожидания (юниты/e2e сужают). */
  wheelQuietMs?: number
  wheelWaitMaxMs?: number
  /** Рывок 5.2, часть 2 (Б): окно тишины страницы после действия, минимальное
   *  окно наблюдения и потолок (юниты/e2e сужают). */
  settleQuietMs?: number
  settleMinMs?: number
  settleMaxMs?: number
  newActionId(): string
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** Бюджет действия в main — меньше 45 с шлюза, чтобы ответ успевал (§2.4). */
export const BROWSER_HOST_ACTION_BUDGET_MS = 20_000

/** Фаза 4.2 (руль-UX, предложение Локи 24.11): молчаливый человек за рулём —
 *  руль сам возвращается агенту. Случайный клик больше не запирает агента до
 *  ручного возврата: окно 45 с (Локи назвал 30–60) продлевается КАЖДЫМ
 *  кликом/клавишей человека — активная работа руль не отпускает; скролл и
 *  наведение не продлевают (они и рулем не считаются — чтение не ввод). */
export const WHEEL_IDLE_RETURN_MS = 45_000

/** Фаза 5.2 (решение Дмитрия 26.11): окно тишины руля. Действие агента при
 *  руле у человека не падает, а ждёт столько миллисекунд БЕЗ доверенного
 *  ввода — и исполняется: помощь человека (закрыть модалку, выбрать адрес)
 *  не замораживает агента. Приёмка Локи 26.11: руль переходил к Диме 8 раз
 *  за 23 минуты, каждое действие агента при этом мгновенно отказывало.
 *  Окно рассчитано на элементарное действие человека; долгое заполнение
 *  агенту дешевле ждать, завершив ход (скилл Локи). */
export const WHEEL_QUIET_MS = 3_000

/** Потолок ожидания тишины: человек работает сам — агент получает честный
 *  отказ с инструкцией, а не висит фоном («не будет же пять часов ждать»). */
export const WHEEL_WAIT_MAX_MS = 10_000

const WHEEL_BUSY_ERROR =
  'user took the wheel — the user is driving this tab and has not let go; input is blocked until they stop ' +
  'or click the wheel button (↩) in the browser address bar to hand it back. If you need a small action ' +
  'from them, tell them in one line and end your turn — work resumes on its own once they stop; ' +
  'reading (browser_snapshot, browser_wait_for) still works'

/** Events kept per tab for `events_since_last`; responses carry at most 20. */
const EVENT_RING = 50

/** Исторические глаголы: исполняет webContents, не CDP-движок ввода. */
const NAV_VERBS = new Set(['back', 'forward', 'reload'])

/** Рывок 5.1.1: сколько ждать смены адреса после исторического глагола,
 *  чтобы ответ назвал страницу прибытия; чтение location — с коротким
 *  потолком (открытый JS-диалог замораживает Runtime.evaluate). */
const NAV_SETTLE_MS = 2500
const NAV_SETTLE_POLL_MS = 100
const NAV_READ_TIMEOUT_MS = 1500
const NAV_TITLE_MIN_WAIT_MS = 400

const LOCATION_READ = '(function () { return JSON.stringify({ url: location.href, title: document.title }) })()'

/** Рывок 5.2, часть 2 (Б): ответ действия дожидается реакции страницы.
 *  Приёмки Локи 26.11: модалка Ozon приходит через 1–2 с ПОСЛЕ ответа клика
 *  (дельта снималась через фиксированные 80 мс), агент решал «клик не
 *  сработал» и уходил в разведку. Живой зонд: реакция — сетевая цепочка
 *  API → дозагрузка → DOM. Отвечаем, когда страница затихла на столько
 *  миллисекунд: ни одного запроса в полёте и ни одной DOM-мутации. */
export const SETTLE_QUIET_MS = 250

/** Минимальное окно наблюдения после ввода: ответ не уходит раньше, даже
 *  если страница уже тиха. Реакция не всегда сетевая — окно по таймеру
 *  (скелет → кэш, отложенный дропдаун) на 250–400 мс выпадала из окна тишины
 *  (поймано гейтом, late-modal: ответ на 316 мс, окно на 300-й). Цена —
 *  мёртвый клик отвечает на ~0,3 с дольше. */
export const SETTLE_MIN_MS = 400

/** Потолок ожидания: страница не утихает (анимации, long-poll, бесконечная
 *  лента) — ответ уходит с предупреждением, а не висит. */
export const SETTLE_MAX_MS = 2500
const SETTLE_POLL_MS = 60

/** Типы запросов, которые несёт реакция на действие. Картинки-ленивки,
 *  шрифты, маяки и медиа тишину не нарушают: иначе прокрутка длинной
 *  страницы держала бы ответ до потолка. */
const SETTLE_NETWORK_TYPES = new Set(['XHR', 'Fetch', 'Script', 'Stylesheet', 'Document'])

/** Счётчик DOM-мутаций основного мира: вставка и удаление ЭЛЕМЕНТОВ —
 *  модалка, список, карточка. Observer живёт до смены документа и ставится при
 *  первом чтении. Атрибуты и текст не считаем: классы и стили дёргают
 *  анимации, текст — тикеры (таймер плеера, котировки) чаще окна тишины, и
 *  тогда каждое действие стояло бы до потолка. Текстовая реакция после API
 *  и так держится запросом в полёте, синхронная — самим окном. */
const MUTATION_READ = `(function () {
  var m = window.__hermesMut;
  if (!m) {
    m = window.__hermesMut = { n: 0 };
    try {
      new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i += 1) {
          var changed = mutations[i];
          if (addedElement(changed.addedNodes) || addedElement(changed.removedNodes)) {
            m.n += 1;
            return;
          }
        }
      }).observe(document.documentElement || document, { subtree: true, childList: true });
    } catch (err) {}
  }
  return m.n;
  function addedElement(list) {
    for (var i = 0; list && i < list.length; i += 1) {
      if (list[i].nodeType === 1) { return true }
    }
    return false;
  }
})()`
const EVENTS_IN_RESPONSE = 20

/** Кольцо консоли страницы на вкладку (коденрок-фидбек 20.10): глагол console
 *  отдаёт его; Runtime.enable уже в attach — события уже приходили, их просто
 *  никто не слушал. */
const CONSOLE_RING = 200

/** Read-глаголы: разрешены при чужом руле (4.1-G — «зрение без ввода»).
 *  elements было единственным; коденрок-фидбек добавил screenshot и console
 *  (чтение буфера) — они страницу не трогают. Фаза 5.2: wait_for — тоже
 *  чтение (приёмка Локи 26.11: при чужом руле он отказывал, а скилл обещал
 *  обратное). eval при чужом руле идёт отдельно — в режиме только чтение. */
const READ_ONLY_KINDS = new Set(['elements', 'screenshot', 'console', 'wait_for'])

interface QueueEntry {
  actionId: string
  payload: Record<string, unknown>
  resolve: (result: BrowserHostActResult) => void
  startedAt: number
  budgetHandle: unknown
  settled: boolean
}

interface GuestTab {
  tabId: string
  /** null только у псевдо-вкладки отправителя (гонка регистрации). */
  wc: BrowserHostGuestWebContents | null
  /** Обёртка sendCommand живого attach'а (promise-форма, с таймаутом). */
  cdpSend: ((method: string, params?: Record<string, unknown>) => Promise<unknown>) | null
  hostWebContentsId: number
  sessionId?: string
  attached: boolean
  attachFailed: string | null
  /** Фаза 4.0: рулевые режимы. taskMode — явное переключение «на задачу»
   *  (null → решает карта сайтов по хосту); confirmedHosts — уровень 1 уже
   *  разрешён Димой на этом сайте за задачу («спросить один раз на сайт»). */
  taskMode: SiteMode | null
  confirmedHosts: Set<string>
  /** Фаза 4.0 (G3): открытый JS-диалог замораживает JS страницы — любое
   *  действие, кроме глагола dialog, отклоняется мгновенно, без 20с. */
  dialogOpen: { message: string; type: string } | null
  /** Консоль страницы (коденрок-фидбек 20.10): копится из CDP-событий,
   *  читается глаголом console. */
  console: Array<{ text: string; type: string }>
  owner: 'agent' | 'paused' | 'user'
  /** Фаза 4.2: таймер автовозврата руля (живёт, пока owner === 'user'). */
  idleReturnHandle: unknown
  /** Фаза 5.2: момент последнего доверенного ввода человека — от него
   *  считается окно тишины для ожидающего действия агента. */
  lastUserInputAt: number
  /** Фаза 5.0 (§2.4 коррекции курса): timestamp последнего networkAlmostIdle
   *  из lifecycle-событий (Page.setLifecycleEventsEnabled уже в attach). */
  networkIdleAt: number
  /** Навигация была, almostIdle после неё не приходил — SPA ещё грузится:
   *  ответы действий несут still_loading: true, wait_for(idle) ждёт. */
  loadingSinceNav: boolean
  /** Рывок 5.2, часть 2 (Б): запросы реакции в полёте (requestId → момент
   *  старта) и момент последнего их события — база тишины после действия. */
  inflight: Map<string, number>
  netEventAt: number
  /** Фаза 5.1 (§2.5): fingerprint'ы последнего снимка — baseline дельты.
   *  null — снимков ещё не было (первый ответ полный). */
  axBaseline: Map<number, string> | null
  /** Рывок 5.1.1: рефы документа — узел держит номер, пока жив. null —
   *  в документе ещё не снимали (номера с e1). */
  axRefs: AxRefLedger | null
  queue: QueueEntry[]
  running: QueueEntry | null
  events: BrowserHostEvent[]
  lastDeliveredSeq: number
  eventSeq: number
  unwire: Array<() => void>
}

type EmitEvents = (tab: GuestTab, kind: BrowserHostEvent['kind'], url?: string) => void

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Фаза 4.0 (D, «Дима взял руль»): типы input-event, означающие осознанный
 *  ввод человека — клик или нажатие клавиши. Зонд 15.10 (ax-takeover-probe):
 *  CDP-МЫШЬ агента проходит в wc.on('input-event') тем же типом mouseDown,
 *  CDP-клавиатура (dispatchKeyEvent/insertText) — не видна вовсе; живой ввод
 *  человека и webview.sendInputEvent — видны. Отсюда детект: событие ВНЕ
 *  работающего действия (tab.running === null) человеком и является — свой
 *  ввод main знает точно, он его и диспатчит. mouseMove/mouseUp/mouseWheel
 *  НЕ считаются: наведение и прокрутка при чтении — не руль. */
const TAKEOVER_INPUT_TYPES = new Set(['mouseDown', 'rawKeyDown', 'keyDown', 'char'])

export class BrowserHostCore {
  private readonly tabs = new Map<string, GuestTab>()
  private readonly results = new Map<string, BrowserHostActResult>()
  /** Прогон 3 Локи (28.11, П1): недавно умершие вкладки — действие в явной
   *  цели честно говорит «is gone — <кем закрыта> N s ago», а не безликое
   *  «not mounted». Re-регистрация панелью смертью не считается. */
  private readonly closedTabs = new Map<string, { at: number; reason: string }>()
  /** Открывающиеся вкладки (renderer сообщил до монтажа гостя) — «is
   *  mounting (opened N s ago)» вместо того же безликого «not mounted». */
  private readonly openingTabs = new Map<string, number>()
  /** Фаза 5.2: сколько действие прождало тишины — уедет note'ом в ответ. */
  private readonly wheelWaits = new Map<string, number>()

  constructor(private readonly deps: BrowserHostDeps) {}

  /** Register (or re-register after a pane rebuild) a preview guest. */
  register(
    reg: GuestRegistration,
    senderWebContentsId: number
  ): { ok: boolean; error?: string } {
    this.openingTabs.delete(reg.tabId)
    const wc = this.deps.webContentsFromId(reg.webContentsId)

    if (!wc) {
      return { ok: false, error: 'webContents not found' }
    }

    if (!isPreviewPartitionSession(wc.session, this.deps.partitionSession())) {
      return { ok: false, error: `guest partition is not ${BROWSER_GUEST_PARTITION}` }
    }

    const policyError = guestRegistrationError(
      {
        type: wc.getType(),
        destroyed: wc.isDestroyed(),
        session: wc.session,
        hostWebContentsId: wc.hostWebContents?.id
      },
      senderWebContentsId
    )

    if (policyError) {
      return { ok: false, error: policyError }
    }

    // dom-ready гостя стреляет на КАЖДУЮ навигацию, а панель регистрируется
    // и на монтировании, и на dom-ready: повторная регистрация ТОГО ЖЕ гостя
    // — обновление полей, не замена. Замена (с гашением очереди) — только
    // когда гость действительно другой (панель пересоздала webview).
    const existing = this.tabs.get(reg.tabId)

    if (existing?.wc && existing.wc.id === wc.id) {
      existing.sessionId = reg.sessionId

      return { ok: true }
    }

    this.unregister(reg.tabId, 'tab closed (re-registered)')

    const tab: GuestTab = {
      tabId: reg.tabId,
      wc,
      cdpSend: null,
      hostWebContentsId: senderWebContentsId,
      sessionId: reg.sessionId,
      attached: false,
      attachFailed: null,
      taskMode: null,
      confirmedHosts: new Set<string>(),
      dialogOpen: null,
      console: [],
      idleReturnHandle: null,
      lastUserInputAt: 0,
      axBaseline: null,
      axRefs: null,
      networkIdleAt: 0,
      loadingSinceNav: false,
      inflight: new Map(),
      netEventAt: 0,
      owner: 'agent',
      queue: [],
      running: null,
      events: [],
      lastDeliveredSeq: 0,
      eventSeq: 0,
      unwire: []
    }

    this.wireGuestEvents(tab)
    this.tabs.set(reg.tabId, tab)

    return { ok: true }
  }

  unregister(tabId: string, reason = 'tab closed'): void {
    const tab = this.tabs.get(tabId)

    if (!tab) {
      return
    }

    if (reason !== 'tab closed (re-registered)') {
      this.closedTabs.set(tabId, { at: this.deps.now(), reason })

      if (this.closedTabs.size > 20) {
        const oldest = [...this.closedTabs.entries()].sort((a, b) => a[1].at - b[1].at)[0]

        if (oldest) {
          this.closedTabs.delete(oldest[0])
        }
      }
    }

    this.openingTabs.delete(tabId)

    for (const off of tab.unwire) {
      off()
    }

    // Фаза 4.2: таймер автовозврата не должен выстрелить по мёртвой вкладке.
    this.cancelWheelIdleReturn(tab)
    tab.unwire = []
    this.tabs.delete(tabId)

    // The guest is gone: everything queued (and running) fails closed.
    const doomed = tab.running ? [tab.running, ...tab.queue] : tab.queue

    tab.queue = []
    tab.running = null

    for (const entry of doomed) {
      this.settle(tab, entry, {
        verdict: 'failed',
        error: reason
      })
    }

    if (tab.attached && tab.wc) {
      try {
        tab.wc!.debugger.detach()
      } catch {
        // The guest dying takes the debugger with it — nothing to do.
      }
    }
  }

  /** Phase-5 руль, механизм заводим сразу (§2.2). Фаза 4.2: ручная смена
   *  владельца (кнопка «Вернуть руль», e2e handBack) гасит таймер
   *  автовозврата и объявляет смену окну мгновенно. */
  setOwner(tabId: string, owner: 'agent' | 'paused' | 'user'): void {
    const tab = this.tabs.get(tabId)

    if (tab) {
      const from = tab.owner

      tab.owner = owner
      this.cancelWheelIdleReturn(tab)
      this.journal(tab, { actor: 'system', event: 'owner', from, to: owner })
      this.announceOwner(tab, from, {})
    }
  }

  /** Фаза 4.0: режим подтверждений вкладки. scope 'task' — до конца
   *  сессии (ставится человеком в UI или e2e); scope 'site' — «всегда для
   *  сайта», пишет только main по клику человека (ТЗ §3/§7): агенту метод
   *  недоступен ни через один глагол. */
  setMode(tabId: string, mode: SiteMode, scope: 'site' | 'task' = 'task'): { error?: string; ok: boolean } {
    const tab = this.tabs.get(tabId)

    if (!tab) {
      return { ok: false, error: 'no such tab' }
    }

    const before = tab.taskMode

    if (scope === 'task') {
      tab.taskMode = mode === 'confirm' ? null : mode
      this.journal(tab, {
        actor: 'user',
        event: 'mode',
        mode,
        scope,
        from: before ?? 'default',
        to: mode
      })

      return { ok: true }
    }

    const lastUrl = [...tab.events].reverse().find(e => e.url)?.url

    if (!lastUrl) {
      return { ok: false, error: 'the tab has no known URL yet — open a page first' }
    }

    let host = ''

    try {
      host = new URL(lastUrl).host
    } catch {
      return { ok: false, error: 'cannot derive the site from ' + lastUrl }
    }

    if (!this.deps.saveSiteMode) {
      return { ok: false, error: 'site modes are not wired' }
    }

    this.deps.saveSiteMode(host, mode)
    tab.taskMode = null
    this.journal(tab, { actor: 'user', event: 'mode', mode, scope, host })

    return { ok: true }
  }

  /** Фаза 4.1-G: владелец вкладки для кнопки «Вернуть руль» в панели. */
  getOwner(tabId: string): 'agent' | 'paused' | 'user' | undefined {
    return this.tabs.get(tabId)?.owner
  }

  tabsSnapshot(): Array<{ attached: boolean; owner: GuestTab['owner']; tabId: string; title?: string; url?: string }> {
    return [...this.tabs.values()].map(tab => ({
      tabId: tab.tabId,
      owner: tab.owner,
      attached: tab.attached,
      // К4 (прогон 6): url — последний event С url (at(-1) брал элемент любого
      // вида), а до первого CDP-attach событий ещё нет — фолбэк на живого
      // гостя. getURL бросает на неприкреплённом/мёртвом — глотаем.
      url: [...tab.events].reverse().find(e => e.url)?.url ?? this.guestUrl(tab),
      title: this.guestTitle(tab),
      // Прогон 3 Локи (П2): последняя активность — один вызов browser_tabs
      // отвечает «жива, кто трогал последним, какого рода было движение».
      last_event: (() => {
        const last = tab.events.at(-1)

        return last ? { kind: last.kind, age_s: Math.max(0, Math.round((this.deps.now() - last.at) / 1000)) } : undefined
      })()
    }))
  }

  /** Живой адрес гостя для browser_tabs до первого attach (К4). */
  private guestUrl(tab: GuestTab): string {
    try {
      return tab.wc?.getURL?.() ?? ''
    } catch {
      return ''
    }
  }

  /** Фаза 5.2-3: заголовок вкладки для browser_tabs — живой гость знает
   *  свой title; фейки/мёртвые гости молчат (пустая строка не врёт). */
  private guestTitle(tab: GuestTab): string {
    try {
      return tab.wc?.getTitle?.() ?? ''
    } catch {
      return ''
    }
  }

  /** Фаза 5.2-3: tab_focus (показать вкладку человеку в панели) и tab_close.
   *  Реестр main не владеет панелями окна — шлём окну-хосту событие через
   *  deps.notifyTabEvent; для close вычищаем гостя сразу (панель закроется
   *  по событию; её собственный detach уже ничего не найдёт). Требуем
   *  ЗАРЕГИСТРИРОВАННОГО гостя: панельная вкладка без живого webview для
   *  агента не существует (browser_tabs её тоже не видит) — честный failed
   *  вместо события в никуда. Focus страницы не трогает — при чужом руле
   *  разрешён (показ, не ввод). */
  private metaTabPaneVerb(
    actionId: string,
    verb: 'tab_focus' | 'tab_close',
    input: { payload: Record<string, unknown>; senderWebContentsId?: number; tabId?: string }
  ): BrowserHostActResult {
    // Цель едет любым из трёх путей: отдельным аргументом relay (гейтвей-реле
    // поднимает payload.tabId наверх), полем payload.tabId (прямой вызов /
    // e2e-хук) или payload.tab (alias). Все — строки; пустое → отказ ниже.
    const targetId =
      input.tabId ||
      (typeof input.payload.tabId === 'string' && input.payload.tabId ? input.payload.tabId : '') ||
      String(input.payload.tab ?? '')

    if (!targetId) {
      return this.wrapLegacy([], actionId, null, {
        verdict: 'failed',
        error: `${verb} needs a tab id — call browser_tabs for the live list`
      })
    }

    const tab = this.tabs.get(targetId)

    if (!tab) {
      return this.wrapLegacy([], actionId, null, {
        verdict: 'failed',
        error: `unknown tab ${targetId} (no registered guest) — call browser_tabs for the live list`
      })
    }

    const hostId = tab.hostWebContentsId || input.senderWebContentsId

    try {
      this.deps.notifyTabEvent?.(hostId, { type: verb === 'tab_focus' ? 'focus' : 'close', tabId: targetId })
    } catch {
      /* окно умерло — ниже честный отказ по отсутствию эффекта не нужен:
         реестр для close уже чистим, focus без окна безвреден */
    }

    if (verb === 'tab_close') {
      this.unregister(targetId, 'tab closed (agent)')
    }

    return {
      v: 2,
      actionId,
      verdict: 'done',
      path: 'legacy-engine',
      success: true,
      events_since_last: [],
      tab_id: targetId,
      note:
        verb === 'tab_focus'
          ? 'pane switched to this tab for the user'
          : 'tab closed'
    }
  }

  /** Фаза 4.0: эффективный режим вкладки для UI-кнопки 🛡/⚡ — та же
   *  резолвция, что у confirmGate при исполнении: явное «на задачу» сильнее
   *  карты сайтов; scope объясняет, откуда режим пришёл (для галочки в меню). */
  getMode(tabId: string): { mode: SiteMode; scope: 'default' | 'site' | 'task' } | undefined {
    const tab = this.tabs.get(tabId)

    if (!tab) {
      return undefined
    }

    if (tab.taskMode) {
      return { mode: tab.taskMode, scope: 'task' }
    }

    const lastUrl = [...tab.events].reverse().find(e => e.url)?.url
    let host = ''

    try {
      host = new URL(lastUrl ?? '').host
    } catch {
      host = ''
    }

    const siteModes = this.deps.loadSiteModes?.() ?? {}

    if (host && siteModes[host] === 'auto') {
      return { mode: 'auto', scope: 'site' }
    }

    return { mode: 'confirm', scope: 'default' }
  }

  /**
   * Queue one action for a tab. Same actionId while in flight coalesces onto
   * the pending entry; a settled actionId replays its cached verdict — the
   * «напечатал запрос дважды» protection (§3.4).
   *
   * `senderWebContentsId` — окно-отправитель. Если реестр ещё не знает
   * вкладку (гонка: панель регистрируется по dom-ready, действие по
   * свежеоткрытой странице приходит раньше), в 1b исполнение всё равно
   * возможно: движок рендерера сам резолвит активную вкладку. Действие
   * доставляется отправителю под псевдо-вкладкой — честнее, чем отказ в
   * действии, которое движок выполнить может.
   */
  async act(input: {
    payload: Record<string, unknown>
    tabId?: string
    actionId?: string
    senderWebContentsId?: number
  }): Promise<BrowserHostActResult> {
    const actionId = input.actionId || this.deps.newActionId()

    // Фаза 5.2-3 (вкладки): мета-глаголы реестра вкладок. Страницу НЕ
    // трогают (исполняются здесь, без renderer-движка), поэтому идут ДО
    // резолва цели и ДО проверки руля: 'tabs' осмыслен и на пустой панели,
    // tab_focus/tab_close адресуются явным id вкладки (payload.tabId — цель
    // несёт сам глагол, реле передаёт её как input.tabId).
    const metaKind = String(input.payload.kind ?? '')

    if (metaKind === 'tabs') {
      return {
        v: 2,
        actionId,
        verdict: 'done',
        path: 'legacy-engine',
        success: true,
        events_since_last: [],
        tabs: this.tabsSnapshot()
      }
    }

    if (metaKind === 'tab_focus' || metaKind === 'tab_close') {
      return this.metaTabPaneVerb(actionId, metaKind, input)
    }

    // Блокер Б1 (приёмка Локи, прогон 6): ЯВНЫЙ tabId никогда не уходит в
    // sender-подмену. При гонке монтажа (new_tab: панель регистрируется по
    // dom-ready, опрос готовности приходит раньше) подмена молча создавала
    // мусорную sender-псевдовкладку и роняла действие «tab sender:N has no
    // live pane» — при живой вкладке. Явная цель без гостя = честное
    // «not mounted yet» (ретраится на стороне Python); подмена остаётся
    // только для действий БЕЗ явной цели (прежняя семантика 1b).
    const explicitTabId = typeof input.tabId === 'string' && input.tabId ? input.tabId : ''
    let tabId = explicitTabId || this.defaultTabId()

    if (!tabId) {
      return this.wrapLegacy([], actionId, null, {
        verdict: 'failed',
        error: 'no preview tab is registered'
      })
    }

    let tab = this.tabs.get(tabId)

    if (!tab && !explicitTabId && input.senderWebContentsId !== undefined) {
      tabId = `sender:${input.senderWebContentsId}`
      tab = this.tabs.get(tabId) ?? this.createSenderTab(tabId, input.senderWebContentsId)
    }

    if (!tab) {
      // Прогон 3 Локи (П1): три честных диагноза вместо безликого «not mounted».
      if (explicitTabId) {
        const openedAt = this.openingTabs.get(explicitTabId)
        const ageMs = openedAt !== undefined ? this.deps.now() - openedAt : -1

        if (ageMs >= 0 && ageMs < 30_000) {
          return this.wrapLegacy([], actionId, null, {
            verdict: 'failed',
            error: `tab ${explicitTabId} is mounting (opened ${(ageMs / 1000).toFixed(1)} s ago) — retry shortly`
          })
        }

        const closed = this.closedTabs.get(explicitTabId)

        if (closed) {
          const ago = Math.max(0, Math.round((this.deps.now() - closed.at) / 1000))

          return this.wrapLegacy([], actionId, null, {
            verdict: 'failed',
            error: `tab ${explicitTabId} is gone — ${closed.reason} ${ago} s ago; call browser_tabs for the live list`
          })
        }
      }

      return this.wrapLegacy([], actionId, null, {
        verdict: 'failed',
        error: explicitTabId
          ? `tab ${explicitTabId} is not mounted yet (still opening or already closed) — retry shortly or call browser_tabs for the live list`
          : 'preview tab is not open'
      })
    }

    const cached = this.results.get(actionId)

    if (cached) {
      return cached
    }

    const inFlight = tab.running?.actionId === actionId || tab.queue.some(e => e.actionId === actionId)

    if (inFlight) {
      // Coalesce: the running entry's settle resolves us too. Simplest honest
      // shape — poll the cache briefly while the twin runs.
      for (let i = 0; i < 400 && !this.results.has(actionId); i++) {
        await sleep(50)
      }

      return (
        this.results.get(actionId) ?? {
          v: 2,
          actionId,
          verdict: 'uncertain',
          path: 'legacy-engine',
          success: false,
          error: 'duplicate action still in flight',
          events_since_last: []
        }
      )
    }

    // Фаза 4.1-G (инцидент Дмитрия 17.10: авторизовался → агент заперт даже
    // на чтение): чужой руль блокирует ВВОД, но не зрение — read-глаголы
    // (elements/screenshot/console) читают страницу с пометкой, чтобы агент
    // мог сказать «вижу, верните руль». Капкана больше нет: кнопка «Вернуть
    // руль» в адресной строке панели.
    const kind = String(input.payload.kind ?? '')

    if (!READ_ONLY_KINDS.has(kind) && kind !== 'eval' && tab.owner !== 'agent') {
      // Пауза — явная воля человека, ждать нечего. Руль (takeover) — фаза
      // 5.2: действие ждёт тишину; человек работает сам дольше потолка —
      // честный отказ. Takeover-отказ обязан объяснять, ЧТО случилось:
      // событие 'takeover' в events_since_last приходит этим же ответом.
      if (tab.owner === 'paused' || !(await this.waitForQuietWheel(tab, actionId))) {
        return this.wrapLegacy(this.collectEvents(tab), actionId, tab, {
          verdict: 'failed',
          error: tab.owner === 'user' ? WHEEL_BUSY_ERROR : 'paused by user'
        })
      }
    }

    // Фаза 5.2: eval при чужом руле — чтение без побочных эффектов.
    const payload = tab.owner !== 'agent' && kind === 'eval' ? { ...input.payload, foreignWheel: true } : input.payload

    return new Promise<BrowserHostActResult>(resolve => {
      const entry: QueueEntry = {
        actionId,
        payload,
        resolve,
        startedAt: 0,
        budgetHandle: null,
        settled: false
      }

      tab.queue.push(entry)
      this.drain(tab)
    })
  }

  /** The renderer executor's answer for a delivered action. */
  actResult(actionId: string, result: null | Record<string, unknown>, error?: string): boolean {
    for (const tab of this.tabs.values()) {
      if (tab.running?.actionId === actionId) {
        const entry = tab.running

        if (!error && result?.success === true && NAV_VERBS.has(String(entry.payload.kind ?? ''))) {
          void this.settleAfterNavigation(tab, entry, result)
        } else {
          this.settle(tab, entry, error ? { verdict: 'failed', error } : { engine: result ?? {} })
        }

        return true
      }
    }

    // Late answer after a budget timeout: replace the cached uncertain
    // verdict so the NEXT retry of the same actionId learns the truth.
    if (this.results.has(actionId)) {
      const late = this.wrapLegacy([], actionId, null, error ? { verdict: 'failed', error } : { engine: result ?? {} })

      this.results.set(actionId, late)
    }

    return false
  }

  // ── внутренности ────────────────────────────────────────────────────────

  /** Рывок 5.1.1: исторический глагол отвечает тем, КУДА приехала страница.
   *  Прежде ответ был одинаков без адреса («Page is loading — call elements»):
   *  ядро схлопывало повторные back как дубликаты, и модель работала вслепую.
   *  Адрес не сменился за потолок (тот же URL, кэш) — отвечаем как есть, с
   *  текущим адресом. */
  private async settleAfterNavigation(tab: GuestTab, entry: QueueEntry, result: Record<string, unknown>): Promise<void> {
    let state: { url: string; title: string } | undefined

    if (!tab.dialogOpen) {
      const before = [...tab.events].reverse().find(e => e.url)?.url
      const deadline = this.deps.now() + NAV_SETTLE_MS

      state = await this.readLocation(tab)

      while (!entry.settled && state && state.url === before && this.deps.now() < deadline) {
        await new Promise<void>(resolve => this.deps.setTimeout(resolve, NAV_SETTLE_POLL_MS))

        state = await this.readLocation(tab)
      }

      // Приёмка Локи 26.11: title в ответе back был пустым — новый документ
      // ставит заголовок позже адреса. Дожидаемся, не растягивая потолок.
      const titleDeadline = Math.max(this.deps.now() + NAV_TITLE_MIN_WAIT_MS, deadline)

      while (!entry.settled && state && !state.title && this.deps.now() < titleDeadline) {
        await new Promise<void>(resolve => this.deps.setTimeout(resolve, NAV_SETTLE_POLL_MS))

        state = await this.readLocation(tab)
      }
    }

    this.settle(tab, entry, {
      engine: {
        ...result,
        ...(state
          ? { url: state.url, title: state.title, waited_ms: Math.max(0, this.deps.now() - entry.startedAt) }
          : {})
      }
    })
  }

  /**
   * Рывок 5.2, часть 2 (Б): дождаться реакции страницы на ввод, отправленный
   * в момент `since` (глагол берёт его ДО отправки — запрос реакции стартует
   * через миллисекунды после клика). Тишина — SETTLE_QUIET_MS без запросов в
   * полёте (только начавшихся после `since`: long-poll страницы не держит
   * ответ) и без DOM-мутаций — и не раньше SETTLE_MIN_MS от ввода (реакция
   * по таймеру). Потолок SETTLE_MAX_MS — страница не утихает: `busy: true`,
   * ответ уходит с предупреждением. Действие, уже отвеченное по бюджету,
   * ожидание не тянет.
   */
  private async waitForSettle(tab: GuestTab, entry: QueueEntry, since: number): Promise<{ busy: boolean; waitedMs: number }> {
    const quietMs = this.deps.settleQuietMs ?? SETTLE_QUIET_MS
    const earliest = since + (this.deps.settleMinMs ?? SETTLE_MIN_MS)
    const deadline = since + (this.deps.settleMaxMs ?? SETTLE_MAX_MS)
    let lastActivityAt = since
    let lastMutations = await this.readMutations(tab)

    while (!entry.settled) {
      if (this.deps.now() >= deadline) {
        return { busy: true, waitedMs: this.deps.now() - since }
      }

      await new Promise<void>(resolve => this.deps.setTimeout(resolve, SETTLE_POLL_MS))

      if (entry.settled) {
        break
      }

      let active = false

      for (const startedAt of tab.inflight.values()) {
        if (startedAt >= since) {
          active = true
        }
      }

      if (tab.netEventAt >= since) {
        lastActivityAt = Math.max(lastActivityAt, tab.netEventAt)
      }

      const mutations = await this.readMutations(tab)

      // Изменившийся счётчик — мутация; пропавший (документ сменился — у
      // нового свой) — тоже перемена. Страница, не отвечавшая ни разу, тишины не нарушает.
      if (mutations !== lastMutations) {
        lastMutations = mutations
        active = true
      }

      if (active) {
        lastActivityAt = Math.max(lastActivityAt, this.deps.now())
      }

      const at = this.deps.now()

      if (at - lastActivityAt >= quietMs && at >= earliest) {
        return { busy: false, waitedMs: at - since }
      }
    }

    return { busy: false, waitedMs: this.deps.now() - since }
  }

  /** Счётчик DOM-мутаций страницы (MUTATION_READ); undefined — страница не
   *  ответила (открытый диалог, контекст уничтожен). */
  private async readMutations(tab: GuestTab): Promise<number | undefined> {
    if (!tab.cdpSend || tab.dialogOpen) {
      return undefined
    }

    try {
      const answer = await withTimeout(
        tab.cdpSend('Runtime.evaluate', { expression: MUTATION_READ, returnByValue: true }),
        NAV_READ_TIMEOUT_MS,
        'mutations'
      )
      const value = (answer as { result?: { value?: unknown } } | undefined)?.result?.value

      return typeof value === 'number' ? value : undefined
    } catch {
      return undefined
    }
  }

  /** location/title основного мира; undefined — прочесть не удалось. */
  private async readLocation(tab: GuestTab): Promise<{ url: string; title: string } | undefined> {
    if (!tab.cdpSend || tab.dialogOpen) {
      return undefined
    }

    try {
      const read = tab.cdpSend('Runtime.evaluate', { expression: LOCATION_READ, returnByValue: true }).then(answer => {
        const value = (answer as { result?: { value?: unknown } } | undefined)?.result?.value
        const state = typeof value === 'string' ? (JSON.parse(value) as { url?: unknown; title?: unknown }) : undefined

        return state && typeof state.url === 'string' ? { url: state.url, title: String(state.title ?? '') } : undefined
      })

      const timeout = new Promise<undefined>(resolve => this.deps.setTimeout(() => resolve(undefined), NAV_READ_TIMEOUT_MS))

      return await Promise.race([read, timeout])
    } catch {
      return undefined
    }
  }

  /** Псевдо-вкладка окна-отправителя: без гостя (нет attach и событий), но с
   *  честной очередью — для гонки «действие раньше регистрации». */
  private createSenderTab(tabId: string, senderWebContentsId: number): GuestTab {
    const tab: GuestTab = {
      tabId,
      wc: null,
      cdpSend: null,
      hostWebContentsId: senderWebContentsId,
      sessionId: undefined,
      attached: false,
      attachFailed: null,
      taskMode: null,
      confirmedHosts: new Set<string>(),
      dialogOpen: null,
      console: [],
      idleReturnHandle: null,
      lastUserInputAt: 0,
      axBaseline: null,
      axRefs: null,
      networkIdleAt: 0,
      loadingSinceNav: false,
      inflight: new Map(),
      netEventAt: 0,
      owner: 'agent',
      queue: [],
      running: null,
      events: [],
      lastDeliveredSeq: 0,
      eventSeq: 0,
      unwire: []
    }

    this.tabs.set(tabId, tab)

    return tab
  }

  /** Прогон 3 Локи (П1): renderer сообщил об открывающейся вкладке — до
   *  монтажа гостя действие в ней получает «is mounting (opened N s ago)».
   *  Живёт 30 с: не зарегистрировалась — обычный «not mounted yet». */
  noteOpening(tabId: string): void {
    if (!tabId) {
      return
    }

    this.openingTabs.set(tabId, this.deps.now())
  }

  private defaultTabId(): string | undefined {
    // Today exactly one browser tab exists by design (store/preview.ts); the
    // first registered tab is it. §2.2's explicit tabId stays authoritative
    // when present. Псевдо-вкладки отправителя — не цель по умолчанию.
    // Но «первый ключ Map'ы» — не «браузерная вкладка»: html-файловые превью
    // регистрируются как гости тоже (file:<path>), а пересоздание браузерной
    // панели unregister'ит и вставляет url:browser в КОНЕЦ Map'ы — первым
    // тогда становится файловый гость, и все действия по умолчанию уходят в
    // него (#live раунд 11: elements показывал file://-полигон после
    // open_preview(https)). Браузерная поверхность (url:-синглтон) — цель
    // по умолчанию всегда; файловые гости — только когда браузера нет.
    const keys = [...this.tabs.keys()]

    return keys.find(tabId => tabId.startsWith('url:')) ?? keys.find(tabId => !tabId.startsWith('sender:'))
  }

  private drain(tab: GuestTab): void {
    if (tab.running || tab.queue.length === 0) {
      return
    }

    const entry = tab.queue.shift()

    if (!entry) {
      return
    }

    tab.running = entry
    entry.startedAt = this.deps.now()

    entry.budgetHandle = this.deps.setTimeout(() => {
      if (!entry.settled) {
        this.settle(tab, entry, {
          verdict: 'uncertain',
          error: 'timed out in main (20s); the action may have landed'
        })
      }
    }, BROWSER_HOST_ACTION_BUDGET_MS)

    // Ленивый attach (§2.3), затем фаза 2: CDP-глагол первичен за
    // engine:'auto'. Fallback на legacy-делегирование — ТОЛЬКО когда ввод
    // ещё не отправлялся (attach не вышел / CDP бросил / locate не ответил):
    // повтор уже отправленного ввода = двойное действие.
    void this.ensureAttached(tab)
      .then(async () => {
        const action = entry.payload as { engine?: string; kind?: string }
        const engine = action.engine ?? 'auto'
        const navVerb = NAV_VERBS.has(String(action.kind ?? ''))

        // Фаза 4.0 (G3): открытый JS-диалог замораживает JS — любое действие
        // зависло бы до бюджета. Отказ мгновенный, из события; авто-ответ
        // запрещён (ответ — осознанный глагол), beforeunload — решает человек.
        if (tab.dialogOpen && action.kind !== 'dialog') {
          this.settle(tab, entry, {
            cdp: {
              verdict: 'failed',
              error: `a dialog is open: "${tab.dialogOpen.message}" — answer it with the dialog verb (accept|dismiss)`
            }
          })

          return
        }

        if (tab.dialogOpen?.type === 'beforeunload' && action.kind === 'dialog') {
          this.settle(tab, entry, {
            cdp: {
              verdict: 'handoff',
              reason: 'irreversible',
              note: 'a beforeunload dialog is open — leaving the page may lose data; the user decides'
            }
          })

          return
        }

        if (tab.cdpSend && tab.wc && engine !== 'legacy' && !navVerb) {
          try {
            const verbs = new BrowserHostInput({
              send: tab.cdpSend,
              now: this.deps.now,
              sleep: (ms: number) => new Promise<void>(resolve => this.deps.setTimeout(resolve, ms)),
              // Фаза 4.0: гейт уровня 1. Эффективный режим: явное «на задачу»
              // сильнее карты сайтов; подтверждение запоминается на сайт за
              // задачу («спросить один раз» — ТЗ §2, уровень 1).
              dialogOpen: () => tab.dialogOpen,
              confirmGate: {
                modeFor: (host: string) => {
                  if (tab.taskMode) {
                    return tab.taskMode
                  }

                  const siteModes = this.deps.loadSiteModes?.() ?? {}

                  return siteModes[host] === 'auto' ? 'auto' : 'confirm'
                },
                isConfirmed: (host: string) => tab.confirmedHosts.has(host),
                markConfirmed: (host: string) => {
                  tab.confirmedHosts.add(host)
                }
              },
              // Коденрок-фидбек 20.10: буфер консоли вкладки — глагол console.
              consoleLog: () => tab.console.slice(),
              clearConsole: () => {
                tab.console = []
              },
              // Фаза 5.0: lifecycle-состояние вкладки для wait_for(idle).
              networkIdleAt: () => tab.networkIdleAt,
              pageLoading: () => tab.loadingSinceNav,
              // Фаза 5.1 (§2.5): baseline дельты живёт на вкладке —
              // «последний снимок» переживает действия и навигации.
              axBaseline: () => tab.axBaseline,
              setAxBaseline: baseline => {
                tab.axBaseline = baseline
              },
              // Рывок 5.1.1: рефы документа живут на вкладке — снимок-дельта
              // их не перенумеровывает (приёмка Локи: @e111 стал соседней ссылкой).
              axRefs: () => tab.axRefs,
              setAxRefs: ledger => {
                tab.axRefs = ledger
              },
              // Рывок 5.2, часть 2 (Б): перед инвентарём глагол ждёт, пока
              // страница отреагирует на ввод (сеть + DOM) — см. waitForSettle.
              waitForSettle: since => this.waitForSettle(tab, entry, since)
            })

            const outcome = await verbs.runVerb(action as Parameters<typeof verbs.runVerb>[0])

            // Фаза 4.1-G: чтение при чужом руле — с пометкой: агент видит
            // страницу, но ввод заблокирован (кнопка возврата — в панели).
            if (READ_ONLY_KINDS.has(String(action.kind ?? '')) && tab.owner !== 'agent') {
              outcome.note =
                (outcome.note ? outcome.note + '; ' : '') +
                'read-only: the user holds the wheel — input verbs are blocked until they hand it back'
            }

            // uncertain = глагол не дошёл до ввода — можно упасть к legacy.
            if (outcome.verdict !== 'uncertain') {
              this.settle(tab, entry, { cdp: outcome })

              return
            }
          } catch {
            // CDP-ошибка до ввода — вниз к legacy; после ввода вердикт уже
            // был бы settle'd, сюда двойное действие не попадает.
          }
        }

        if (engine === 'cdp' && !navVerb) {
          this.settle(tab, entry, {
            verdict: 'failed',
            error: 'cdp engine unavailable (' + (tab.attachFailed ?? 'debugger not attached') + ')'
          })

          return
        }

        this.deps.deliverExecute(tab.hostWebContentsId, {
          actionId: entry.actionId,
          payload: entry.payload,
          tabId: tab.tabId
        })
      })
      .catch(() => {
        if (!entry.settled) {
          this.deps.deliverExecute(tab.hostWebContentsId, {
            actionId: entry.actionId,
            payload: entry.payload,
            tabId: tab.tabId
          })
        }
      })
  }

  private async ensureAttached(tab: GuestTab): Promise<void> {
    if (!tab.wc || tab.attached || tab.attachFailed) {
      return
    }

    const dbg = tab.wc.debugger

    try {
      dbg.on('detach', (_event: unknown, reason: unknown) => {
        tab.attached = false
        tab.cdpSend = null
        tab.attachFailed = null
        this.emit(tab, 'detach', String(reason ?? ''))
      })
      dbg.on('message', (_event: unknown, method: unknown, params: unknown) => {
        if (method === 'Page.frameNavigated') {
          const frame = (params as { frame?: { parentId?: string; url?: string } } | undefined)?.frame

          if (frame && !frame.parentId) {
            this.emit(tab, 'nav', frame.url)
          }
        }

        // Фаза 4.0 (G3): JS-диалог замораживает Runtime.evaluate — очередь
        // обязана знать о нём из события, а не из зависшего вызова.
        if (method === 'Page.lifecycleEvent') {
          const name = (params as { name?: string } | undefined)?.name

          if (name === 'networkAlmostIdle' || name === 'networkIdle' || name === 'load') {
            tab.networkIdleAt = this.deps.now()
            tab.loadingSinceNav = false
          }
        } else if (method === 'Network.requestWillBeSent') {
          // Рывок 5.2, часть 2 (Б): запрос начался. Редирект того же запроса
          // присылает requestWillBeSent снова — старт не пересоздаём.
          const request = params as { requestId?: string; type?: string } | undefined

          if (request?.requestId && SETTLE_NETWORK_TYPES.has(String(request.type ?? ''))) {
            if (!tab.inflight.has(request.requestId)) {
              tab.inflight.set(request.requestId, this.deps.now())
            }

            tab.netEventAt = this.deps.now()
          }
        } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
          // Запрос реакции завершился — после него страница обычно меняется.
          const finished = (params as { requestId?: string } | undefined)?.requestId

          if (finished && tab.inflight.delete(finished)) {
            tab.netEventAt = this.deps.now()
          }
        } else if (method === 'Page.javascriptDialogOpening') {
          const dlg = params as { message?: string; type?: string } | undefined

          tab.dialogOpen = { message: String(dlg?.message ?? ''), type: String(dlg?.type ?? 'alert') }
          tab.eventSeq += 1
          tab.events.push({ seq: tab.eventSeq, kind: 'dialog', at: this.deps.now(), message: tab.dialogOpen.message })

          if (tab.events.length > EVENT_RING) {
            tab.events.splice(0, tab.events.length - EVENT_RING)
          }

          this.journal(tab, { actor: 'page', event: 'dialog_open', message: tab.dialogOpen.message })
        } else if (method === 'Page.javascriptDialogClosed') {
          tab.dialogOpen = null
          this.journal(tab, { actor: 'page', event: 'dialog_close' })
        } else if (method === 'Runtime.consoleAPICalled') {
          // Коденрок-фидбек 20.10: консоль страницы — копим в кольцо вкладки.
          const call = params as { args?: Array<{ description?: string; unserializableValue?: unknown; value?: unknown }>; type?: string } | undefined

          const text = (call?.args ?? [])
            .map(arg => {
              if (arg.value !== undefined) {
                return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value)
              }

              return arg.unserializableValue !== undefined ? String(arg.unserializableValue) : String(arg.description ?? '')
            })
            .filter(part => part.length > 0)
            .join(' ')

          if (text) {
            tab.console.push({ type: String(call?.type ?? 'log'), text })
            this.trimConsole(tab)
          }
        } else if (method === 'Runtime.exceptionThrown') {
          // Непойманные исключения — в то же кольцо с типом error.
          const exc = (params as { exceptionDetails?: { exception?: { description?: string }; text?: string } } | undefined)?.exceptionDetails
          const text = String(exc?.exception?.description ?? exc?.text ?? '').trim()

          if (text) {
            tab.console.push({ type: 'error', text })
            this.trimConsole(tab)
          }
        }
      })
      dbg.attach('1.3')

      // Electron 40: sendCommand — promise-форма, колбэк молчит (спайк 14.10)
      for (const method of BROWSER_HOST_CDP_ATTACH) {
        await withTimeout(
          dbg.sendCommand(
            method,
            method === 'Page.setLifecycleEventsEnabled'
              ? { enabled: true }
              : // Рывок 5.2, часть 2 (Б): тела ответов не нужны — только события
                // старта/завершения; буферы выключены, память страницы не растёт.
                method === 'Network.enable'
                ? { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }
                : {}
          ),
          3000,
          method
        )
      }

      tab.cdpSend = (method: string, params: Record<string, unknown> = {}) =>
        withTimeout(dbg.sendCommand(method, params), 8000, method)
      tab.attached = true
    } catch (err) {
      tab.attachFailed = String((err as Error)?.message ?? err)
    }
  }

  private trimConsole(tab: GuestTab): void {
    if (tab.console.length > CONSOLE_RING) {
      tab.console.splice(0, tab.console.length - CONSOLE_RING)
    }
  }

  // ── фаза 5.2: окно тишины руля ───────────────────────────────────────────

  /** Действие агента при руле у человека ждёт тишину (см. WHEEL_QUIET_MS).
   *  true — руль у агента, действие исполняется; false — человек активен
   *  дольше потолка. Ввод человека в ожидании продлевает тишину; ручной
   *  возврат (кнопка ↩) и idle-автовозврат тоже завершают ожидание. */
  private async waitForQuietWheel(tab: GuestTab, actionId: string): Promise<boolean> {
    const startedAt = this.deps.now()
    const deadline = startedAt + (this.deps.wheelWaitMaxMs ?? WHEEL_WAIT_MAX_MS)

    while (tab.owner === 'user') {
      const rest = (this.deps.wheelQuietMs ?? WHEEL_QUIET_MS) - (this.deps.now() - tab.lastUserInputAt)

      if (rest <= 0) {
        this.returnWheel(tab, 'quiet window')

        const waited = this.deps.now() - startedAt

        if (waited > 20) {
          this.wheelWaits.set(actionId, waited)
        }

        return true
      }

      if (this.deps.now() + rest > deadline) {
        return false
      }

      await new Promise<void>(resolve => this.deps.setTimeout(resolve, rest))
    }

    return tab.owner === 'agent'
  }

  /** Руль — агенту: событие wheel_return (увезёт ближайший ответ), журнал и
   *  мгновенный push в окну (плашка и кнопка ↩ гаснут). */
  private returnWheel(tab: GuestTab, journalMessage: string): void {
    this.cancelWheelIdleReturn(tab)
    tab.owner = 'agent'
    tab.eventSeq += 1
    tab.events.push({
      seq: tab.eventSeq,
      kind: 'wheel_return',
      at: this.deps.now(),
      message: `${journalMessage} — the wheel is back with the agent`
    })

    if (tab.events.length > EVENT_RING) {
      tab.events.splice(0, tab.events.length - EVENT_RING)
    }

    this.journal(tab, { actor: 'system', event: 'owner', from: 'user', to: 'agent', message: journalMessage })
    this.announceOwner(tab, 'user', { auto: true })
  }

  // ── фаза 4.2: автовозврат руля по бездействию ───────────────────────────

  /** Перезапустить окно бездействия: каждый клик/клавиша человека продлевает
   *  руль (активная работа не отпускает его); тишина дольше окна — руль
   *  возвращается агенту сам, с журналом, событием и push в окно. */
  private armWheelIdleReturn(tab: GuestTab): void {
    this.cancelWheelIdleReturn(tab)

    tab.idleReturnHandle = this.deps.setTimeout(() => {
      tab.idleReturnHandle = null

      // Человек мог вернуться рукой (кнопка/ввод) между планированием и
      // выстрелом — тогда тишины нет и руль остаётся ему.
      if (tab.owner === 'user') {
        this.returnWheel(tab, 'idle auto-return')
      }
    }, this.deps.wheelIdleReturnMs ?? WHEEL_IDLE_RETURN_MS)
  }

  private cancelWheelIdleReturn(tab: GuestTab): void {
    if (tab.idleReturnHandle !== null && tab.idleReturnHandle !== undefined) {
      this.deps.clearTimeout(tab.idleReturnHandle)
    }

    tab.idleReturnHandle = null
  }

  /** Фаза 4.2: push в окно-хост — плашка в чате и кнопка ↩ в баре живут
   *  без поллинга. Сбой доставки не трогает состояние (поллинг страхует). */
  private announceOwner(tab: GuestTab, from: string, opts: { auto?: boolean }): void {
    try {
      this.deps.notifyOwnerChange?.(tab.hostWebContentsId, {
        auto: opts.auto,
        from,
        owner: tab.owner,
        tabId: tab.tabId
      })
    } catch {
      // Окно могло умереть — молча: поллинг в preview-pane додогонит.
    }
  }

  /** Одна запись двустороннего журнала (фаза 4.1-D): агент/человек/система/
   *  страница на общей шкале. Сбой журнала НЕ ломает действие. */
  private journal(
    tab: GuestTab,
    entry: Omit<BrowserActionLogEntry, 'at' | 'tabId'> & { actor: BrowserJournalActor }
  ): void {
    if (!this.deps.appendJournal) {
      return
    }

    try {
      this.deps.appendJournal({ at: this.deps.now(), tabId: tab.tabId, ...entry })
    } catch {
      // Журнал не должен ломать действие.
    }
  }

  private settle(
    tab: GuestTab,
    entry: QueueEntry,
    outcome: { engine: Record<string, unknown> } | { cdp: CdpVerbOutcome } | { error: string; verdict: 'failed' | 'uncertain' }
  ): void {
    if (entry.settled) {
      return
    }

    entry.settled = true

    if (entry.budgetHandle) {
      this.deps.clearTimeout(entry.budgetHandle)
    }

    if (tab.running === entry) {
      tab.running = null
    }

    const wrapped =
      'cdp' in outcome
        ? this.wrapCdp(this.collectEvents(tab), entry.actionId, tab, outcome.cdp)
        : this.wrapLegacy(this.collectEvents(tab), entry.actionId, tab, outcome)

    // Фаза 5.2: действие прождало руку человека — модель видит паузу.
    const wheelWait = this.wheelWaits.get(entry.actionId)

    if (wheelWait) {
      this.wheelWaits.delete(entry.actionId)
      wrapped.note = [wrapped.note, `waited ${wheelWait} ms for the user's hands to rest — the wheel is back with the agent`]
        .filter(Boolean)
        .join('; ')
    }

    this.results.set(entry.actionId, wrapped)

    // Журнал (фаза 4.0): все действия агента, не только guarded — из него
    // растёт и аудит, и сводка качества.
    this.journal(tab, {
      actor: 'agent',
      actionId: entry.actionId,
      kind: String(entry.payload.kind ?? ''),
      verdict: wrapped.verdict,
      path: wrapped.path,
      reason: typeof wrapped.reason === 'string' ? wrapped.reason : undefined,
      url: [...tab.events].reverse().find(e => e.url)?.url,
      error: typeof wrapped.error === 'string' ? wrapped.error : undefined
    })

    entry.resolve(wrapped)
    this.drain(tab)
  }

  /** v2-ответ CDP-глагола (§3.3): path 'cdp', success из verdict. Поля
   *  глагола пишутся только когда определены — инвентарь в result несёт
   *  собственный note (непаркованные рефы), безусловный undefined затирал бы его.
   *  handoff (фаза 4.0) — не успех и не ошибка: подготовлено, человек
   *  фиксирует; reason обязателен. */
  private wrapCdp(
    events: BrowserHostEvent[],
    actionId: string,
    tab: GuestTab | null,
    outcome: CdpVerbOutcome
  ): BrowserHostActResult {
    return {
      ...(outcome.result ?? {}),
      v: 2,
      actionId,
      verdict: outcome.verdict,
      path: 'cdp',
      success: outcome.verdict === 'done',
      // Фаза 5.0 (§2.4): снимок/клик по ещё едущему SPA — модель должна
      // знать, что надо подождать, а не перечитывать пустое состояние.
      ...(tab?.loadingSinceNav ? { still_loading: true } : {}),
      ...(outcome.acted !== undefined ? { acted: outcome.acted } : {}),
      ...(outcome.note !== undefined ? { note: outcome.note } : {}),
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      events_since_last: events
    }
  }

  /** v2-ответ поверх результата движка (§3.3): verdict + computed success. */
  private wrapLegacy(
    events: BrowserHostEvent[],
    actionId: string,
    tab: GuestTab | null,
    outcome: { engine: Record<string, unknown> } | { error: string; verdict: BrowserHostVerdict }
  ): BrowserHostActResult {
    let verdict: BrowserHostVerdict
    let engine: Record<string, unknown> = {}

    if ('engine' in outcome) {
      engine = outcome.engine
      const note = String(engine.note ?? '')
      // NAVIGATED — маркер движка «страница ушла на другой документ» (раунд 2)
      verdict = engine.success ? (note.includes('navigating') ? 'navigated' : 'done') : 'failed'
    } else {
      verdict = outcome.verdict
      engine.error = outcome.error
    }

    const result: BrowserHostActResult = {
      ...engine,
      v: 2,
      actionId,
      verdict,
      path: 'legacy-engine',
      success: verdict === 'done' || verdict === 'navigated',
      events_since_last: events
    }

    if (tab?.attachFailed && !result.note) {
      result.note = `CDP attach unavailable (${tab.attachFailed}) — legacy engine only.`
    }

    return result
  }

  private collectEvents(tab: GuestTab): BrowserHostEvent[] {
    const fresh = tab.events.filter(e => e.seq > tab.lastDeliveredSeq)

    if (tab.events.length) {
      tab.lastDeliveredSeq = tab.events[tab.events.length - 1].seq
    }

    return fresh.slice(-EVENTS_IN_RESPONSE)
  }

  private emit: EmitEvents = (tab, kind, url) => {
    // did-navigate (wc) и Page.frameNavigated (CDP) сообщают об одной и той
    // же навигации — глотаем дубль в коротком окне.
    const last = tab.events.at(-1)

    if (last && last.kind === kind && last.url === url && this.deps.now() - last.at < 100) {
      return
    }

    // Фаза 5.0: навигация начинается — almostIdle сбросит, когда SPA доехал.
    if (kind === 'nav') {
      tab.loadingSinceNav = true
      // Рывок 5.1.1: это другой документ — рефы и база дельты прежнего не
      // имеют силы: первый снимок нового документа полный, номера с начала.
      // (did-navigate / Page.frameNavigated не приходят на same-document
      // навигации — якорь и pushState дельту не рвут.)
      tab.axBaseline = null
      tab.axRefs = null
    }

    tab.eventSeq += 1
    tab.events.push({ seq: tab.eventSeq, kind, at: this.deps.now(), url })

    if (tab.events.length > EVENT_RING) {
      tab.events.splice(0, tab.events.length - EVENT_RING)
    }

    // Журнал (4.1-D): навигации/попапы — актёр «страница» (кто инициировал
    // — человек кликом или агент действием — видно по соседним записям
    // агента на той же шкале).
    if (kind === 'nav' || kind === 'popup' || kind === 'crash' || kind === 'detach') {
      this.journal(tab, {
        actor: kind === 'crash' || kind === 'detach' ? 'system' : 'page',
        event: kind as BrowserJournalEvent,
        url
      })
    }
  }

  private wireGuestEvents(tab: GuestTab): void {
    const onNav = (...args: unknown[]) => {
      const url = args[1] as string | undefined

      if (typeof url === 'string') {
        this.emit(tab, 'nav', url)
      }
    }

    const onCrash = () => this.emit(tab, 'crash')
    const onDestroyed = () => this.unregister(tab.tabId)

    tab.wc.on('did-navigate', onNav)
    tab.wc.on('render-process-gone', onCrash)
    tab.wc.on('destroyed', onDestroyed)

    // Фаза 4.0 (D): доверенный ввод человека вне окна агентского ввода.
    // Клик/клавиша в госте, когда НИ ОДНО действие агента не работает —
    // человек взял руль: вкладка переходит ему, следующее действие агента
    // получает честный отказ «user took the wheel» + событие takeover.
    // Свою CDP-мышь не путаем с человеком: её эхо приходит только пока
    // tab.running (см. TAKEOVER_INPUT_TYPES выше).
    tab.wc.on('input-event', (...args: unknown[]) => {
      const input = args[1] as { type?: unknown } | undefined

      if (!input || !TAKEOVER_INPUT_TYPES.has(String(input.type))) {
        return
      }

      // Окно агентского ввода: любое действие в полёте — ввод может быть
      // эхом нашего же CDP-диспатча. Человек в этот момент неотличим — и это
      // честно: кликать одновременно с агентом и есть двоевластие.
      if (tab.running) {
        return
      }

      tab.lastUserInputAt = this.deps.now()

      if (tab.owner !== 'user') {
        tab.owner = 'user'
        tab.eventSeq += 1
        tab.events.push({
          seq: tab.eventSeq,
          kind: 'takeover',
          at: this.deps.now(),
          message: 'trusted user input outside an agent action — the user is driving this tab'
        })

        if (tab.events.length > EVENT_RING) {
          tab.events.splice(0, tab.events.length - EVENT_RING)
        }

        // Журнал (4.1-D): человек взял руль — какая клавиша/клик, где.
        this.journal(tab, {
          actor: 'user',
          event: 'takeover',
          input: String(input.type ?? ''),
          url: [...tab.events].reverse().find(e => e.url)?.url
        })

        // Фаза 4.2: мгновенный push окну (плашка в чате) + окно бездействия.
        this.announceOwner(tab, 'agent', {})
        this.armWheelIdleReturn(tab)
      } else {
        // Фаза 4.2: человек за рулём работает — каждый ввод продлевает окно
        // автовозврата (тишиной руль не удержать, активной работой — можно).
        this.armWheelIdleReturn(tab)
      }
    })

    // §2.6, одна вкладка: window.open / target=_blank не должны теряться
    // молча — webview их блокирует без обработчика, и карточки товаров
    // (Ozon, WB, Avito) перестают открываться вовсе. Открываем ТАМ ЖЕ и
    // сообщаем событием popup — агент узнаёт о редиректе из факта.
    tab.wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) {
        // Фаза 4.0 (G4, ТЗ §2.1-4): запрет утечки через URL. Переход на
        // ЧУЖОЙ домен с длинным query (данные в адресе — основной канал
        // эксфильтрации со страницы) не исполняем: событие popup агент
        // получает, навигация — нет. Тот же хост — легальная навигация.
        if (crossHostWithLongQuery(tab, url)) {
          this.emit(tab, 'popup', url)

          return { action: 'deny' }
        }

        this.emit(tab, 'popup', url)
        void tab.wc?.loadURL(url).catch(() => {
          // Навигация могла проиграть гонку с закрытием вкладки — событие
          // popup уже рассказал агенту, куда хотели уйти.
        })
      }

      return { action: 'deny' }
    })
    tab.unwire.push(() => {
      /* Electron WebContents#removeListener нет в минимальном интерфейсе —
         записи короткоживущие (гость умирает вместе с панелью), утечек нет. */
    })
  }
}

/** Фаза 4.0 (G4): цель перехода — другой домен, и в query данные
 *  (> URL_EXFIL_QUERY_LIMIT символов)? Тогда это канал утечки: страница
 *  пытается унести прочитанное в чужой домен. Чистая — юнит-тестируется. */
export const URL_EXFIL_QUERY_LIMIT = 200

export function crossHostWithLongQuery(tab: { events: BrowserHostEvent[] }, targetUrl: string): boolean {
  const lastUrl = [...tab.events].reverse().find(e => e.url)?.url

  if (!lastUrl) {
    return false
  }

  try {
    const from = new URL(lastUrl)
    const to = new URL(targetUrl)

    return from.host !== to.host && to.search.length > URL_EXFIL_QUERY_LIMIT
  } catch {
    return false
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let settled = false

  return Promise.race([
    promise,
    sleep(ms).then(() => {
      if (!settled) {
        throw new Error(`CDP timeout ${label}`)
      }

      return undefined as unknown as T
    })
  ]).finally(() => {
    settled = true
  })
}
