import { beforeEach, describe, expect, it, vi } from 'vitest'

import { $rightRailActiveTabId } from '@/store/layout'
import { closeRightRail, openPreview, type PreviewTarget } from '@/store/preview'

import { actOnActivePreview, actOnPreviewTab } from './preview-act'
import { SELECT_ALL_MODIFIERS } from './preview-drive'
import { registerPreviewInput } from './preview-input'
import { registerPreviewNav } from './preview-nav'
import { registerPreviewScriptRunner } from './preview-script-runner'

function urlTarget(url: string): PreviewTarget {
  return { kind: 'url', label: 'Browser', source: url, url }
}

describe('actOnActivePreview (pane bridge)', () => {
  // URL targets share the singleton Browser tab id, so anything a test
  // registers would answer the next one.
  let cleanups: Array<() => void> = []

  const openBrowserTab = () => {
    openPreview(urlTarget('https://example.com'), 'tool-result')

    return $rightRailActiveTabId.get()!
  }

  const withRunner = (runner: (code: string) => Promise<unknown>) =>
    cleanups.push(registerPreviewScriptRunner(openBrowserTab(), runner))

  beforeEach(() => {
    vi.useRealTimers()

    for (const cleanup of cleanups) {
      cleanup()
    }

    cleanups = []
    closeRightRail()
    window.localStorage.clear()
  })

  it('tells the agent to open a page when no live pane is behind the tab', async () => {
    const result = await actOnActivePreview({ kind: 'elements' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('open_preview')
  })

  it('injects the engine and returns the page’s answer', async () => {
    let injected = ''

    withRunner(async code => {
      injected = code

      return JSON.stringify({ acted: 'clicked button "Save"', success: true })
    })

    const result = await actOnActivePreview({ kind: 'click', ref: '@e1' })

    expect(result).toMatchObject({ acted: 'clicked button "Save"', success: true })
    // Self-contained payload: the engine source and the action travel together,
    // and the holder keeps refs alive across calls on the same page.
    expect(injected).toContain('__hermesActHolder')
    expect(injected).toContain('"ref":"@e1"')
  })

  it('re-inventories after a mutating action so the next ref is current', async () => {
    const actions: string[] = []

    withRunner(code => {
      // Stand in for the guest page: run the script's own settle/rescan shape
      // by answering each act() call in order.
      actions.push(...(code.match(/"kind":"(\w+)"/g) ?? []))

      return Promise.resolve(
        JSON.stringify({
          acted: 'clicked',
          elements: [{ label: 'Log out', ref: '@e1', role: 'button', selector: '#out' }],
          success: true,
          url: 'https://example.com/app'
        })
      )
    })

    const result = await actOnActivePreview({ kind: 'click', ref: '@e1' })

    expect(result.elements?.[0].label).toBe('Log out')
    expect(result.url).toBe('https://example.com/app')
  })

  it('does not pay the settle delay for a plain inventory', async () => {
    let injected = ''
    withRunner(async code => {
      injected = code

      return JSON.stringify({ elements: [], success: true })
    })

    await actOnActivePreview({ kind: 'elements' })

    expect(injected).toContain('0 <= 0')
  })

  it('reports a page that answers with nothing', async () => {
    withRunner(async () => '')

    expect((await actOnActivePreview({ kind: 'click', ref: '@e1' })).error).toContain('did not answer')
  })

  /** A pane that answers the locate trip with a fixed on-screen point, and the
   *  read-back trip with an empty inventory. Returns the input spy and every
   *  script the pane was asked to run. */
  const withDrivenPane = () => {
    const tabId = openBrowserTab()
    const send = vi.fn()
    const scripts: string[] = []

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        scripts.push(code)

        return code.includes('"kind":"locate"')
          ? JSON.stringify({ acted: 'looking at button "Save"', point: { x: 120, y: 80 }, success: true })
          : // `hit` is the page's witness that the real pointerdown arrived.
            JSON.stringify({ elements: [], hit: { tag: 'BUTTON', trusted: true }, success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send }))

    return { scripts, send }
  }

  const sentTypes = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map(([event]) => event.type)

  // Round 4's root cause, as a unit contract: the pane's css pixels and the
  // input channel's pixels are different systems whenever any zoom along the
  // chain isn't 1, and the aim must be solved from where probe moves LAND —
  // never from an assumed factor. The mock pane reports a 0.9×/offset mapping;
  // the click must be sent through it, not around it.
  it('aims through the solved css→input calibration, not the raw page point', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at button "Save"', point: { x: 300, y: 100 }, success: true })
        }

        if (code.includes('__hermesCalib')) {
          // Probes sent to input (150,120) and (350,280) report landing at
          // css (135,120) and (315,248): x scaled 0.9, y scaled 0.8 with a
          // +24 offset. Solving this by hand: a target at css (300,100) must
          // be aimed at input (333, 95).
          return JSON.stringify({ moves: [{ x: 135, y: 120 }, { x: 315, y: 248 }] })
        }

        return JSON.stringify({ elements: [], hit: { tag: 'BUTTON', trusted: true }, success: true })
      })
    )
    cleanups.push(
      registerPreviewInput(tabId, {
        focus: vi.fn(),
        send,
        viewSize: () => ({ height: 400, width: 500 })
      })
    )

    await actOnActivePreview({ kind: 'click', ref: '@e1' })

    const events = send.mock.calls.map(([event]) => event)

    // Warm-up first (give the guest a pointer entry), then the two probe
    // moves at the element's 30%/70% interior points, each a frame apart so
    // Chromium's input pipeline cannot coalesce them into one sample.
    expect(events.filter(event => event.type === 'mouseMove').slice(0, 3)).toEqual([
      { type: 'mouseMove', x: 2, y: 2 },
      { type: 'mouseMove', x: 150, y: 120 },
      { type: 'mouseMove', x: 350, y: 280 }
    ])
    // And the click landed at the SOLVED point, not the raw css point.
    expect(events.find(event => event.type === 'mouseDown')).toMatchObject({ x: 333, y: 95 })
  })

  it('falls back to the raw point when the calibration witness stays silent', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code =>
        code.includes('"kind":"locate"')
          ? JSON.stringify({ acted: 'looking at button "Save"', point: { x: 120, y: 80 }, success: true })
          : JSON.stringify({ moves: [] })
      )
    )
    cleanups.push(
      registerPreviewInput(tabId, {
        focus: vi.fn(),
        send,
        viewSize: () => ({ height: 400, width: 500 })
      })
    )

    await actOnActivePreview({ kind: 'click', ref: '@e1' })

    // Degenerate solve → identity aim; never a divide-by-nothing jump.
    expect(send.mock.calls.map(([event]) => event).find(event => event.type === 'mouseDown')).toMatchObject({
      x: 120,
      y: 80
    })
  })

  // Round 6's poisoned solve, as a contract: 1.87x/-0.54y (an inverted Y from
  // samples that were not ours) sailed through the old |s|>0.05 check and sent
  // the pointer off-screen. A solve outside positive human range is rejected
  // wholesale — aim unscaled, let the miss verdict catch the rest.
  it('rejects a poisoned solve and aims unscaled rather than off-screen', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at button "Save"', point: { x: 300, y: 100 }, success: true })
        }

        if (code.includes('__hermesCalib')) {
          // Inverted Y + wild offsets: not from our probes.
          return JSON.stringify({ moves: [{ x: 135, y: 120 }, { x: 510, y: 34 }] })
        }

        return JSON.stringify({ elements: [], hit: { tag: 'BUTTON', trusted: true }, success: true })
      })
    )
    cleanups.push(
      registerPreviewInput(tabId, {
        focus: vi.fn(),
        send,
        viewSize: () => ({ height: 400, width: 500 })
      })
    )

    const result = await actOnActivePreview({ kind: 'click', ref: '@e1' })

    // Unscaled aim: the raw css point, and no 'aim' telemetry (no solve).
    expect(send.mock.calls.map(([event]) => event).find(event => event.type === 'mouseDown')).toMatchObject({
      x: 300,
      y: 100
    })
    expect(result.note ?? '').not.toContain('aim')
  })

  // A pointerdown on HTML/BODY is an unambiguous miss — the same recovery
  // typing proved: one scripted activation, honestly labelled.
  it('recovers a click through the in-page fallback when the pointer lands on the background', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at link "Repo"', point: { x: 300, y: 500 }, success: true })
        }

        if (code.includes('"kind":"click"')) {
          return JSON.stringify({ acted: 'clicked link "Repo"', success: true })
        }

        return JSON.stringify({ elements: [], hit: { tag: 'HTML', trusted: true }, success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    const result = await actOnActivePreview({ kind: 'click', ref: '@e1' })

    expect(result).toMatchObject({ success: true })
    expect(result.note).toContain('in-page fallback')
  })

  it('keeps the honest miss verdict when the scripted click retry also fails', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at link "Repo"', point: { x: 300, y: 500 }, success: true })
        }

        if (code.includes('"kind":"click"')) {
          return JSON.stringify({ error: 'no such element', success: false })
        }

        return JSON.stringify({ elements: [], hit: { tag: 'BODY', trusted: true }, success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    const result = await actOnActivePreview({ kind: 'click', ref: '@e1' })

    expect(result).toMatchObject({ success: false })
    expect(result.error).toContain('pointer missed the target')
  })

  it('clicks with real input, walking the pointer to where the page said', async () => {
    const { send } = withDrivenPane()

    const result = await actOnActivePreview({ kind: 'click', ref: '@e1' })
    const types = sentTypes(send)

    // Stepped rather than teleported: a page learns it is hovered from a stream
    // of moves, and one jump to the target skips everything in between.
    expect(types.filter(type => type === 'mouseMove').length).toBeGreaterThan(1)
    expect(types).toContain('mouseDown')
    expect(types).toContain('mouseUp')
    expect(send.mock.calls.map(([event]) => event).find(event => event.type === 'mouseDown')).toMatchObject({
      x: 120,
      y: 80
    })
    expect(result.acted).toBe('clicked button "Save"')
  })

  // Раунд 9, класс 2 / Ozon: прицел честный, но между locate и кликом layout
  // сдвинулся — получатель не цель. Один повтор по свежей позиции.
  it('re-aims once when the click receiver is not the target — layout shifted', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()
    let finishTrips = 0
    let locateTrips = 0

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        if (code.includes('"kind":"locate"')) {
          locateTrips++

          return JSON.stringify({ acted: 'looking at link "См. также"', point: { x: 100, y: 60 }, success: true })
        }

        finishTrips++

        return JSON.stringify({
          elements: [],
          hit: { tag: 'DIV', trusted: true },
          hitOnTarget: finishTrips === 1 ? false : undefined,
          success: true
        })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send }))

    const result = await actOnActivePreview({ kind: 'click', ref: '@e9' })

    expect(locateTrips).toBe(2)
    expect(finishTrips).toBe(2)
    expect(result.success).toBe(true)
    expect(result.note).toContain('re-aimed')
  })

  it('fails honestly when the re-aimed click still misses the target', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code =>
        code.includes('"kind":"locate"')
          ? JSON.stringify({ acted: 'looking at button "Сегодня"', point: { x: 200, y: 90 }, success: true })
          : JSON.stringify({ elements: [], hit: { tag: 'FOOTER', trusted: true }, hitOnTarget: false, success: true })
      )
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    const result = await actOnActivePreview({ kind: 'click', ref: '@e2' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('keeps shifting')
  })

  // Раунд 9, БАГ A: press не-печатной клавиши не должен вставлять литерал.
  // Раунд 11 / Ozon: submit уносит страницу раньше finish-проверки, если
  // реальный ввод вставил у каретки. Проба ДО Enter, репар in-page, потом Enter.
  it('repairs a mid-inserted type through the in-page path BEFORE the submit Enter', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()
    const calls: string[] = []

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        calls.push(
          (code.includes('landedExact') ? 'P' : '-') +
            (code.includes('"kind":"locate"') ? 'L' : '-') +
            (code.includes('"kind":"type"') ? 'T' : '-') +
            ':' + code.length
        )

        // Проба отличается уникальным маркером wait(80): у неё есть и
        // landedExact, и вложенный locate — пересечение флагов путает ветки.
        if (code.includes('wait(80)')) {
          // буквы дошли, но у каретки — не ровно
          return JSON.stringify({ landedExact: false })
        }

        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at input "Поиск"', point: { x: 90, y: 30 }, success: true, typable: true })
        }

        // scripted-замена и finish
        return JSON.stringify({ elements: [], hit: { tag: 'INPUT', trusted: true }, success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send }))

    const result = await actOnActivePreview({ kind: 'type', ref: '@e1', submit: true, text: 'плов' })

    // проба была, репар был, и Enter ушёл ПОСЛЕ репара
    // проба была, репар был, и Enter ушёл
    const probeIndex = calls.findIndex(c => c.startsWith('PL'))
    const repairIndex = calls.findIndex(c => c.startsWith('--T'))

    expect(probeIndex).toBeGreaterThan(-1)
    expect(repairIndex).toBeGreaterThan(probeIndex)

    const enterIndex = send.mock.calls.findIndex(([event]) => event.type === 'keyDown' && event.keyCode === 'Enter')

    expect(enterIndex).toBeGreaterThan(-1)
    expect(result.success).toBe(true)
  })

  it('skips the repair when the typed text is already exact before Enter', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()
    let scriptedRan = false

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at input "Поиск"', point: { x: 90, y: 30 }, success: true, typable: true })
        }

        if (code.includes('landedExact')) {
          return JSON.stringify({ landedExact: true })
        }

        // любой другой не-probe не-locate скрипт = scripted-репар
        scriptedRan = true

        return JSON.stringify({ elements: [], hit: { tag: 'INPUT', trusted: true }, success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send }))

    await actOnActivePreview({ kind: 'type', ref: '@e1', submit: true, text: 'плов' })

    expect(scriptedRan).toBe(false)
    expect(send.mock.calls.some(([event]) => event.keyCode === 'Enter')).toBe(true)
  })

  // Раунд 11 (зеркало CDP-пути, Wikipedia #searchInput): страница ПЕРЕСОЗДАЛА
  // поле между вводом и finish-чтением — прицельный узел снят и пуст
  // (landedExact=false), но текст живёт в новом узле (landed=true). Свежий
  // resolve подтверждает — success без репара; репар остаётся для настоящих
  // полу-посадок.
  it('keeps success when the page rebuilt the field and a fresh resolve confirms the text', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()
    let scriptedRan = false

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        // Проба (wait(80)) различима с finish: проверяем первой — она несёт
        // и вложенный locate, и landedExact одновременно.
        if (code.includes('wait(80)')) {
          return JSON.stringify({ landedExact: true })
        }

        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at input "Поиск"', point: { x: 90, y: 30 }, success: true, typable: true })
        }

        if (code.includes('landedExact')) {
          return JSON.stringify({
            elements: [],
            hit: { tag: 'INPUT', trusted: true },
            landed: true,
            landedExact: false,
            success: true
          })
        }

        // любой другой скрипт = scripted-репар — его быть не должно
        scriptedRan = true

        return JSON.stringify({ elements: [], success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send }))

    const result = await actOnActivePreview({ kind: 'type', ref: '@e1', text: 'плов' })

    expect(result.success).toBe(true)
    expect(result.note).toContain('rebuilt')
    expect(scriptedRan).toBe(false)
  })

  it('activates a button with a real click when Enter is pressed on it (#live round 9)', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code =>
        code.includes('"kind":"locate"')
          ? JSON.stringify({ acted: 'looking at button "OK"', point: { x: 60, y: 40 }, success: true })
          : JSON.stringify({ elements: [], success: true })
      )
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send }))

    await actOnActivePreview({ kind: 'press', ref: '@e5', key: 'Enter' })

    const types = sentTypes(send)

    expect(types).toContain('mouseDown')
    expect(types).toContain('mouseUp')
    expect(types.filter(type => type === 'keyDown')).toHaveLength(0)
  })

  it('presses non-printing keys without a char phase — no literal «Arr»', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code =>
        code.includes('"kind":"locate"')
          ? JSON.stringify({
              acted: 'looking at input "Search"',
              point: { x: 40, y: 20 },
              success: true,
              typable: true
            })
          : JSON.stringify({ elements: [], success: true })
      )
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send }))

    await actOnActivePreview({ kind: 'press', ref: '@e1', key: 'ArrowLeft' })

    const events = send.mock.calls.map(([event]) => event)

    expect(events.filter(event => event.type === 'char')).toHaveLength(0)
    expect(events.find(event => event.type === 'keyDown')).toMatchObject({ keyCode: 'Left' })
    expect(events.find(event => event.type === 'keyUp')).toMatchObject({ keyCode: 'Left' })
  })

  it('types by pressing keys, after the platform select-all chord', async () => {
    const { scripts, send } = withDrivenPane()

    await actOnActivePreview({ kind: 'type', ref: '@e1', submit: true, text: 'hi' })

    const events = send.mock.calls.map(([event]) => event)
    const chars = events.filter(event => event.type === 'char').map(event => event.keyCode)

    // One click to focus — NOT a triple-click: that is a pointer gesture, so
    // it grabs the paragraph under the cursor whenever the target turns out
    // not to be a field, and the agent was leaving pages with their body text
    // highlighted.
    expect(events.filter(event => event.type === 'mouseDown').map(event => event.clickCount)).toEqual([1])
    // Select-all is the PLATFORM's real chord — exactly one modifier, ⌘A on a
    // Mac and ⌃A elsewhere. The original sent ['control', 'meta'] together
    // (⌃⌘A, nobody's select-all), which fields ignored and typing landed
    // mid-value (#live "electronnous").
    expect(SELECT_ALL_MODIFIERS).toHaveLength(1)
    expect(SELECT_ALL_MODIFIERS[0] === 'meta' || SELECT_ALL_MODIFIERS[0] === 'control').toBe(true)
    expect(events.filter(event => event.type === 'keyDown' && event.keyCode === 'a')[0]).toMatchObject({
      modifiers: [...SELECT_ALL_MODIFIERS]
    })
    // REGRESSION GUARD (round 3): no script may run between the click and the
    // keystrokes — an executeJavaScript round-trip there broke char delivery
    // entirely, every type answering success into an empty field. Scripts are
    // fine before (locate) and after (finish); setSelectionRange in one means
    // the hot path grew a round-trip again.
    expect(scripts.some(code => code.includes('setSelectionRange'))).toBe(false)
    // Nothing but the text and the submit Enter may reach the char phase —
    // a select-all that typed a literal 'a' would show up here.
    expect(chars).toEqual(['h', 'i', 'Enter'])
  })

  // Round 3's core failure mode: the keystrokes were sent, the page answered,
  // and the finish reported success — over a field that never received the
  // text. The `landed` postcondition turns that into an honest failure the
  // model can act on instead of a fabricated state. The in-page fallback gets
  // ONE try first (#live round 5); when IT fails too, the honest failure is
  // the answer.
  it('fails honestly when the typed text did not land and the in-page fallback fails too', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at textbox "Search"', point: { x: 40, y: 20 }, success: true })
        }

        if (code.includes('"kind":"type"')) {
          return JSON.stringify({ error: 'no such field', success: false })
        }

        return JSON.stringify({ elements: [], hit: { tag: 'INPUT', trusted: true }, landed: false, success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    const result = await actOnActivePreview({ kind: 'type', ref: '@e1', text: 'hermes' })

    expect(result).toMatchObject({ success: false })
    expect(result.error).toContain('did not land')
  })

  // And when the fallback DOES land the text (engine's in-page typing does not
  // care about the pointer's aim), the action succeeds and SAYS which path
  // typed — the model must know the difference between keystrokes and script.
  it('recovers a type through the in-page fallback when the aim cannot focus the field', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        if (code.includes('"kind":"locate"')) {
          return JSON.stringify({ acted: 'looking at textbox "Search"', point: { x: 40, y: 20 }, success: true })
        }

        if (code.includes('"kind":"type"')) {
          return JSON.stringify({ acted: 'typed into textbox "Search"', success: true })
        }

        return JSON.stringify({ elements: [], hit: { tag: 'INPUT', trusted: true }, landed: false, success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    const result = await actOnActivePreview({ kind: 'type', ref: '@e1', submit: true, text: 'hermes' })

    expect(result).toMatchObject({ success: true })
    expect(result.note).toContain('in-page fallback')
  })

  it('still succeeds for a type when the pane answers the older shape (no landed field)', async () => {
    const { send } = withDrivenPane()

    const result = await actOnActivePreview({ kind: 'type', ref: '@e1', text: 'hi' })

    expect(result).toMatchObject({ success: true })
    expect(send.mock.calls.map(([event]) => event).some(event => event.type === 'char')).toBe(true)
  })

  it('hovers by walking the pointer over and leaving it there', async () => {
    const { send } = withDrivenPane()

    const result = await actOnActivePreview({ kind: 'hover', ref: '@e1' })
    const types = sentTypes(send)

    expect(types).toContain('mouseMove')
    // The whole request is "be on it" — a click here would open the dropdown the
    // agent was trying to reveal, or worse, activate it.
    expect(types).not.toContain('mouseDown')
    expect(result.acted).toBe('hovered over button "Save"')
  })

  // The witness only speaks for verbs that put the button down. Demanding one
  // from a key press reported every press as a failure.
  it('does not expect a click witness from a verb that never clicks', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code =>
        code.includes('"kind":"locate"')
          ? JSON.stringify({ acted: 'looking at textbox "Search"', point: { x: 40, y: 20 }, success: true })
          : JSON.stringify({ elements: [], hit: null, success: true })
      )
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    for (const action of [
      { key: 'Escape', kind: 'press', ref: '@e1' },
      { kind: 'hover', ref: '@e1' }
    ]) {
      expect(await actOnActivePreview(action)).toMatchObject({ success: true })
    }
  })

  // The witness dies with the document that armed it, so a submit that
  // navigated reads back from the NEW page as "no pointer ever landed" —
  // indistinguishable from a swallowed click unless the URL is checked.
  // Reporting the navigation as failure sent the model retrying an action
  // that had already happened (#live 14.10: type+submit on Google).
  const withWitnessPane = (urls: { finish: string; locate: string; witness: unknown }) => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code =>
        code.includes('"kind":"locate"')
          ? JSON.stringify({
              acted: 'looking at textbox "Search"',
              point: { x: 40, y: 20 },
              success: true,
              url: urls.locate
            })
          : JSON.stringify({ elements: [], hit: urls.witness, success: true, url: urls.finish })
      )
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))
  }

  it('counts a lost witness as success when the URL moved — the submit navigated', async () => {
    withWitnessPane({
      finish: 'https://www.google.com/search?q=hermes',
      locate: 'https://www.google.com/',
      witness: null
    })

    const result = await actOnActivePreview({ kind: 'type', ref: '@e1', submit: true, text: 'hermes' })

    expect(result).toMatchObject({ note: expect.stringContaining('navigating'), success: true })
  })

  it('counts a mid-action rejection as navigation when the page cannot even ping — transport timing exposed this', async () => {
    // The document died WHILE the settle script was in flight: instead of a
    // silent timeout the runner REJECTS, and every later trip rejects too.
    // That is "the page navigated", not "the page refused" — the false
    // negative the BrowserHost transport's few-millisecond shift uncovered.
    const tabId = openBrowserTab()
    let calls = 0

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        calls++

        if (calls === 1) {
          return JSON.stringify({
            acted: 'looking at textbox "Search"',
            point: { x: 40, y: 20 },
            success: true,
            url: 'https://www.google.com/'
          })
        }

        throw new Error('An object could not be cloned.')
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    const result = await actOnActivePreview({ kind: 'type', ref: '@e1', submit: true, text: 'hermes' })

    expect(result).toMatchObject({ note: expect.stringContaining('navigating'), success: true })
  })

  it('still reports a lost witness on an unmoved page — that input really never landed', async () => {
    withWitnessPane({
      finish: 'https://www.google.com/',
      locate: 'https://www.google.com/',
      witness: null
    })

    const result = await actOnActivePreview({ kind: 'click', ref: '@e1' })

    expect(result).toMatchObject({ success: false })
    expect(result.error).toContain('never reached the page')
  })

  it('scrolls by wheeling for real, not by scripting the page', async () => {
    const tabId = openBrowserTab()
    const send = vi.fn()
    let scripted = false

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code => {
        scripted ||= code.includes('"kind":"scroll"')

        return code.includes('scrollHeight')
          ? JSON.stringify({ page: 700, point: { x: 500, y: 400 }, span: 4_000, success: true })
          : JSON.stringify({ elements: [], success: true })
      })
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send }))

    await actOnActivePreview({ kind: 'scroll' })

    const wheels = send.mock.calls.map(([event]) => event).filter(event => event.type === 'mouseWheel')

    // A stream of notches, not one delta: scroll-linked headers and lazy loaders
    // only react to the events, so a scripted scrollBy leaves them asleep.
    expect(wheels.length).toBeGreaterThan(1)
    // Electron's wheel delta is wheelDelta-signed, so scrolling DOWN is negative.
    expect(wheels.every(event => event.deltaY < 0)).toBe(true)
    expect(scripted).toBe(false)
  })

  it('says so plainly when the page has nothing to scroll', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async () =>
        JSON.stringify({ page: 700, point: { x: 500, y: 400 }, span: 0, success: true })
      )
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    expect(await actOnActivePreview({ kind: 'scroll' })).toMatchObject({ note: expect.stringContaining('nothing to scroll') })
  })

  it('fails loudly when the pointer input never reaches the page', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code =>
        code.includes('"kind":"locate"')
          ? JSON.stringify({ acted: 'looking at button "Save"', point: { x: 12, y: 8 }, success: true })
          : JSON.stringify({ elements: [], hit: null, success: true })
      )
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    const result = await actOnActivePreview({ kind: 'click', ref: '@e1' })

    // Everything else about this action travels on the script channel and would
    // report success whether or not a single event landed.
    expect(result.success).toBe(false)
    expect(result.error).toContain('never reached the page')
  })

  it('says so when the overlay itself swallowed the click', async () => {
    const tabId = openBrowserTab()

    cleanups.push(
      registerPreviewScriptRunner(tabId, async code =>
        code.includes('"kind":"locate"')
          ? JSON.stringify({ acted: 'looking at button "Save"', point: { x: 12, y: 8 }, success: true })
          : JSON.stringify({ elements: [], hit: { tag: 'HERMES-WATCH', trusted: true }, success: true })
      )
    )
    cleanups.push(registerPreviewInput(tabId, { focus: vi.fn(), send: vi.fn() }))

    expect((await actOnActivePreview({ kind: 'click', ref: '@e1' })).note).toContain('overlay intercepted')
  })

  it('falls back to scripted events when the pane exposes no input channel', async () => {
    let injected = ''

    withRunner(async code => {
      injected = code

      return JSON.stringify({ acted: 'clicked', success: true })
    })

    await actOnActivePreview({ kind: 'click', ref: '@e1' })

    // The one-trip shape: the engine both acts and re-reads, no locate handshake.
    expect(injected).toContain('"kind":"click"')
    expect(injected).not.toContain('"kind":"locate"')
  })

  it('routes history verbs to the pane instead of the guest page', async () => {
    const back = vi.fn()
    const runner = vi.fn()

    const tabId = openBrowserTab()
    cleanups.push(registerPreviewNav(tabId, { back, forward: vi.fn(), reload: vi.fn() }))
    cleanups.push(registerPreviewScriptRunner(tabId, runner))

    const result = await actOnActivePreview({ kind: 'back' })

    expect(back).toHaveBeenCalledOnce()
    expect(runner).not.toHaveBeenCalled()
    expect(result.success).toBe(true)
    expect(result.note).toContain('elements')
  })

  it('reports history verbs with no pane to drive', async () => {
    expect((await actOnActivePreview({ kind: 'reload' })).error).toContain('open_preview')
  })
})

