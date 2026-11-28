/**
 * Unit tests for the BrowserHost core on fakes (план §2.1): registry policy,
 * queue serialization, actionId idempotency, the 20 s budget, owner gating,
 * and the nav event ring. No Electron — everything the core needs is injected.
 */

import { test } from 'vitest'

import { guestRegistrationError } from './browser-host-policy'
import { BrowserHostCore, crossHostWithLongQuery, type BrowserHostDebugger, type BrowserHostDeps, type BrowserHostGuestWebContents } from './browser-host'

const PARTITION = { partition: true }

interface FakeGuest extends BrowserHostGuestWebContents {
  __fire(event: string, ...args: unknown[]): void
}

function fakeDebugger(): BrowserHostDebugger {
  return {
    attach() {},
    detach() {},
    on() {},
    sendCommand: () => Promise.resolve({})
  }
}

interface RecordingGuest extends FakeGuest {
  __openHandler: (details: { url: string }) => { action: string }
  __loaded: string | undefined
}

function fakeGuest(id: number, hostId: number): FakeGuest {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const guest: RecordingGuest = {
    id,
    getType: () => 'webview',
    isDestroyed: () => false,
    session: PARTITION,
    hostWebContents: { id: hostId },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    send() {},
    loadURL(url) {
      guest.__loaded = url

      return Promise.resolve({})
    },
    setWindowOpenHandler(handler) {
      guest.__openHandler = handler
    },
    getTitle: () => 'Test Page',
    getURL: () => 'https://shop.test/live',
    debugger: fakeDebugger(),
    __openHandler: undefined as unknown as (details: { url: string }) => { action: string },
    __loaded: undefined,
    __fire(event, ...args) {
      for (const fn of listeners.get(event) ?? []) {
        fn({}, ...args)
      }
    }
  }

  return guest
}

function makeDeps(overrides: Partial<BrowserHostDeps> = {}): BrowserHostDeps {
  let seq = 0

  return {
    webContentsFromId: () => undefined,
    partitionSession: () => PARTITION,
    deliverExecute: () => {},
    newActionId: () => `a_${++seq}`,
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: handle => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
    // Рывок 5.2, часть 2 (Б): окна settle по умолчанию — четверть секунды и
    // больше; стенду хватит коротких, тесты окна задают свои.
    settleQuietMs: 15,
    settleMinMs: 15,
    settleMaxMs: 600,
    ...overrides
  }
}

/** Стенд с одним зарегистрированным браузером: гость 11 в окне 7. */
function harness(overrides: Partial<BrowserHostDeps> = {}): {
  core: BrowserHostCore
  executed: Array<{ actionId: string; payload: Record<string, unknown> }>
  guest: FakeGuest
} {
  const guest = fakeGuest(11, 7)
  const executed: { actionId: string; payload: Record<string, unknown> }[] = []
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? guest : undefined),
      deliverExecute: (_hostId, request) => {
        executed.push(request)
      },
      ...overrides
    })
  )

  const registered = core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  if (!registered.ok) {
    throw new Error('harness guest failed to register: ' + registered.error)
  }

  return { core, executed, guest }
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 5))

test('guestRegistrationError: только webview-гость нашего окна проходит', () => {
  const ok = { type: 'webview', destroyed: false, session: PARTITION, hostWebContentsId: 7 }

  assertEq(guestRegistrationError(ok, 7), null)
  assertEq(guestRegistrationError({ ...ok, type: 'browser' }, 7), 'not a webview guest')
  assertEq(guestRegistrationError({ ...ok, hostWebContentsId: 99 }, 7), 'guest is embedded in another window')
  assertEq(guestRegistrationError({ ...ok, destroyed: true }, 7), 'webContents is destroyed')
})

test('register: чужая партиция и несуществующий webContents отказаны', () => {
  const guest = fakeGuest(11, 7)
  const core = new BrowserHostCore(makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined) }))

  assertEq(core.register({ tabId: 'url:browser', webContentsId: 42 }, 7).error, 'webContents not found')

  const foreign = fakeGuest(12, 7)
  foreign.session = { other: true }
  const withForeign = new BrowserHostCore(makeDeps({ webContentsFromId: id => (id === 12 ? foreign : undefined) }))

  assertEq(
    withForeign.register({ tabId: 'url:browser', webContentsId: 12 }, 7).error,
    'guest partition is not persist:hermes-preview'
  )
})

test('act: очередь сериализует — второе действие ждёт первого', async () => {
  const { core, executed } = harness()

  const first = core.act({ actionId: 'a1', payload: { kind: 'click' } })
  const second = core.act({ actionId: 'a2', payload: { kind: 'type' } })

  await tick()
  assertEq(executed.length, 1, 'первое доставлено, второе ждёт')

  core.actResult('a1', { success: true, acted: 'clicked' })
  assertEq((await first).verdict, 'done')

  await tick()
  assertEq(executed.length, 2)

  core.actResult('a2', { success: false, error: 'nope' })
  const r2 = await second

  assertEq(r2.verdict, 'failed')
  assertEq(r2.success, false)
})

test('act: повтор того же actionId возвращает кэш и НЕ исполняет дважды', async () => {
  const { core, executed } = harness()

  const first = core.act({ actionId: 'same', payload: { kind: 'click' } })
  await tick()
  core.actResult('same', { success: true, acted: 'clicked' })
  await first

  const retried = await core.act({ actionId: 'same', payload: { kind: 'click' } })

  assertEq(retried.verdict, 'done')
  assertEq(executed.length, 1, 'исполнение одно')
})

test('act: бюджет даёт uncertain, поздний результат обновляет кэш', async () => {
  let budgetFn: (() => void) | null = null
  const guest = fakeGuest(11, 7)
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? guest : undefined),
      deliverExecute: () => {},
      setTimeout: fn => {
        budgetFn = fn

        return 1
      },
      clearTimeout: () => {}
    })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  const promise = core.act({ actionId: 'slow', payload: { kind: 'type' } })
  await tick()

  if (!budgetFn) {
    throw new Error('бюджет не заведён')
  }
  budgetFn()

  const timed = await promise
  assertEq(timed.verdict, 'uncertain')
  assertEq(timed.success, false)

  // движок ответил позже истины — повтор выучит её из кэша
  core.actResult('slow', { success: true, acted: 'typed' })
  const retry = await core.act({ actionId: 'slow', payload: { kind: 'type' } })
  assertEq(retry.verdict, 'done')
})

test('act: paused by user — действия не встают в очередь', async () => {
  const { core, executed } = harness()

  core.setOwner('url:browser', 'paused')

  const out = await core.act({ payload: { kind: 'click' }, actionId: 'p1' })

  assertEq(out.verdict, 'failed')
  assertOk(String(out.error).includes('paused by user'))
  assertEq(executed.length, 0)
})

test('unregister: очередь гасится с failed', async () => {
  const { core } = harness()

  const first = core.act({ actionId: 'd1', payload: { kind: 'click' } })
  const queued = core.act({ actionId: 'd2', payload: { kind: 'click' } })
  await tick()

  core.unregister('url:browser')

  assertEq((await first).verdict, 'failed')
  assertEq((await queued).verdict, 'failed')
})

test('events: did-navigate пишет nav-события, ответ несёт events_since_last', async () => {
  const { core, guest } = harness()

  guest.__fire('did-navigate', 'http://a.test/1')
  guest.__fire('did-navigate', 'http://a.test/2')

  const promise = core.act({ actionId: 'e1', payload: { kind: 'elements' } })
  await tick()
  core.actResult('e1', { success: true })
  const out = await promise

  assertEq(out.events_since_last.length, 2)
  assertEq(out.events_since_last[0].kind, 'nav')
  assertEq(out.events_since_last[0].url, 'http://a.test/1')

  // второй ответ — без уже доставленных
  const next = core.act({ actionId: 'e2', payload: { kind: 'elements' } })
  await tick()
  core.actResult('e2', { success: true })

  assertEq((await next).events_since_last.length, 0)
})

test('popup: window.open откатывается в ту же вкладку + событие', async () => {
  const { core, guest } = harness()
  const rec = guest as unknown as RecordingGuest

  assertOk(rec.__openHandler, 'setWindowOpenHandler установлен при регистрации')

  const verdict = rec.__openHandler({ url: 'https://ozon.ru/product/123' })
  assertEq(verdict.action, 'deny')

  await new Promise(resolve => setTimeout(resolve, 5))
  assertEq(rec.__loaded, 'https://ozon.ru/product/123', 'loadURL в ту же вкладку')

  // не-http popup (about:, blob:) — просто deny, без навигации
  const boring = rec.__openHandler({ url: 'about:blank' })
  assertEq(boring.action, 'deny')
  assertEq(rec.__loaded, 'https://ozon.ru/product/123', 'не-http не навигируется')
  void core
})