describe('actOnPreviewTab (фаза 5.2-3: вкладки)', () => {
  let cleanups: Array<() => void> = []

  beforeEach(() => {
    for (const cleanup of cleanups) {
      cleanup()
    }

    cleanups = []
    closeRightRail()
    window.localStorage.clear()
  })

  it('действует в ФОНОВОЙ вкладке по tabId, не трогая активную', async () => {
    // активная — традиционная вкладка браузера (без раннера: любое действие
    // в ней сейчас падает «open_preview»)
    openPreview(urlTarget('https://active.test'), 'tool-result')
    // фоновая вкладка агента: свой id, панель не переехала
    openPreview(urlTarget('https://background.test'), 'tool-result', { background: true, id: 'url:tbg1' })

    const ran: string[] = []
    cleanups.push(
      registerPreviewScriptRunner('url:tbg1', async code => {
        ran.push(code.slice(0, 20))

        return JSON.stringify({ success: true, snapshot: '- button "BG" [ref=e1]' })
      })
    )

    const result = await actOnPreviewTab('url:tbg1', { kind: 'elements' })

    expect(result.success).toBe(true)
    expect(ran.length).toBeGreaterThan(0)

    // активная вкладка не задета: без tabId — прежняя семантика «активная»,
    // а у неё нет раннера → честная ошибка, а не прыжок в фоновую
    const active = await actOnPreviewTab(undefined, { kind: 'elements' })
    expect(active.success).toBe(false)
    expect(active.error).toContain('open_preview')
  })

  it('незарегистрированная вкладка — честный отказ с её id', async () => {
    const result = await actOnPreviewTab('url:missing1', { kind: 'elements' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('url:missing1')
  })
})