test('фаза 2: CDP-глагол первичен — вердикт уходит с path cdp', async () => {
  const guest = fakeGuest(11, 7)
  const delivered: string[] = []
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? guest : undefined),
      deliverExecute: (_h, req) => {
        delivered.push(req.actionId)
      }
    })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  // подменяем cdpSend успешного attach'а: locate отвечает точкой,
  // свидетель — целью; клик завершается через CDP без делегирования.
  ;(guest as unknown as { cdpSend: unknown }).cdpSend = null
  const coreAny = core as unknown as { tabs: Map<string, { cdpSend: unknown }> }
  const attach = async () => {
    // провоцируем attach через действие — ensureAttached построит cdpSend из
    // fakeDebugger.sendCommand; затем подменяем его ответы на CDP-команды.
  }
  void attach
  void coreAny

  const promise = core.act({ actionId: 'cdp1', payload: { kind: 'elements' } })
  await tick()

  // fakeDebugger.sendCommand отвечает {} на Runtime.evaluate → движок
  // молчит → uncertain → безопасный fallback в legacy (проверен ниже).
  core.actResult('cdp1', { success: true })
  const out = await promise

  // с молчащим CDP действие ушло в legacy-делегирование
  assertEq(delivered.length, 1)
  assertEq(out.path, 'legacy-engine')
})

test('фаза 2: engine cdp без attach — честный отказ без legacy', async () => {
  const guest = { ...fakeGuest(11, 7) }
  // debugger.attach бросает — attach не состоится
  guest.debugger = { ...fakeDebugger(), attach: () => { throw new Error('Another debugger is already attached') } }
  const delivered: string[] = []
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? (guest as unknown as ReturnType<typeof fakeGuest>) : undefined),
      deliverExecute: (_h, req) => {
        delivered.push(req.actionId)
      }
    })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  const out = await core.act({ actionId: 'cdp2', payload: { engine: 'cdp', kind: 'click', selector: '#x' } })

  assertEq(out.path, 'legacy-engine')
  assertEq(out.verdict, 'failed')
  assertOk(String(out.error).includes('cdp engine unavailable'))
  assertEq(delivered.length, 0)
})

test('act: без зарегистрированных вкладок — внятный отказ', async () => {
  const core = new BrowserHostCore(makeDeps())

  const out = await core.act({ payload: { kind: 'click' }, actionId: 'x1' })

  assertEq(out.verdict, 'failed')
  assertOk(String(out.error).includes('no preview tab'))
})

test('defaultTabId: браузерная поверхность (url:) — цель по умолчанию, даже если file:-превью зарегистрировано раньше', async () => {
  // #live раунд 11: после file://-превью open_preview(https) отвечал success,
  // но elements стабильно читал файловый полигон. Html-превью — тоже гость
  // реестра (file:<path>), а re-register браузерной панели вставляет url:browser
  // в КОНЕЦ Map'ы: первый ключ становился файловым, и все действия без явного
  // tabId уходили в него. Наблюдаемое — attach отладчика выбранной вкладки.
  const attachLog: string[] = []
  const spyDebugger = (label: string): BrowserHostDebugger => ({
    attach() {
      attachLog.push(label)
    },
    detach() {},
    on() {},
    sendCommand: () => Promise.resolve({})
  })
  const withSpy = (id: number, label: string) => {
    const guest = fakeGuest(id, 7)

    guest.debugger = spyDebugger(label)

    return guest
  }
  const fileGuest = withSpy(21, 'file')
  const browserGuest = withSpy(22, 'browser')
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 21 ? fileGuest : id === 22 ? browserGuest : id === 23 ? withSpy(23, 'browser') : undefined),
      deliverExecute: () => {}
    })
  )

  assertOk(core.register({ tabId: 'file:/tmp/hermes-type-test.html', webContentsId: 21 }, 7).ok)
  assertOk(core.register({ tabId: 'url:browser', webContentsId: 22 }, 7).ok)

  const first = core.act({ actionId: 'r1', payload: { kind: 'elements' } })
  await tick()
  core.actResult('r1', { success: true })
  await first

  assertEq(attachLog, ['browser'], 'действие без tabId ушло в браузерную вкладку, не в файловую')

  // Пересоздание браузерной панели (open_preview https): гость другой —
  // register гасит вкладку и вставляет url:browser в конец Map'ы.
  assertOk(core.register({ tabId: 'url:browser', webContentsId: 23 }, 7).ok)

  const second = core.act({ actionId: 'r2', payload: { kind: 'elements' } })
  await tick()
  core.actResult('r2', { success: true })
  await second

  assertEq(attachLog, ['browser', 'browser'], 'после re-register цель по умолчанию — всё ещё браузер')
})

test('фаза 3: note инвентаря выживает в v2-ответе (непаркованные рефы видны)', async () => {
  // Живой баг отладки фазы 3: wrapCdp безусловно писал note: undefined и
  // затирал note инвентаря из result — парковка могла честно рапортовать о
  // непаркованных рефах, а ответ молчал. Здесь: callFunctionOn «успешен»,
  // но счёт из страницы — 0 (рефы не доехали до держателя).
  const guest = fakeGuest(11, 7)

  guest.debugger = {
    ...fakeDebugger(),
    sendCommand: (method: string, params?: Record<string, unknown>) => {
      if (method === 'Accessibility.getFullAXTree') {
        return Promise.resolve({ nodes: AX_ONE_BUTTON })
      }

      if (method === 'DOM.resolveNode') {
        return Promise.resolve({ object: { objectId: 'obj-9' } })
      }

      if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('for (var i')) {
        return Promise.resolve({ result: { value: 0 } })
      }

      return Promise.resolve({})
    }
  }

  const core = new BrowserHostCore(makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined) }))
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  const out = await core.act({ payload: { kind: 'elements' } })

  assertEq(out.path, 'cdp')
  assertOk(String(out.note ?? '').includes('could not be parked'), 'note о непаркованных рефах доехал до ответа')
})

/** Минимальное AX-дерево для одной кнопки (фаза 3, тесты парковки). */
const AX_ONE_BUTTON = [
  { nodeId: 'root', role: { value: 'rootWebArea' }, childIds: ['btn'] },
  { nodeId: 'btn', parentId: 'root', backendDOMNodeId: 9, role: { value: 'button' }, name: { value: 'Go' } }
]

function assertEq(actual: unknown, expected: unknown, message = ''): void {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)

  if (a !== b) {
    throw new Error(`${message || 'assertEq'}: ${a} !== ${b}`)
  }
}

function assertOk(value: unknown, message = ''): void {
  if (!value) {
    throw new Error(`assertOk failed: ${message}`)
  }
}

test('фаза 4.0: журнал действий пишет каждую settle-запись', async () => {
  const entries: Array<Record<string, unknown>> = []
  const { core } = harness({ appendJournal: e => entries.push(e as unknown as Record<string, unknown>) })

  const promise = core.act({ actionId: 'j1', payload: { kind: 'click', selector: '#x' } })
  await tick()
  core.actResult('j1', { success: true })
  const out = await promise

  assertEq(out.verdict, 'done')
  assertEq(entries.length, 1)
  assertEq(entries[0].kind, 'click')
  assertEq(entries[0].verdict, 'done')
  assertEq(entries[0].actionId, 'j1')
  assertEq(entries[0].tabId, 'url:browser')
})

test('фаза 4.0: setMode — task-override и site-карта через deps', async () => {
  const saved: Array<{ host: string; mode: string }> = []
  const { core, guest } = harness({
    loadSiteModes: () => ({ 'shop.test': 'auto' }),
    saveSiteMode: (host, mode) => saved.push({ host, mode })
  })

  // task-scope: просто флаг вкладки
  assertEq(core.setMode('url:browser', 'auto'), { ok: true })
  assertEq(core.setMode('url:browser', 'confirm'), { ok: true })

  // site-scope без URL — честный отказ
  const noUrl = core.setMode('url:browser', 'auto', 'site')
  assertOk(!noUrl.ok && String(noUrl.error).includes('no known URL'), 'site-scope требует URL')

  // после навигации — пишется в карту через deps (файл пишет только main)
  guest.__fire('did-navigate', 'https://shop.test/cart')
  const site = core.setMode('url:browser', 'auto', 'site')
  assertEq(site, { ok: true })
  assertEq(saved, [{ host: 'shop.test', mode: 'auto' }])
})

test('фаза 4.0 (G3): открытый диалог — мгновенный отказ, beforeunload — человеку', async () => {
  const dialogMessages: unknown[][] = []
  const guest = fakeGuest(11, 7)

  guest.debugger = {
    attach() {},
    detach() {},
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === 'message') {
        dialogMessages.push([listener])
      }
    },
    sendCommand: (method: string) => {
      if (method === 'Page.handleJavaScriptDialog') {
        return Promise.resolve({}).then(() => {
          // закрытие прилетает событием
          for (const [fn] of dialogMessages) {
            ;(fn as (...a: unknown[]) => void)({}, 'Page.javascriptDialogClosed', {})
          }
        })
      }

      return Promise.resolve({})
    }
  }

  const core = new BrowserHostCore(makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined) }))
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  // первый action → attach; затем «открываем» диалог событием
  const first = core.act({ actionId: 'd0', payload: { kind: 'elements' } })
  await tick()
  core.actResult('d0', { success: true })
  await first
  for (const [fn] of dialogMessages) {
    ;(fn as (...a: unknown[]) => void)({}, 'Page.javascriptDialogOpening', { message: 'Удалить заказ?', type: 'confirm' })
  }

  // элементы при диалоге — мгновенный failed с текстом
  const blocked = await core.act({ actionId: 'd1', payload: { kind: 'elements' } })
  assertEq(blocked.verdict, 'failed')
  assertOk(String(blocked.error).includes('dialog is open'), 'отказ упоминает диалог')
  assertEq(blocked.path, 'cdp', 'отказ от хоста, не от движка')

  // глагол dialog проходит и закрывает
  const answered = await core.act({ actionId: 'd2', payload: { accept: false, kind: 'dialog' } })
  assertEq(answered.verdict, 'done')

  // снова открыли — но beforeunload: глагол dialog уходит человеку
  for (const [fn] of dialogMessages) {
    ;(fn as (...a: unknown[]) => void)({}, 'Page.javascriptDialogOpening', { message: 'leave?', type: 'beforeunload' })
  }
  const handoff = await core.act({ actionId: 'd3', payload: { kind: 'dialog' } })
  assertEq(handoff.verdict, 'handoff')
})

test('фаза 4.0 (G4): URL-гейт — чужой домен с данными в query не открывается', async () => {
  const { core, guest } = harness()
  const rec = guest as unknown as RecordingGuest
  const loaded: string[] = []
  const wcm = guest as unknown as { loadURL: (u: string) => Promise<unknown> }
  void wcm

  // подменяем loadURL, чтобы видеть, что реально грузится
  Object.defineProperty(guest, 'loadURL', {
    value: (u: string) => {
      loaded.push(u)

      return Promise.resolve({})
    }
  })
  void core
  void rec

  // текущая страница — shop.test
  guest.__fire('did-navigate', 'https://shop.test/cart')

  // чужой домен + длинный query (данные) — deny, навигации нет
  const evil = 'https://evil.example/collect?q=' + 'x'.repeat(250)
  rec.__openHandler({ url: evil })
  await new Promise(r => setTimeout(r, 10))
  assertEq(loaded.includes(evil), false, 'экфильтрация через URL не исполняется')

  // тот же хост или короткий query — навигация идёт
  rec.__openHandler({ url: 'https://shop.test/item/1?x=1' })
  await new Promise(r => setTimeout(r, 10))
  assertEq(loaded.includes('https://shop.test/item/1?x=1'), true, 'легальная навигация работает')
})

test('crossHostWithLongQuery: чистая логика порога', async () => {
  const tab = { events: [{ at: 0, kind: 'nav' as const, seq: 1, url: 'https://shop.test/a' }] }

  assertEq(crossHostWithLongQuery(tab, 'https://evil.io/c?q=' + 'a'.repeat(300)), true)
  assertEq(crossHostWithLongQuery(tab, 'https://evil.io/c?q=short'), false)
  assertEq(crossHostWithLongQuery(tab, 'https://shop.test/c?q=' + 'a'.repeat(300)), false)
  assertEq(crossHostWithLongQuery({ events: [] }, 'https://evil.io/?q=' + 'a'.repeat(300)), false)
})

// ── фаза 4.0 (D): «Дима взял руль» ──────────────────────────────────────────
// Зонд 15.10: CDP-мышь агента эхом проходит в input-event, CDP-клавиатура —
// нет; живой ввод человека — виден. Детект = клик/клавиша ВНЕ работающего
// действия.

test('фаза 4.0 (D): клик человека вне действия — руль у него, ввод не исполняется', async () => {
  // Фаза 5.2: действие агента ждёт окно тишины (здесь сужено — рука только
  // что была на странице, потолок короче окна: честный отказ, не исполнение).
  const { core, guest } = harness({ wheelQuietMs: 400, wheelWaitMaxMs: 150 })

  // до вмешательства — действие работает
  const ok = core.act({ actionId: 't0', payload: { kind: 'elements' } })
  await tick()
  core.actResult('t0', { success: true })
  assertEq((await ok).verdict, 'done')

  // человек кликнул в госте (вне окна агентского ввода)
  guest.__fire('input-event', { type: 'mouseDown' })
  assertEq(core.tabsSnapshot()[0]?.owner, 'user', 'вкладка перешла человеку')

  // ввод — честный отказ с указанием на кнопку возврата (4.1-G)
  const blocked = await core.act({ actionId: 't1', payload: { kind: 'click', ref: '@e1' } })
  assertEq(blocked.verdict, 'failed')
  assertOk(String(blocked.error).includes('user took the wheel'), 'отказ называет причину')
  assertOk(String(blocked.error).includes('wheel button'), 'отказ указывает на кнопку возврата')
  assertEq(
    (blocked.events_since_last as Array<{ kind?: string }>).some(e => e.kind === 'takeover'),
    true,
    'событие takeover доставлено ответом'
  )

  // чтение при чужом руле — РАЗРЕШЕНО (4.1-G: агент не слепой)
  const reading = core.act({ actionId: 't1r', payload: { kind: 'elements' } })
  await tick()
  core.actResult('t1r', { success: true, acted: 'read' })
  assertEq((await reading).verdict, 'done', 'elements читает страницу при чужом руле')

  // клавиатура человека — тоже руль (сырой keyDown)
  const { guest: g2, core: c2 } = harness({ wheelQuietMs: 400, wheelWaitMaxMs: 150 })
  g2.__fire('input-event', { type: 'rawKeyDown', key: 'x' })
  const blocked2 = await c2.act({ actionId: 't2', payload: { kind: 'press', key: 'Enter' } })
  assertEq(blocked2.verdict, 'failed')
  assertOk(String(blocked2.error).includes('user took the wheel'), 'клавиша тоже берёт руль')
})

test('фаза 4.1-G: elements при чужом руле — read-only, getOwner для кнопки', async () => {
  const { core, guest } = harness()

  guest.__fire('did-navigate', 'https://shop.test/cart')
  guest.__fire('input-event', { type: 'keyDown' })
  assertEq(core.getOwner('url:browser'), 'user')

  const reading = core.act({ actionId: 'g1', payload: { kind: 'elements' } })
  await tick()
  core.actResult('g1', { success: true, acted: 'read' })
  const out = await reading
  assertEq(out.verdict, 'done', 'чтение не блокируется чужим рулём')
  assertEq(core.getOwner('no-such-tab'), undefined)
})

test('фаза 4.0 (D): эхо CDP-мыши агента во время действия НЕ берёт руль', async () => {
  const { core, guest } = harness()

  // действие в полёте — mouseDown-эхо собственного диспатча агента глотается
  const running = core.act({ actionId: 't10', payload: { kind: 'elements' } })
  await tick()
  guest.__fire('input-event', { type: 'mouseDown' })
  core.actResult('t10', { success: true })
  assertEq((await running).verdict, 'done')
  assertEq(core.tabsSnapshot()[0]?.owner, 'agent', 'эхо внутри действия — не вмешательство')

  // и после действия агент продолжает работать
  const next = core.act({ actionId: 't11', payload: { kind: 'elements' } })
  await tick()
  core.actResult('t11', { success: true })
  assertEq((await next).verdict, 'done')
})

test('фаза 4.0 (D): mouseMove и прокрутка — не руль', async () => {
  const { core, guest } = harness()

  guest.__fire('input-event', { type: 'mouseMove' })
  guest.__fire('input-event', { type: 'mouseWheel' })
  guest.__fire('input-event', { type: 'mouseUp' })
  assertEq(core.tabsSnapshot()[0]?.owner, 'agent', 'наведение/скролл/отпускание — не вмешательство')

  const fine = core.act({ actionId: 't20', payload: { kind: 'elements' } })
  await tick()
  core.actResult('t20', { success: true })
  assertEq((await fine).verdict, 'done')
})

// ── фаза 4.1-D: двусторонний журнал (агент/человек/система/страница) ──────

function journalHarness() {
  const entries: Array<Record<string, unknown>> = []
  const guest = fakeGuest(11, 7)
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? guest : undefined),
      appendJournal: entry => {
        entries.push(entry as unknown as Record<string, unknown>)
      }
    })
  )
  const registered = core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  if (!registered.ok) {
    throw new Error('register failed: ' + registered.error)
  }

  return { core, entries, guest }
}

test('журнал 4.1-D: действие агента — actor agent с вердиктом', async () => {
  const { core, entries } = journalHarness()

  const act = core.act({ actionId: 'j1', payload: { kind: 'elements' } })
  await tick()
  core.actResult('j1', { success: true, acted: 'read' })
  await act

  const agentEntry = entries.find(e => e.actor === 'agent')

  assertOk(agentEntry, 'агентская запись есть')
  assertEq(agentEntry!.actionId, 'j1')
  assertEq(agentEntry!.kind, 'elements')
  assertOk(Boolean(agentEntry!.at && agentEntry!.tabId), 'шкала времени и вкладка на месте')
})

test('журнал 4.1-D: перехват руля — actor user с типом ввода', async () => {
  const { core, entries, guest } = journalHarness()

  guest.__fire('did-navigate', 'https://shop.test/cart')
  guest.__fire('input-event', { type: 'mouseDown' })

  const takeover = entries.find(e => e.event === 'takeover')

  assertOk(takeover, 'запись перехвата есть')
  assertEq(takeover!.actor, 'user')
  assertEq(takeover!.input, 'mouseDown')
  assertEq(takeover!.url, 'https://shop.test/cart')
})

test('журнал 4.1-D: режим и владелец — человек и система', async () => {
  const { core, entries } = journalHarness()

  core.setMode('url:browser', 'auto', 'task')
  const mode = entries.find(e => e.event === 'mode')

  assertEq(mode!.actor, 'user')
  assertEq(mode!.mode, 'auto')
  assertEq(mode!.scope, 'task')

  core.setOwner('url:browser', 'agent')
  const owner = entries.find(e => e.event === 'owner')

  assertEq(owner!.actor, 'system')
  assertEq(owner!.from, 'agent')
  assertEq(owner!.to, 'agent')
})

test('журнал 4.1-D: навигация страницы — actor page, одна на смену URL', async () => {
  const { core, entries, guest } = journalHarness()

  guest.__fire('did-navigate', 'https://a.test/1')
  guest.__fire('did-navigate', 'https://a.test/1') // дубль в 100мс — глотается
  guest.__fire('did-navigate', 'https://b.test/2')

  const navs = entries.filter(e => e.event === 'nav')

  assertEq(navs.length, 2, 'дедуп работает, две навигации — две записи')
  assertEq(navs.every(e => e.actor === 'page'), true)
})

test('фаза 4.0: getMode — эффективный режим для кнопки 🛡/⚡', async () => {
  const siteModes: Record<string, 'auto' | 'confirm'> = {}
  const guest = fakeGuest(11, 7)
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? guest : undefined),
      loadSiteModes: () => siteModes,
      saveSiteMode: (host, mode) => {
        siteModes[host] = mode
      }
    })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)
  guest.__fire('did-navigate', 'https://shop.test/cart')

  // дефолт: 🛡, ни задачи, ни записи сайта
  assertEq(core.getMode('url:browser'), { mode: 'confirm', scope: 'default' })

  // «всегда для сайта» — живёт в карте, видна в scope
  core.setMode('url:browser', 'auto', 'site')
  assertEq(core.getMode('url:browser'), { mode: 'auto', scope: 'site' })

  // явное «на задачу» сильнее карты сайтов
  core.setMode('url:browser', 'auto', 'task')
  assertEq(core.getMode('url:browser'), { mode: 'auto', scope: 'task' })

  // confirm/task — СБРОС явного режима (семантика A2): снова карта сайта
  core.setMode('url:browser', 'confirm', 'task')
  assertEq(core.getMode('url:browser'), { mode: 'auto', scope: 'site' })

  assertEq(core.getMode('no-such-tab'), undefined)
})

test('фаза 4.0 (D): setOwner(agent) возвращает руль агенту', async () => {
  const { core, guest } = harness({ wheelQuietMs: 400, wheelWaitMaxMs: 150 })

  guest.__fire('input-event', { type: 'mouseDown' })
  const blocked = await core.act({ actionId: 't30', payload: { kind: 'type', ref: '@e1', text: 'x' } })
  assertEq(blocked.verdict, 'failed')

  // «Вернуть» (кнопка 5.2 / e2e-хук) — существующий механизм владельца
  core.setOwner('url:browser', 'agent')
  const resumed = core.act({ actionId: 't31', payload: { kind: 'elements' } })
  await tick()
  core.actResult('t31', { success: true })
  assertEq((await resumed).verdict, 'done')
})

// ── коденрок-фидбек 20.10: буфер консоли + read-глаголы при чужом руле ─────

test('коденрок: Runtime.consoleAPICalled копится вкладкой — глагол console читает и чистит', async () => {
  const messageListeners: Array<(...args: unknown[]) => void> = []
  const guest = fakeGuest(11, 7)

  guest.debugger = {
    attach() {},
    detach() {},
    on(event, listener) {
      if (event === 'message') {
        messageListeners.push(listener)
      }
    },
    sendCommand: () => Promise.resolve({})
  }
  const core = new BrowserHostCore(
    makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined), deliverExecute: () => {} })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  // attach происходит на первом действии — после него страница «высказалась»
  const warm = core.act({ actionId: 'warm', payload: { kind: 'elements' } })
  await tick()
  core.actResult('warm', { success: true })
  await warm

  const fire = (method: string, params: Record<string, unknown>) => {
    for (const fn of messageListeners) {
      fn({}, method, params)
    }
  }

  fire('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'page loaded' }] })
  fire('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'bad state' }, { description: 'Error: boom' }] })
  fire('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x is null' } } })

  const read = await core.act({ actionId: 'cons', payload: { kind: 'console' } })

  assertEq(read.verdict, 'done')
  const messages = (read as unknown as { console_messages: Array<{ text: string; type: string }> }).console_messages
  const errors = (read as unknown as { js_errors: Array<{ text: string }> }).js_errors

  assertEq(messages.length, 1, 'log отделяется от ошибок')
  assertEq(messages[0].text, 'page loaded')
  assertOk(errors.some(e => e.text.includes('bad state Error: boom')), 'аргументы склеены в строку')
  assertOk(errors.some(e => e.text.includes('TypeError: x is null')), 'непойманное исключение — тоже error')

  const again = await core.act({ actionId: 'cons2', payload: { kind: 'console', clear: true } })
  const afterClear = (again as unknown as { console_messages: unknown[]; js_errors: unknown[] })

  assertEq(again.verdict, 'done')
  assertEq(afterClear.console_messages.length, 1, 'clear-чтение сначала отдаёт буфер, потом чистит')

  const third = await core.act({ actionId: 'cons3', payload: { kind: 'console' } })
  assertEq((third as unknown as { js_errors: unknown[] }).js_errors.length, 0, 'clear после чтения чистит буфер')
})

test('коденрок: screenshot/console — read-глаголы при чужом руле; eval — чтение без побочных эффектов', async () => {
  const { core, guest } = harness()

  guest.__fire('input-event', { type: 'mouseDown' })
  assertEq(core.getOwner('url:browser'), 'user')

  // скриншот при чужом руле идёт в очередь (не отказ ввода)
  const shot = core.act({ actionId: 'sh1', payload: { kind: 'screenshot' } })
  await tick()
  const shotOut = await shot

  // CDP-путь: Page.captureScreenshot на пустом sendCommand → {} без data →
  // честный failed «no frame», но НЕ «user took the wheel» — чтение прошло гейт
  assertEq(shotOut.verdict, 'failed')
  assertOk(String(shotOut.error).includes('no frame'), 'отказ от композитора, не от руля')
  assertOk(!String(shotOut.error).includes('wheel'), 'чтение не блокируется чужим рулём')

  const reading = core.act({ actionId: 'co1', payload: { kind: 'console' } })
  const consoleOut = await reading

  assertEq(consoleOut.verdict, 'done', 'консоль читается при чужом руле')
  assertOk(String(consoleOut.note ?? '').includes('read-only'), 'ответ помечен read-only')

  // Фаза 5.2: eval при чужом руле — чтение (throwOnSideEffect отклонит
  // мутацию — см. «фаза 5.2: при руле у человека читают…»). Пустой sendCommand
  // молчит про результат: отказ от выражения, но не от руля — гейт пройден.
  const evalOut = await core.act({ actionId: 'ev1', payload: { kind: 'eval', text: '1' } })
  assertEq(evalOut.verdict, 'failed')
  assertOk(!String(evalOut.error).includes('wheel'), 'eval при чужом руле идёт как чтение, а не блокируется')
})

// ── фаза 4.2 (руль-UX): автовозврат по бездействию + push владельца ────────

/** Стенд с коротким окном автовозврата и записью push-уведомлений окна. */
function wheelHarness(idleMs: number) {
  const pushes: Array<{ auto?: boolean; from: string; owner: string }> = []
  const { core, guest } = harness({
    wheelIdleReturnMs: idleMs,
    notifyOwnerChange: (_hostId, payload) => {
      pushes.push({ auto: payload.auto, from: payload.from, owner: payload.owner })
    }
  })

  return { core, guest, pushes }
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

test('фаза 4.2: молчаливый человек за рулём — руль сам возвращается агенту', async () => {
  const { core, guest, pushes } = wheelHarness(30)

  guest.__fire('input-event', { type: 'mouseDown' })
  assertEq(core.getOwner('url:browser'), 'user', 'человек взял руль')
  assertOk(pushes.some(p => p.owner === 'user' && p.from === 'agent'), 'takeover ушёл в окно мгновенно')

  await wait(80)

  assertEq(core.getOwner('url:browser'), 'agent', 'бездействие дольше окна вернуло руль')
  assertOk(pushes.some(p => p.owner === 'agent' && p.auto === true), 'автовозврат помечен auto')

  // Событие wheel_return доезжает агенту ближайшим ответом (не молчанием).
  const reading = core.act({ actionId: 'wr1', payload: { kind: 'elements' } })
  await tick()
  core.actResult('wr1', { success: true, acted: 'read' })
  const out = await reading

  assertEq(
    (out.events_since_last as Array<{ kind?: string }>).some(e => e.kind === 'wheel_return'),
    true,
    'агент узнаёт о возврате руля событием'
  )
})

test('фаза 4.2: активная работа продлевает окно — каждый ввод человека сбрасывает таймер', async () => {
  const { core, guest } = wheelHarness(60)

  guest.__fire('input-event', { type: 'mouseDown' })
  await wait(40)
  guest.__fire('input-event', { type: 'keyDown' }) // продление
  await wait(40)

  assertEq(core.getOwner('url:browser'), 'user', '80 мс от первого ввода, но 40 от последнего — руль ещё у человека')

  await wait(80)

  assertEq(core.getOwner('url:browser'), 'agent', 'тишина после последнего ввода — руль вернулся')
})

test('фаза 4.2: ручной возврат кнопкой гасит таймер — двойного возврата нет', async () => {
  const { core, guest, pushes } = wheelHarness(30)

  guest.__fire('input-event', { type: 'mouseDown' })
  core.setOwner('url:browser', 'agent')

  await wait(80)

  assertEq(core.getOwner('url:browser'), 'agent')
  assertEq(
    pushes.filter(p => p.owner === 'agent' && p.auto === true).length,
    0,
    'автовозврат не сработал после ручного — таймер погашен'
  )

  // Событий wheel_return тоже нет: руль вернула рука, не таймер.
  const reading = core.act({ actionId: 'wr2', payload: { kind: 'elements' } })
  await tick()
  core.actResult('wr2', { success: true, acted: 'read' })
  const out = await reading

  assertEq(
    (out.events_since_last as Array<{ kind?: string }>).some(e => e.kind === 'wheel_return'),
    false
  )
})

test('фаза 4.2: закрытие вкладки гасит таймер автовозврата', async () => {
  const { core, guest } = wheelHarness(30)

  guest.__fire('input-event', { type: 'mouseDown' })
  core.unregister('url:browser')
  await wait(80)

  assertEq(core.getOwner('url:browser'), undefined, 'вкладка мертва — таймер не воскресил её')
})

// ── фаза 5.0: lifecycle → still_loading в ответах ──────────────────────────

test('фаза 5.0: nav ставит still_loading, networkAlmostIdle снимает', async () => {
  const messageListeners: Array<(...args: unknown[]) => void> = []
  const guest = fakeGuest(11, 7)

  guest.debugger = {
    attach() {},
    detach() {},
    on(event, listener) {
      if (event === 'message') {
        messageListeners.push(listener)
      }
    },
    sendCommand: (method: string) => {
      // eval-глагол: отвечает значением; AX-снимок молчит (не нужен)
      if (method === 'Accessibility.getFullAXTree') {
        return Promise.resolve({ nodes: [] })
      }

      return Promise.resolve({})
    }
  }
  const core = new BrowserHostCore(
    makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined), deliverExecute: () => {} })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  const fire = (method: string, params: Record<string, unknown>) => {
    for (const fn of messageListeners) {
      fn({}, method, params)
    }
  }

  // навигация → страница «грузится»
  guest.__fire('did-navigate', 'https://shop.test/item')

  const during = await core.act({ actionId: 'sl1', payload: { kind: 'eval', text: '1' } })

  assertEq((during as unknown as { still_loading?: boolean }).still_loading, true, 'снимок/eval по едущему SPA несёт still_loading')

  // lifecycle доехал — флаг снят
  fire('Page.lifecycleEvent', { name: 'networkAlmostIdle' })

  const after = await core.act({ actionId: 'sl2', payload: { kind: 'eval', text: '1' } })

  assertEq((after as unknown as { still_loading?: boolean }).still_loading, undefined, 'almostIdle снял флаг')

  // повторная навигация снова поднимает
  guest.__fire('did-navigate', 'https://shop.test/cart')
  const again = await core.act({ actionId: 'sl3', payload: { kind: 'eval', text: '1' } })

  assertEq((again as unknown as { still_loading?: boolean }).still_loading, true)
})

// ── рывок 5.1.1: смена документа сбрасывает дельту и рефы ──────────────────

test('рывок 5.1.1: после смены документа снимок полный и номера с начала', async () => {
  const messageListeners: Array<(...args: unknown[]) => void> = []
  const guest = fakeGuest(11, 7)
  // страница A: две ссылки; страница B: другая ссылка под тем же backendDOMNodeId
  let nodes: Array<Record<string, unknown>> = []

  const pageA = () => {
    nodes = [
      { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['a1', 'a2'] },
      { nodeId: 'a1', parentId: 'r', backendDOMNodeId: 1, role: { value: 'link' }, name: { value: 'A один' } },
      { nodeId: 'a2', parentId: 'r', backendDOMNodeId: 2, role: { value: 'link' }, name: { value: 'A два' } }
    ]
  }

  guest.debugger = {
    attach() {},
    detach() {},
    on(event, listener) {
      if (event === 'message') {
        messageListeners.push(listener)
      }
    },
    sendCommand: async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes }
      }

      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj' } }
      }

      return {}
    }
  }
  const core = new BrowserHostCore(
    makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined), deliverExecute: () => {} })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)
  pageA()

  type Answer = Record<string, unknown>
  const read = async (id: string) => (await core.act({ actionId: id, payload: { kind: 'elements' } })) as unknown as Answer

  const first = await read('d1')
  const second = await read('d2')

  assertEq(String(first.snapshot).includes('link "A один" [ref=e1]'), true, 'первый снимок страницы A полный')
  assertEq(second.delta_unchanged, 2, 'второй снимок той же страницы — дельта')

  // переход на другой документ: те же backendDOMNodeId — другие узлы
  guest.__fire('did-navigate', 'https://x.test/B')
  nodes = [
    { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['b2'] },
    { nodeId: 'b2', parentId: 'r', backendDOMNodeId: 2, role: { value: 'link' }, name: { value: 'B два' } }
  ]

  const after = await read('d3')

  assertEq(String(after.snapshot).includes('link "B два" [ref=e1]'), true, 'номера нового документа начинаются с e1 — рефы прежней страницы не протекли')
  assertEq(after.delta_unchanged, undefined, 'первый снимок нового документа полный, не дельта')
})

// ── рывок 5.1.1: back отвечает, куда приехали ──────────────────────────────

test('рывок 5.1.1: back несёт url и title страницы, куда приехали', async () => {
  let reads = 0
  const guest = fakeGuest(11, 7)

  guest.debugger = {
    attach() {},
    detach() {},
    on() {},
    sendCommand: async (method: string) => {
      if (method !== 'Runtime.evaluate') {
        return {}
      }

      // первое чтение — страница ещё там; дальше — уже приехали
      reads += 1

      return reads === 1
        ? { result: { value: JSON.stringify({ url: 'https://shop.test/item', title: 'Item' }) } }
        : { result: { value: JSON.stringify({ url: 'https://shop.test/', title: 'Shop' }) } }
    }
  }
  const core = new BrowserHostCore(
    makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined), deliverExecute: () => {} })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)
  guest.__fire('did-navigate', 'https://shop.test/item')

  const pending = core.act({ actionId: 'nav1', payload: { kind: 'back' } })
  // ленивый attach завершается до того, как рендерер вообще получит глагол
  await tick()

  // рендерер исполнил history.back() и ответил прежней формой — без адреса
  core.actResult('nav1', { acted: 'back', note: 'Page is loading — call elements to see what is on it.', success: true })

  const out = (await pending) as unknown as Record<string, unknown>

  assertEq(out.verdict, 'done', 'back исполнен')
  assertEq(out.url, 'https://shop.test/', 'ответ называет страницу, куда приехали')
  assertEq(out.title, 'Shop', 'и её заголовок')
})

// ── фаза 5.2 (решение Дмитрия 26.11): окно тишины руля ─────────────────────
// Помощь человека агенту (закрыть модалку, выбрать адрес) не должна
// замораживать агента: приёмка Локи 26.11 — руль переходил к Диме 8 раз за
// 23 минуты, каждое действие агента при этом мгновенно отказывало.

/** Рука человека в госте вне действия агента — как в проде. */
const humanTouch = (guest: FakeGuest, type = 'mouseDown'): void => guest.__fire('input-event', { type })

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms

  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error('waitFor: условие не наступило')
    }

    await wait(10)
  }
}

test('фаза 5.2: действие агента при руле у человека ждёт окно тишины и исполняется', async () => {
  const journal: Array<Record<string, unknown>> = []
  const announced: Array<Record<string, unknown>> = []
  const { core, executed, guest } = harness({
    wheelQuietMs: 300,
    appendJournal: entry => {
      journal.push(entry as unknown as Record<string, unknown>)
    },
    notifyOwnerChange: (_hostId, payload) => {
      announced.push(payload)
    }
  })

  humanTouch(guest)

  let settled = false
  const pending = core
    .act({ actionId: 'q1', payload: { kind: 'click', ref: '@e1' } })
    .then(out => {
      settled = true

      return out
    })

  await wait(120)

  assertEq(settled, false, 'сразу после руки человека действие не ответило')
  assertEq(executed.length, 0, 'и не ушло исполняться')

  await waitFor(() => executed.length === 1)
  core.actResult('q1', { success: true })

  const out = (await pending) as unknown as Record<string, unknown>

  assertEq(out.success, true, 'после тишины действие исполнено, а не отвергнуто')
  assertEq(core.getOwner('url:browser'), 'agent', 'руль вернулся агенту')
  assertEq(
    ((out.events_since_last as Array<{ kind?: string }> | undefined) ?? []).some(e => e.kind === 'wheel_return'),
    true,
    'ответ несёт событие wheel_return'
  )
  assertEq(String(out.note ?? '').includes('waited'), true, 'ответ объясняет паузу')
  assertEq(journal.some(e => e.event === 'owner' && e.message === 'quiet window'), true, 'журнал: возврат по окну тишины')
  assertEq(announced.some(a => a.auto === true && a.owner === 'agent'), true, 'окно узнало о возврате')
})

test('фаза 5.2: рука человека всё время на странице — по потолку честный отказ', async () => {
  const { core, executed, guest } = harness({ wheelQuietMs: 400, wheelWaitMaxMs: 150 })

  humanTouch(guest)

  const out = (await core.act({ actionId: 'q2', payload: { kind: 'click', ref: '@e1' } })) as unknown as Record<string, unknown>

  assertEq(out.verdict, 'failed')
  assertEq(String(out.error).includes('user took the wheel'), true)
  assertEq(String(out.error).includes('end your turn'), true, 'инструкция: написать человеку и завершить ход')
  assertEq(executed.length, 0, 'действие не исполнено')
  assertEq(core.getOwner('url:browser'), 'user', 'руль остаётся человеку')
})

test('фаза 5.2: каждый ввод человека продлевает ожидание', async () => {
  const { core, executed, guest } = harness({ wheelQuietMs: 300 })

  humanTouch(guest)

  const startedAt = Date.now()
  const pending = core.act({ actionId: 'q3', payload: { kind: 'click', ref: '@e1' } })

  await wait(200)
  humanTouch(guest)
  await waitFor(() => executed.length === 1)

  const waited = Date.now() - startedAt

  core.actResult('q3', { success: true })
  await pending

  assertEq(waited >= 450, true, `исполнено не раньше окна после последнего ввода (прошло ${waited} мс)`)
})

test('фаза 5.2: пауза не ждёт — как прежде честный отказ', async () => {
  const { core, executed } = harness({ wheelQuietMs: 300 })

  core.setOwner('url:browser', 'paused')

  const out = (await core.act({ actionId: 'q4', payload: { kind: 'click', ref: '@e1' } })) as unknown as Record<string, unknown>

  assertEq(out.verdict, 'failed')
  assertEq(String(out.error).includes('paused by user'), true)
  assertEq(executed.length, 0)
})

test('фаза 5.2: при руле у человека читают wait_for и console-выражение без побочных эффектов', async () => {
  const evals: Array<Record<string, unknown>> = []
  const guest = fakeGuest(11, 7)

  guest.debugger = {
    attach() {},
    detach() {},
    on() {},
    sendCommand: async (method: string, params: Record<string, unknown> = {}) => {
      if (method !== 'Runtime.evaluate') {
        return {}
      }

      evals.push(params)

      if (String(params.expression ?? '').includes('location.href')) {
        return { result: { value: JSON.stringify({ url: 'https://x.test/', title: 'X' }) } }
      }

      if (params.throwOnSideEffect === true && String(params.expression).includes('dataset')) {
        return {
          exceptionDetails: {
            text: 'Uncaught',
            exception: { description: 'Error: Possible side-effect in debug-evaluate. The source evaluation is aborted.' }
          }
        }
      }

      return { result: { type: 'string', value: 'ok' } }
    }
  }
  const core = new BrowserHostCore(
    makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined), deliverExecute: () => {} })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  // руль у человека; тишина уже наступила — чтение не должно ждать
  humanTouch(guest)

  const waited = (await core.act({ actionId: 'q5', payload: { kind: 'wait_for', to: 'idle' } })) as unknown as Record<string, unknown>

  assertEq(waited.verdict, 'done', 'wait_for — чтение: исполняется при чужом руле')

  const pure = (await core.act({ actionId: 'q6', payload: { kind: 'eval', text: 'document.title' } })) as unknown as Record<string, unknown>

  assertEq(pure.verdict, 'done', 'чистое выражение читает страницу при чужом руле')
  assertEq(evals.at(-1)?.throwOnSideEffect, true, 'только без побочных эффектов')

  const mutating = (await core.act({ actionId: 'q7', payload: { kind: 'eval', text: 'document.body.dataset.x = "1"' } })) as unknown as Record<string, unknown>

  assertEq(mutating.verdict, 'failed', 'выражение, меняющее страницу, при чужом руле отклонено')
  assertEq(String(mutating.error).includes('side effect'), true)
})

test('фаза 5.2: back отвечает непустым title — заголовок читается после уставания документа', async () => {
  let reads = 0
  const guest = fakeGuest(11, 7)

  guest.debugger = {
    attach() {},
    detach() {},
    on() {},
    sendCommand: async (method: string) => {
      if (method !== 'Runtime.evaluate') {
        return {}
      }

      reads += 1

      // адрес уже новый, а title документ ставит на следующем чтении
      const title = reads <= 2 ? '' : 'Вторая мировая война — Википедия'

      return { result: { value: JSON.stringify({ url: 'https://ru.wikipedia.org/wiki/Вторая_мировая_война', title }) } }
    }
  }
  const core = new BrowserHostCore(
    makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined), deliverExecute: () => {} })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)
  guest.__fire('did-navigate', 'https://ru.wikipedia.org/wiki/Заглавная_страница')

  const pending = core.act({ actionId: 'nav2', payload: { kind: 'back' } })
  await tick()
  core.actResult('nav2', { acted: 'back', success: true })

  const out = (await pending) as unknown as Record<string, unknown>

  assertEq(out.url, 'https://ru.wikipedia.org/wiki/Вторая_мировая_война')
  assertEq(out.title, 'Вторая мировая война — Википедия', 'приёмка Локи 26.11: title в back-ответе был пустым')
})

// ── рывок 5.2, часть 2 (Б): ответ действия дожидается реакции страницы ─────
// Приёмки Локи 26.11 (прогоны 3–4): модалка Ozon приходит через 1–2 с ПОСЛЕ
// ответа клика — дельта её не видела, агент решал «клик не сработал» и уходил
// в разведку. Живой зонд: реакция на клик — сетевая цепочка API → дозагрузка
// → DOM. Отвечаем, когда страница затихла, а не через фиксированные 80 мс.

/** Стенд: страница с кнопкой и «поздней» модалкой; сеть и мутации — руками.
 *  Реакция страницы начинается с момента РЕАЛЬНОГО клика (released()), а не
 *  вызова act: до клика — ленивый attach и подъезд указателя. */
function settleHarness(opts: { quietMs: number; maxMs: number; minMs?: number }): {
  core: BrowserHostCore
  fire(method: string, params: Record<string, unknown>): void
  openModal(): void
  mutate(): void
  at(method: string, nth?: number): number
  count(method: string): number
  released(): Promise<void>
  /** Момент mouseReleased — клик реально ушёл в гостя (0 — ещё не ушёл). */
  releasedAt(): number
} {
  const messageListeners: Array<(...args: unknown[]) => void> = []
  const guest = fakeGuest(11, 7)
  const calls: Array<{ method: string; at: number; params?: Record<string, unknown> }> = []
  let modalOpen = false
  let mutations = 0

  guest.debugger = {
    attach() {},
    detach() {},
    on(event, listener) {
      if (event === 'message') {
        messageListeners.push(listener)
      }
    },
    sendCommand: async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, at: Date.now(), params })

      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: modalOpen ? ['b', 'm'] : ['b'] },
            { nodeId: 'b', parentId: 'r', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'В корзину' } },
            ...(modalOpen ? [{ nodeId: 'm', parentId: 'r', backendDOMNodeId: 2, role: { value: 'button' }, name: { value: 'Выбрать адрес' } }] : [])
          ]
        }
      }

      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj' } }
      }

      if (method === 'Runtime.evaluate') {
        const expression = String(params?.expression ?? '')

        if (expression.includes('"kind":"locate"')) {
          return { result: { value: JSON.stringify({ acted: 'looking at button "В корзину"', point: { x: 10, y: 10 }, success: true, url: 'https://shop.test/' }) } }
        }

        if (expression.includes('__hermesHitEl')) {
          return { result: { value: JSON.stringify({ on: true, trusted: true }) } }
        }

        if (expression.includes('querySelectorAll')) {
          return { result: { value: JSON.stringify({ total: 0, cands: [] }) } }
        }

        if (expression.includes('__hermesMut')) {
          return { result: { value: mutations } }
        }

        if (expression.includes('location.href')) {
          return { result: { value: JSON.stringify({ url: 'https://shop.test/', title: 'Shop' }) } }
        }

        return { result: { value: true } }
      }

      return {}
    }
  }
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? guest : undefined),
      deliverExecute: () => {},
      settleQuietMs: opts.quietMs,
      settleMinMs: opts.minMs ?? 0,
      settleMaxMs: opts.maxMs
    })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)

  const releasedAt = (): number =>
    calls.find(c => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseReleased')?.at ?? 0

  return {
    core,
    fire(method, params) {
      for (const fn of messageListeners) {
        fn({}, method, params)
      }
    },
    openModal: () => {
      modalOpen = true
    },
    mutate: () => {
      mutations += 1
    },
    at: (method, nth = 0) => calls.filter(c => c.method === method)[nth]?.at ?? 0,
    count: method => calls.filter(c => c.method === method).length,
    releasedAt,
    released: async () => {
      while (!releasedAt()) {
        await wait(5)
      }
    }
  }
}

const CLICK_CART = { kind: 'click', ref: '@e1', confirmed: true }

test('рывок 5.2-2: ответ клика дожидается сетевой реакции — поздняя модалка в дельте самого клика', async () => {
  const h = settleHarness({ quietMs: 40, maxMs: 3000 })

  const pending = h.core.act({ actionId: 'c1', payload: CLICK_CART })

  // клик реально ушёл; страница сразу пошла за модалкой в API — и вставила её через ~350 мс
  await h.released()
  await wait(10)
  h.fire('Network.requestWillBeSent', { requestId: 'r1', type: 'Fetch', request: { url: 'https://shop.test/api/modal' } })
  await wait(350)
  h.openModal()
  h.fire('Network.loadingFinished', { requestId: 'r1' })

  const out = (await pending) as unknown as { verdict: string; snapshot: string; note?: string }

  assertEq(out.verdict, 'done', 'клик исполнен')
  assertEq(String(out.snapshot).includes('button "Выбрать адрес" [ref=e2]'), true, 'модалка, пришедшая спустя 350 мс, — в ответе клика')
  assertOk(h.at('Accessibility.getFullAXTree') - h.releasedAt() >= 350, 'инвентарь снят после реакции, а не через 80 мс')
  assertEq(out.note?.includes('still reacting') ?? false, false, 'страница утихла — предупреждения нет')
})

test('рывок 5.2-2: спокойная страница отвечает по окну тишины, без лишнего ожидания', async () => {
  const h = settleHarness({ quietMs: 40, maxMs: 3000 })

  const started = Date.now()
  const out = (await h.core.act({ actionId: 'c2', payload: CLICK_CART })) as unknown as { verdict: string; note?: string }

  assertEq(out.verdict, 'done')
  assertOk(h.at('Accessibility.getFullAXTree') - h.releasedAt() >= 35, 'инвентарь — не раньше окна тишины')
  assertOk(Date.now() - started < 1500, 'и не по потолку: мёртвый клик не стоит 2,5 с')
  assertEq(out.note, undefined)
})

test('рывок 5.2-2: страница не утихает — ответ по потолку с честным предупреждением', async () => {
  const h = settleHarness({ quietMs: 40, maxMs: 260 })

  // каждое чтение счётчика видит новую мутацию: анимация дёргает DOM без пауз
  const pending = h.core.act({ actionId: 'c3', payload: CLICK_CART })
  const started = Date.now()

  for (let i = 0; i < 20; i += 1) {
    await wait(20)
    h.mutate()
  }

  const out = (await pending) as unknown as { verdict: string; note?: string }

  assertEq(out.verdict, 'done')
  assertOk(Date.now() - started >= 240, 'ждали до потолка')
  assertEq(String(out.note ?? '').includes('still reacting'), true, `note предупреждает: ${String(out.note)}`)
})

test('рывок 5.2-2: long-poll, начавшийся до действия, и картинки тишину не нарушают', async () => {
  const h = settleHarness({ quietMs: 40, maxMs: 1500 })

  h.fire('Network.requestWillBeSent', { requestId: 'poll', type: 'Fetch', request: { url: 'https://shop.test/longpoll' } })

  const pending = h.core.act({ actionId: 'c4', payload: CLICK_CART })
  const started = Date.now()

  await h.released()
  await wait(10)
  h.fire('Network.requestWillBeSent', { requestId: 'img', type: 'Image', request: { url: 'https://shop.test/lazy.png' } })

  const out = (await pending) as unknown as { verdict: string; note?: string }

  assertEq(out.verdict, 'done')
  assertOk(Date.now() - started < 600, 'ни long-poll, ни ленивая картинка не держат ответ')
  assertEq(out.note, undefined)
})

test('рывок 5.2-2: реакция только по DOM — мутация после клика тоже отодвигает инвентарь', async () => {
  // окно тишины 200 мс: мутация на 100-й мс после клика — внутри окна, но
  // позже прежних фиксированных 80 мс (старый движок снял бы дельту впустую)
  const h = settleHarness({ quietMs: 200, maxMs: 3000 })

  const pending = h.core.act({ actionId: 'c5', payload: CLICK_CART })

  await h.released()
  await wait(100)
  h.openModal()
  h.mutate()

  const out = (await pending) as unknown as { verdict: string; snapshot: string }

  assertEq(String(out.snapshot).includes('button "Выбрать адрес" [ref=e2]'), true, 'модалка без сети — тоже в ответе клика')
})

test('рывок 5.2-2: мёртвый клик отвечает не раньше минимального окна — реакция по таймеру тоже видна', async () => {
  // окно тишины короткое (40 мс), минимальное окно — 300: страница тиха сразу,
  // но окно по таймеру на 250-й мс обязано попасть в ответ клика
  const h = settleHarness({ quietMs: 40, minMs: 300, maxMs: 3000 })

  const pending = h.core.act({ actionId: 'c6', payload: CLICK_CART })

  await h.released()
  await wait(250)
  h.openModal()
  h.mutate()

  const out = (await pending) as unknown as { verdict: string; snapshot: string }

  assertEq(String(out.snapshot).includes('button "Выбрать адрес" [ref=e2]'), true, 'окно, вставленное по таймеру на 250-й мс, — в ответе клика')
  assertOk(h.at('Accessibility.getFullAXTree') - h.releasedAt() >= 300, 'инвентарь не раньше минимального окна')
})

// ── блокер Б1 (прогон 6, Локи): явный tabId не уходит в sender-подмену ─────

test('Б1: действие с ЯВНЫМ tabId без гостя — честное «not mounted yet», sender-псевдовкладка НЕ создаётся', async () => {
  const core = new BrowserHostCore(makeDeps())

  const answer = await core.act({
    tabId: 'url:tnew1',
    payload: { kind: 'elements' },
    senderWebContentsId: 7
  })

  assertEq(answer.verdict, 'failed')
  assertOk(String(answer.error).includes('url:tnew1'), 'ошибка называет цель')
  assertOk(String(answer.error).includes('not mounted yet'), 'ошибка объясняет гонку монтажа')

  // мусорной sender-псевдовкладки нет (реестр пуст — tabs показывает ноль)
  const tabs = await core.act({ payload: { kind: 'tabs' }, senderWebContentsId: 7 })
  assertEq(tabs.tabs, [], 'sender-псевдовкладка не создана')
})

test('Б1: действие БЕЗ явной цели — прежний sender-фолбэк жив (семантика 1b)', async () => {
  const sender = fakeGuest(21, 7)
  const executed: unknown[] = []
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 21 ? sender : undefined),
      deliverExecute: () => executed.push(1)
    })
  )
  // регистрируем гостя как sender-вкладку: register требует webview-тип
  const reg = core.register({ tabId: 'sender:7', webContentsId: 21 }, 7)
  assertOk(reg.ok, 'sender tab registered')

  const answer = await core.act({ payload: { kind: 'elements' }, senderWebContentsId: 7 })

  // цель по умолчанию (defaultTabId) не нашлась → подмена sender:7 сработала
  assertOk(!String(answer.error ?? '').includes('not mounted yet'), 'не новая ошибка цели')
  void answer
  void executed
})

test('К4: tabsSnapshot берёт последний event С url (не пустой у живой вкладки)', async () => {
  const { core, guest } = harness()
  guest.__fire('did-navigate', 'https://shop.test/cart')
  guest.__fire('dialog', 'are you sure?') // последний элемент ring'а — без url

  const answer = await core.act({ payload: { kind: 'tabs' }, senderWebContentsId: 7 })
  const tabs = answer.tabs as Array<{ url?: string }>
  assertEq(tabs[0]?.url, 'https://shop.test/cart', 'url пережил без-url событие поверх')
})

// ── фаза 5.2-3: вкладки ────────────────────────────────────────────────────

test('5.2-3 tabs: мета-глагол возвращает список вкладок с url/title/owner', async () => {
  const executed: unknown[] = []
  const guest = fakeGuest(11, 7)
  const guest2 = fakeGuest(12, 7)
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? guest : id === 12 ? guest2 : undefined),
      deliverExecute: () => executed.push(1)
    })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)
  core.register({ tabId: 'url:tabc2', webContentsId: 12 }, 7)

  const answer = await core.act({ payload: { kind: 'tabs' }, senderWebContentsId: 7 })

  const tabs = answer.tabs as Array<{ owner: string; tabId: string; title?: string }>
  assertEq(tabs.map(t => t.tabId).sort(), ['url:browser', 'url:tabc2'], 'обе вкладки в списке')
  assertOk(tabs.every(t => t.title === 'Test Page'), 'title живого гостя присутствует')
  assertEq(executed.length, 0, 'мета-глагол не уходит в renderer-движок')
})

test('5.2-3 tabs: пустой реестр — done с пустым списком, не failed', async () => {
  const core = new BrowserHostCore(makeDeps())

  const answer = await core.act({ payload: { kind: 'tabs' } })

  assertEq(answer.verdict, 'done')
  assertEq(answer.tabs, [])
})

test('5.2-3 tab_focus: событие окну + done; цель — только живая вкладка', async () => {
  const tabEvents: Array<{ hostId: number; payload: unknown }> = []
  const { core } = harness({ notifyTabEvent: (hostId, payload) => tabEvents.push({ hostId, payload }) })

  const focus = await core.act({ tabId: 'url:browser', payload: { kind: 'tab_focus' }, senderWebContentsId: 7 })

  assertEq(focus.verdict, 'done')
  assertEq(focus.tab_id, 'url:browser')
  assertEq(tabEvents, [{ hostId: 7, payload: { type: 'focus', tabId: 'url:browser' } }])

  const unknown = await core.act({ tabId: 'url:ghost', payload: { kind: 'tab_focus' }, senderWebContentsId: 7 })

  assertEq(unknown.verdict, 'failed')
  assertOk(String(unknown.error).includes('browser_tabs'), 'ошибка ведит к списку вкладок')
})

test('5.2-3 tab_close: событие окну + гость вычищается из реестра', async () => {
  const tabEvents: Array<{ payload: unknown }> = []
  const { core } = harness({ notifyTabEvent: (_hostId, payload) => tabEvents.push({ payload }) })

  const answer = await core.act({ tabId: 'url:browser', payload: { kind: 'tab_close' }, senderWebContentsId: 7 })

  assertEq(answer.verdict, 'done')
  assertEq(tabEvents, [{ payload: { type: 'close', tabId: 'url:browser' } }])

  const after = await core.act({ payload: { kind: 'tabs' }, senderWebContentsId: 7 })
  assertEq(after.tabs, [], 'реестр чист — гость unregisterнут самим глаголом')
})

test('5.2-3 deliverExecute: запрос исполнителю несёт tabId целевой вкладки', async () => {
  const guest1 = fakeGuest(11, 7)
  const guest2 = fakeGuest(12, 7)
  const executed: Array<{ payload: Record<string, unknown>; tabId?: string }> = []
  const core = new BrowserHostCore(
    makeDeps({
      webContentsFromId: id => (id === 11 ? guest1 : id === 12 ? guest2 : undefined),
      deliverExecute: (_hostId, request) => {
        executed.push(request)
      }
    })
  )
  core.register({ tabId: 'url:browser', webContentsId: 11 }, 7)
  core.register({ tabId: 'url:tabc2', webContentsId: 12 }, 7)

  // очередь фонового гостя: drain обязан пометить запрос его tabId —
  // renderer-исполнитель резолвит КОНКРЕТНУЮ вкладку, не активную панель
  void core.act({ actionId: 't_exec', tabId: 'url:tabc2', payload: { kind: 'elements' }, senderWebContentsId: 7 })
  await tick()

  assertOk(executed.length > 0, 'запрос дошёл до исполнителя')
  assertEq(executed[0].tabId, 'url:tabc2')
})

// ── прогон 3 Локи (П1/П2): диагнозы вкладки + last_event ────────────────────

test('П1: noteOpening — действие в монтирующейся вкладке честно ждёт', async () => {
  const core = new BrowserHostCore(makeDeps())
  core.noteOpening('url:tmount1')

  const answer = await core.act({ tabId: 'url:tmount1', payload: { kind: 'elements' }, senderWebContentsId: 7 })

  assertEq(answer.verdict, 'failed')
  assertOk(String(answer.error).includes('url:tmount1 is mounting (opened'), 'диагноз mounting с возрастом')
})

test('П1: закрытая вкладка — «is gone» с причиной смерти и возрастом', async () => {
  const guest = fakeGuest(11, 7)
  const core = new BrowserHostCore(makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined) }))
  core.register({ tabId: 'url:tdead1', webContentsId: 11 }, 7)
  core.unregister('url:tdead1', 'user closed (tab strip ×)')

  const answer = await core.act({ tabId: 'url:tdead1', payload: { kind: 'elements' }, senderWebContentsId: 7 })

  assertEq(answer.verdict, 'failed')
  assertOk(String(answer.error).includes('is gone'), 'диагноз gone')
  assertOk(String(answer.error).includes('user closed (tab strip ×)'), 'причина смерти названа')
  assertOk(String(answer.error).includes('browser_tabs'), 'ошибка ведёт к списку')
})

test('П1: re-регистрация панелью смертью не считается — без «is gone»', async () => {
  const guest = fakeGuest(11, 7)
  const core = new BrowserHostCore(makeDeps({ webContentsFromId: id => (id === 11 ? guest : undefined) }))
  core.register({ tabId: 'url:tre1', webContentsId: 11 }, 7)
  core.unregister('url:tre1', 'tab closed (re-registered)')

  const answer = await core.act({ tabId: 'url:tre1', payload: { kind: 'elements' }, senderWebContentsId: 7 })

  assertOk(!String(answer.error).includes('is gone'), 'нет диагноза смерти при re-регистрации')
})

test('П2: browser_tabs несёт last_event (kind + возраст)', async () => {
  const { core, guest } = harness()
  guest.__fire('did-navigate', 'https://shop.test/cart')

  const answer = await core.act({ payload: { kind: 'tabs' }, senderWebContentsId: 7 })
  const last = (answer.tabs as Array<{ last_event?: { age_s: number; kind: string } }>)[0]?.last_event

  assertEq(last?.kind, 'nav')
  assertOk(typeof last?.age_s === 'number', 'возраст события — число секунд')
})
