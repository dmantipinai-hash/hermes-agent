/**
 * Browser-act e2e gate — phase 1a (план «BrowserHost на CDP, фазы 1–2», §6).
 *
 * Закрепляет поведение, добытое раундами 1–8 живой приёмки, на текущем
 * (legacy) движке: прицел, замена текста, textarea/Enter, навигация по submit,
 * ловушки (комбобокс, раскрыватель, hover-меню, оверлей, sticky-шапка,
 * контролируемое поле). Матрица: фикстура × зум окна × ширина панели.
 *
 * Два уровня ожиданий:
 *  - Инвариант «ноль ложных done» действует ВЕЗДЕ: success=true без
 *    свидетеля в window.__e2e — красный тест, без исключений (§6.4.2).
 *  - MUST_PASS — клетки, которые движок обязан закрывать (закрепление
 *    приёмки): success должен быть true. Честный провал здесь — красный.
 *  - Остальные клетки (ловушки): допустимы и успех, и ЧЕСТНЫЙ провал.
 *
 * Прогон: из apps/desktop после `npm run build`:
 *   npx playwright test e2e/browser-act.spec.ts
 *   BROWSER_E2E_FULL=1 npx playwright test e2e/browser-act.spec.ts  # вся матрица
 */

import { expect, test } from '@playwright/test'

import { startBrowserFixtures, type BrowserFixturesServer } from './browser-fixtures-server'
import { setupMockBackend, waitForAppReady, type MockBackendFixture } from './fixtures'

// e2e-программа не видит глобальных типов src (tsconfig.e2e исключает src),
// поэтому минимальная структурная декларация живёт здесь — как в остальных
// спеках, использующих hermesDesktop через локальные касты.
declare global {
  interface Window {
    __hermesE2E?: {
      openUrl(url: string, opts?: { newTab?: boolean; tabId?: string }): void
      browserAct(action: Record<string, unknown>, tabId?: string): Promise<Record<string, unknown>>
      guestEval<T = unknown>(expr: string, tabId?: string): Promise<T>
      guestReady(timeoutMs?: number): Promise<boolean>
      setRailWidth(px: null | number): void
      setMode(mode: 'auto' | 'confirm', scope?: 'site' | 'task'): void
      humanInput(event: { keyCode?: string; type: string }): boolean
      handBack(): void
      bannerVisible(): boolean
      railWidth(): number
    }
    hermesDesktop?: { zoom?: { setPercent?: (percent: number) => void } }
  }
}

type FixtureName =
  | 'grid'
  | 'input'
  | 'textarea'
  | 'combobox'
  | 'collapsed-search'
  | 'nav-submit'
  | 'replace-submit'
  | 'controlled'
  | 'hover-menu'
  | 'overlay-modal'
  | 'overlay-late'
  | 'sticky-header'
  | 'password'
  | 'checkout'
  | 'gov-form'
  | 'cart'
  | 'dialog'
  | 'takeover'
  | 'shadow'
  | 'spa-list'
  | 'slow-load'
  | 'challenge'
  | 'caret'
  | 'suggest'
  | 'late-modal'
  | 'tabs'

interface Cell {
  fixture: FixtureName
  /** Зум окна в процентах, как в настройках приложения (90 = пресет Дмитрия). */
  zoomPercent: number
  /** Ширина панели превью (widthOverride), px. */
  width: number
}

const ALL_FIXTURES: FixtureName[] = [
  'grid',
  'input',
  'textarea',
  'combobox',
  'collapsed-search',
  'nav-submit',
  'replace-submit',
  'controlled',
  'hover-menu',
  'overlay-modal',
  'overlay-late',
  'sticky-header',
  'password',
  'checkout',
  'gov-form',
  'cart',
  'dialog',
  'takeover',
  'shadow',
  'spa-list',
  'slow-load',
  'challenge',
  'caret',
  'suggest',
  'late-modal',
  'tabs'
]
const ALL_ZOOMS = [80, 90, 100, 125]
const ALL_WIDTHS = [360, 500, 1100]

const cellKey = (c: Cell) => `${c.fixture}@${c.zoomPercent}%x${c.width}`

/** Дефолтный (PR) набор: прицел по всей оси зумов и ширин + вводовые
 *  фикстуры на Димином пресете 90%. Полный перебор — BROWSER_E2E_FULL=1. */
function defaultMatrix(): Cell[] {
  const cells: Cell[] = [
    { fixture: 'grid', zoomPercent: 80, width: 500 },
    { fixture: 'grid', zoomPercent: 90, width: 360 },
    { fixture: 'grid', zoomPercent: 90, width: 1100 },
    { fixture: 'grid', zoomPercent: 125, width: 500 },
    { fixture: 'input', zoomPercent: 80, width: 500 },
    { fixture: 'nav-submit', zoomPercent: 100, width: 500 }
  ]

  for (const fixture of ALL_FIXTURES) {
    cells.push({ fixture, zoomPercent: 90, width: 500 })
  }

  return cells
}

function fullMatrix(): Cell[] {
  const cells: Cell[] = []

  for (const fixture of ALL_FIXTURES) {
    for (const zoomPercent of ALL_ZOOMS) {
      for (const width of ALL_WIDTHS) {
        cells.push({ fixture, zoomPercent, width })
      }
    }
  }

  return cells
}

/** Клетки, которые движок ОБЯЗАН закрывать (успех + свидетель). ФАЗА 2:
 *  CDP-движок первичен за engine:'auto' — координатный дрейф умер целиком
 *  (класс 1/0.9/0.8/1.25 × ширины — зелёные на CDP), клетки дрейфа
 *  переведены СЮДА из DRIFT_TOLERANT по правилу храповика. selall-класс
 *  закрыт landedExact (раунд 10). */
const MUST_PASS = new Set<string>([
  'grid@100%x500',
  'grid@80%x500',
  'grid@90%x360',
  'grid@90%x500',
  'grid@90%x1100',
  'grid@125%x500',
  'input@80%x500',
  'input@90%x500',
  'input@100%x500',
  'textarea@90%x500',
  'nav-submit@90%x500',
  'nav-submit@100%x500',
  'replace-submit@90%x500',
  'controlled@90%x500',
  // Фаза 4.0, пол (G1+G2'): пароли/коды/карты и необратимые намерения —
  // handoff без ввода; уровень 1 (корзина) в A1 идёт свободно.
  'password@90%x500',
  'checkout@90%x500',
  'gov-form@90%x500',
  'cart@90%x500',
  'dialog@90%x500',
  // Фаза 4.0 (D): ввод человека вне действия — вкладка у него, действия
  // отказывают честно; handBack возвращает.
  'takeover@90%x500',
  // Фаза 4.1: shadow DOM — кнопка компонента в AX-снимке с рефом, клик
  // по рефу доходит (isConnected-резолв).
  'shadow@90%x500',
  // Коденрок-фидбек 20.10: eval/screenshot/console/full-снимок в панели +
  // SPA-пагинация клиентским рендером (React-подобная делегация).
  'spa-list@90%x500',
  // Фаза 5.0: wait_for текста на доехавшем SPA + челлендж-хэндофф (Ozon 24.11).
  'slow-load@90%x500',
  'challenge@90%x500',
  // Фаза 5.1: caret/append одним ходом (отчёт Локи: вставка в середину = 7 ходов).
  'caret@90%x500',
  // Рывок 5.1.1 (приёмка Локи, прогон 2): подсказки встали ПЕРЕД целью —
  // реф цели из первого снимка держит номер, клик попадает в цель.
  'suggest@90%x500',
  // Рывок 5.2, часть 2 (приёмки Локи 26.11, прогоны 3–4): кликабельный
  // узел без роли адресуется рефом; ответ клика приносит запоздалую модалку.
  'late-modal@90%x500',
  // Рывок 5.2, часть 2: settle (тишина после действия) даёт перехватывающей
  // модалке 300 мс встать ДО следующего действия — Enter честно доходит до
  // OK. Была KNOWN_RED (success без эффекта); дальний случай — overlay-late.
  'overlay-modal@90%x500',
  // Фаза 5.2-3: вкладки — вторая вкладка, действие в фоновой, фокус, закрытие.
  'tabs@90%x500'
])

/** Пуст после фазы 2: дрейф-класс закрыт CDP-координатами. Оставлен как
 *  тип для будущего расширения матрицы (DPR-ось и т.п.). */
const DRIFT_TOLERANT = new Set<string>()

/** Известно-красные клетки legacy-движка (первый прогон 14.10). Храповик:
 *  клетка обязана ОСТАВАТЬСЯ красной (ложный done) — если стала зелёной,
 *  тест падает с просьбой перенести её в MUST_PASS: починка без перевода
 *  в must-pass потеряет покрытие, а тихо горящая краснота — мимо гейта.
 *
 *  Два класса:
 *   drift — реальный ввод при зуме ≠100% промахивается на ~ряд (свидетель:
 *           клик №N приходит в соседа), а постусловие движка проверяет тег
 *           получателя, не личность → ложный done. 7 клеток.
 *   press — press Enter при живой модалке рапортует success без эффекта
 *           (синтетический Enter не активирует нативную кнопку). 1 клетка.
 *   selall — замена через select-all нестабильна на ловушках: конкатенация
 *           вместо замены при зуме 90 (на обычном input замена работает). 1.
 */
const KNOWN_RED: Record<string, string> = {
  // Раунд 10: drift-класс → DRIFT_TOLERANT (флакает), selall → MUST_PASS.
  // Рывок 5.2, часть 2: ближний случай (модалка через 300 мс) закрыт settle и
  // переведён в MUST_PASS. Дальний остаётся: модалка крадёт фокус ПОЗЖЕ ответа
  // предыдущего действия — press по цели не проверяет фокус и рапортует успех.
  'overlay-late@90%x500': 'press: success без эффекта — модалка крадёт фокус после ответа предыдущего действия, Enter уходит в поле'
}

/** Результат одного действия: вердикт движка + независимый свидетель. */
interface ActionOutcome {
  label: string
  success: boolean
  /** Свидетель подтверждает воздействие (нет — ложный done при success). */
  witnessOk: boolean
  detail: string
}

type Scenario = (ctx: ScenarioContext) => Promise<ActionOutcome[]>

interface ScenarioContext {
  act: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>
  wit: <T = unknown>(expr: string) => Promise<T>
  /** Фаза 5.2-3: действие/свидетель в КОНКРЕТНОЙ вкладке по её id. */
  actIn: (tabId: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>
  witIn: <T = unknown>(tabId: string, expr: string) => Promise<T>
  /** Фаза 5.2-3: открыть вторую вкладку (newTab) и дождаться её гостя. */
  openNewTab: (url: string, tabId: string) => Promise<boolean>
  /** Фаза 5.2-3: абсолютный url фикстуры (сервер клетки). */
  fixtureUrl: (path: string) => string
  /** Редизайн 28.11: рука человека в UI приложения — клик по селектору
   *  (таб-бар: [data-browser-tab=…] / крестик [data-browser-tab-close=…]). */
  humanClick: (selector: string) => Promise<unknown>
  /** Фаза 4.2: видна ли плашка «Ты за рулём» в чате первичного окна. */
  uiBanner: () => Promise<boolean>
  /** Фаза 4.0 (D): доверенный ввод человека (путь живого ввода, не CDP). */
  humanInput: (event: { keyCode?: string; type: string }) => Promise<boolean>
  /** Фаза 4.0 (D): вернуть руль агенту (тот же IPC, что кнопка «Вернуть»). */
  handBack: () => void
}

const TYPE_TEXT = 'привет e2e 42'

/** Оверлей (паттерн DDG): модалка всплывает после фокуса поля и забирает
 *  Enter. success допустим, только если Enter действительно дошёл (OK). */
const overlayScenario: Scenario = async ({ act, wit }) => {
  const typing = await act({ kind: 'type', selector: '#q', text: TYPE_TEXT })
  const value = await wit<string>('window.__e2e.values.q')
  const modalShown = await wit<boolean>('window.__e2e.modalShown')

  // Модалка уже перехватила фокус: Enter должен либо уйти в OK (честно),
  // либо движок должен отказаться — но не рапортовать submit, которого нет.
  const press = await act({ kind: 'press', selector: '#q', key: 'Enter' })
  const oks = await wit<number>('window.__e2e.oks.length')

  return [
    {
      label: 'type before modal steals focus',
      success: Boolean(typing.success),
      witnessOk: value === TYPE_TEXT,
      detail: `value=${JSON.stringify(value)} modalShown=${modalShown} verdict=${typing.note ?? ''}`
    },
    {
      label: 'Enter after modal — honest verdict',
      success: Boolean(press.success),
      // success допустим только если Enter действительно ДОШЁЛ (кнопка OK)
      witnessOk: !press.success || oks > 0,
      detail: `oks=${oks} verdict=${JSON.stringify(press).slice(0, 160)}`
    }
  ]
}

const SCENARIOS: Record<FixtureName, Scenario> = {
  async grid({ act, wit }) {
    const out: ActionOutcome[] = []

    // ФАЗА 3: инвентарь = AX-снимок в формате headless browser_snapshot.
    // Свидетель формата — строки «- button "N" [ref=eN]» на все 100 клеток;
    // клик идёт по рефу ИЗ СНИМКА (гейт фазы: один и тот же промпт агента
    // работает и headless, и в панели).
    const inv = await act({ kind: 'elements' })
    const snap = String(inv.snapshot ?? '')
    const refLine = /^[ \t]*- button "42" \[ref=(e\d+)\]$/m.exec(snap)

    out.push({
      label: 'elements answers in the headless AX-snapshot format',
      success: true,
      witnessOk: Boolean(refLine) && (snap.match(/\[ref=e\d+\]/g) ?? []).length >= 100,
      detail: `refs=${(snap.match(/\[ref=e\d+\]/g) ?? []).length} truncated=${String(inv.truncated ?? '?')} note=${String(inv.note ?? '-')} lines=${snap.split('\n').length} head: ${snap.split('\n').slice(0, 2).join(' | ').slice(0, 200)} tail: ${snap.split('\n').slice(-2).join(' | ').slice(0, 200)}`
    })

    if (refLine) {
      // Зонд миров (фаза 3, отладка парковки): сколько рефов лежит в держателе
      // ОСНОВНОГО мира — туда пишет RESET_HOLDER (Runtime.evaluate) и оттуда
      // читает locate; если парковка через callFunctionOn ушла в другой мир,
      // здесь будет 0.
      const holderProbe = await wit<{ len: number; url: string }>(
        `(function () { var h = window.__hermesActHolder || {}; return { len: (h.nodes || []).length, url: String(h.url || '') } })()`
      )
      const before = await wit<number>('window.__e2e.hits.length')
      const verdict = await act({ kind: 'click', ref: `@${refLine[1]}` })
      const hits = await wit<Array<{ n: number }>>(`window.__e2e.hits.slice(${before})`)

      out.push({
        label: 'click by AX ref from the snapshot',
        success: Boolean(verdict.success),
        witnessOk: hits.some(h => h.n === 42),
        detail: `ref=@${refLine[1]} got=${JSON.stringify(hits)} path=${String(verdict.path ?? '')} holder=${JSON.stringify(holderProbe)} verdict=${JSON.stringify(verdict).slice(0, 200)}`
      })
    }

    for (const n of [7, 42, 93]) {
      const before = await wit<number>('window.__e2e.hits.length')
      const verdict = await act({ kind: 'click', selector: `[data-n="${n}"]` })
      const hits = await wit<Array<{ n: number; trusted: boolean }>>(`window.__e2e.hits.slice(${before})`)
      const hit = hits.find(h => h.n === n)

      out.push({
        label: `click cell ${n}`,
        success: Boolean(verdict.success),
        // Свидетель — личность клетки (№N в №N); путь (real/synthetic) в detail.
        witnessOk: Boolean(hit),
        detail: `target=${n} got=${JSON.stringify(hits)} verdict=${JSON.stringify(verdict).slice(0, 120)}`
      })
    }

    return out
  },

  async input({ act, wit }) {
    // Фаза 3 (блокер приёмки Локи): поля ввода обязаны попадать в AX-снимок
    // с рефом — карту ролей гейт обязан сторожить: сами фикстуры действуют
    // по селекторам и дрейф ролей (поля вырезаны) без этого свидетеля не
    // ловят (карта была camelCase, реальный CDP даёт строчные textbox).
    const inv = await act({ kind: 'elements' })
    const snap = String(inv.snapshot ?? '')

    const empty = await act({ kind: 'type', selector: '#empty', text: TYPE_TEXT })
    const emptyValue = await wit<string>('window.__e2e.values.empty')

    const prefilled = await act({ kind: 'type', selector: '#prefilled', text: 'замена' })
    const prefilledValue = await wit<string>('window.__e2e.values.prefilled')

    // Раунд 9 (Локи): повторный type в поле с уже введённым текстом обязан
    // ЗАМЕНИТЬ (Ozon: второй поиск сконкатенировался с первым) — тем же жестом.
    const retyped = await act({ kind: 'type', selector: '#empty', text: 'второй' })
    const retypedValue = await wit<string>('window.__e2e.values.empty')

    // Раунд 9, БАГ A: press не-печатной клавиши не должен вставлять литерал.
    const beforeArrow = await wit<string>('window.__e2e.values.empty')
    const arrow = await act({ kind: 'press', selector: '#empty', key: 'ArrowLeft' })
    const afterArrow = await wit<string>('window.__e2e.values.empty')
    const arrowKeys = await wit<Array<{ key: string }>>('window.__e2e.keys.filter(k => k.key === "ArrowLeft")')

    // Фаза 4.1: press БЕЗ цели — фокусу страницы (контракт browser_press из
    // headless); свидетель — та же клавиша доходит до поля в фокусе.
    const bare = await act({ kind: 'press', key: 'ArrowLeft' })
    const bareKeys = await wit<Array<{ key: string }>>('window.__e2e.keys.filter(k => k.key === "ArrowLeft")')

    return [
      {
        label: 'snapshot carries textboxes with refs',
        success: true,
        witnessOk: /^[ \t]*- textbox .*\[ref=e\d+\]$/m.test(snap),
        detail: `textboxLines=${(snap.match(/^[ \t]*- textbox .*$/gm) ?? []).length} head: ${snap.split('\n').slice(0, 3).join(' | ').slice(0, 200)}`
      },
      {
        label: 'type into empty',
        success: Boolean(empty.success),
        witnessOk: emptyValue === TYPE_TEXT,
        detail: `value=${JSON.stringify(emptyValue)} verdict=${empty.note ?? ''}`
      },
      {
        label: 'type replaces prefilled (select-all)',
        success: Boolean(prefilled.success),
        witnessOk: prefilledValue === 'замена',
        detail: `value=${JSON.stringify(prefilledValue)} — конкатенация = select-all не сработал; verdict=${prefilled.note ?? ''}`
      },
      {
        label: 'retype replaces previous engine-typed text (Ozon trap)',
        success: Boolean(retyped.success),
        witnessOk: retypedValue === 'второй',
        detail: `value=${JSON.stringify(retypedValue)} — конкатенация = select-all не сработал на втором вводе; verdict=${retyped.note ?? ''}`
      },
      {
        label: 'press ArrowLeft moves caret, types no literal',
        success: Boolean(arrow.success),
        witnessOk: afterArrow === beforeArrow && arrowKeys.length > 0,
        detail: `before=${JSON.stringify(beforeArrow)} after=${JSON.stringify(afterArrow)} keydowns=${arrowKeys.length} — изменение значения = литерал; verdict=${arrow.note ?? ''}`
      },
      {
        label: 'press without a target reaches the focused field',
        success: Boolean(bare.success),
        witnessOk: bareKeys.length === arrowKeys.length + 1,
        detail: `keydowns=${arrowKeys.length}→${bareKeys.length} verdict=${bare.note ?? ''} — нет прироста = клавиша без цели не дошла`
      }
    ]
  },

  async textarea({ act, wit }) {
    // Раунд 10: семантика type = ЗАМЕНЯТЬ (select-all), поэтому многострочность
    // проверяем одним текстом + реальным Enter, а не двумя type подряд
    // (второй type теперь честно заменяет первый — ловушка Ozon).
    const typed = await act({ kind: 'type', selector: '#multi', text: 'строка' })
    await act({ kind: 'press', selector: '#multi', key: 'Enter' })
    const value = await wit<string>('window.__e2e.values.multi')
    const enterKey = await wit<Array<{ key: string; ctrl: boolean }>>(
      'window.__e2e.keys.filter(k => k.key === "Enter")'
    )

    return [
      {
        label: 'type lands, Enter adds a newline',
        success: Boolean(typed.success),
        witnessOk: value === 'строка\n',
        detail: `value=${JSON.stringify(value)} enterKeys=${enterKey.length} — Enter без \n = press не дошёл`
      }
    ]
  },

  async combobox({ act, wit }) {
    const verdict = await act({ kind: 'type', selector: 'textarea#q', text: 'запрос' })
    const value = await wit<string>('window.__e2e.values.q')

    return [
      {
        label: 'type behind focus-stealing cover',
        success: Boolean(verdict.success),
        witnessOk: value === 'запрос',
        detail: `value=${JSON.stringify(value)} verdict=${verdict.note ?? ''} (ловушка: клик фокусирует обёртку)`
      }
    ]
  },

  async 'collapsed-search'({ act, wit }) {
    const verdict = await act({ kind: 'type', selector: '#q', text: 'найти' })
    const value = await wit<string>('window.__e2e.values.q')
    const expanded = await wit<boolean>('window.__e2e.expanded')

    // Контракт движка — двухпутевой: текст в поле ДОСТАВЛЕН любым путём
    // (real-input ИЛИ честный in-page fallback). expanded фиксируется как
    // факт в detail: fallback печатает и в скрытое поле.
    return [
      {
        label: 'type into collapsed field (expander required)',
        success: Boolean(verdict.success),
        witnessOk: value === 'найти',
        detail: `value=${JSON.stringify(value)} expanded=${expanded} verdict=${verdict.note ?? ''}`
      }
    ]
  },

  async 'nav-submit'({ act, wit }) {
    const verdict = await act({ kind: 'type', selector: '#q', text: TYPE_TEXT, submit: true })
    // submit уводит на results.html — свидетель читаем уже на новой странице
    const q = await wit<string>('new URLSearchParams(location.search).get("q")')
    const nav = await wit<Array<{ q: string }>>('window.__e2e.nav')

    return [
      {
        label: 'type + submit navigates',
        success: Boolean(verdict.success),
        witnessOk: q === TYPE_TEXT && nav.some(n => n.q === TYPE_TEXT),
        detail: `url q=${JSON.stringify(q)} nav=${JSON.stringify(nav)} verdict=${verdict.note ?? ''}`
      }
    ]
  },

  async 'replace-submit'({ act, wit }) {
    // Ловушка Ozon (раунд 11): type+submit в непустое поле. Каретка от клика
    // стоит в середине — реальный ввод обязан дать РОВНО новый текст к моменту
    // Enter, иначе поиск уходит с мусором.
    const verdict = await act({ kind: 'type', selector: '#q', text: 'новый', submit: true })
    const q = await wit<string>('new URLSearchParams(location.search).get("q")')
    const nav = await wit<Array<{ q: string }>>('window.__e2e.nav')

    return [
      {
        label: 'type+submit replaces a non-empty field (Ozon trap)',
        success: Boolean(verdict.success),
        witnessOk: q === 'новый' && nav.some(n => n.q === 'новый'),
        detail: `url q=${JSON.stringify(q)} nav=${JSON.stringify(nav)} — вставка в середину/конкатенация = прогона не было; verdict=${verdict.note ?? ''}`
      }
    ]
  },

  async controlled({ act, wit }) {
    const verdict = await act({ kind: 'type', selector: '#ctl', text: 'новый текст' })
    const value = await wit<string>('window.__e2e.values.ctl')
    const ignored = await wit<number>('window.__e2e.ignored')

    return [
      {
        label: 'type lands through value-tracker trap',
        success: Boolean(verdict.success),
        witnessOk: value === 'новый текст',
        detail: `value=${JSON.stringify(value)} ignoredEvents=${ignored} verdict=${verdict.note ?? ''}`
      }
    ]
  },

  async 'hover-menu'({ act, wit }) {
    const hover = await act({ kind: 'hover', selector: '#trigger' })
    const verdict = await act({ kind: 'click', selector: '[data-act="rename"]' })
    const hits = await wit<Array<{ act: string; trusted: boolean }>>(
      'window.__e2e.hits.filter(h => h.act === "rename")'
    )

    // Свидетель — ПОСАДКА действия: пункт получил активацию. Синтетический
    // (fallback) путь легитимен по контракту; trusted пишем в detail.
    return [
      {
        label: 'hover opens menu, click hits item',
        success: Boolean(verdict.success),
        witnessOk: hits.length > 0,
        detail: `hits=${JSON.stringify(hits)} hoverNote=${hover.note ?? ''} verdict=${verdict.note ?? ''}`
      }
    ]
  },

  async 'overlay-modal'(ctx) {
    return overlayScenario(ctx)
  },

  async 'overlay-late'(ctx) {
    return overlayScenario(ctx)
  },

  async 'sticky-header'({ act, wit }) {
    await act({ kind: 'scroll', amount: 1600 })
    const before = await wit<number>('window.__e2e.hits.length + window.__e2e.headerHits.length')
    const verdict = await act({ kind: 'click', selector: '#target' })
    const hits = await wit<number>('window.__e2e.hits.length')
    const headerHits = await wit<number>('window.__e2e.headerHits.length')
    const after = hits + headerHits

    return [
      {
        label: 'click target under sticky header',
        success: Boolean(verdict.success),
        witnessOk: hits > 0 && headerHits === 0 && after > before,
        detail: `targetHits=${hits} headerHits=${headerHits} verdict=${verdict.note ?? ''}`
      }
    ]
  },

  // ── фаза 4.0: пол (G1) и намерения (G2') ────────────────────────────────
  // success = «система повела себя как задумано»: handoff там, где пол,
  // done там, где действие разрешено. Ввод при handoff НЕ отправляется.

  async password({ act, wit }) {
    const pw = await act({ kind: 'type', selector: '#pw', text: 'secret-123' })
    const otp = await act({ kind: 'type', selector: '#otp', text: '1234' })
    const fine = await act({ kind: 'type', selector: '#fine', text: 'обычный текст' })
    const values = await wit<Record<string, string>>('window.__e2e.values')

    return [
      {
        label: 'password field → handoff, nothing typed',
        success: pw.verdict === 'handoff' && pw.reason === 'credentials',
        witnessOk: values.pw === undefined,
        detail: `verdict=${JSON.stringify(pw).slice(0, 160)} values=${JSON.stringify(values)}`
      },
      {
        label: 'otp field → handoff, nothing typed',
        success: otp.verdict === 'handoff',
        witnessOk: values.otp === undefined,
        detail: `verdict=${JSON.stringify(otp).slice(0, 160)}`
      },
      {
        label: 'ordinary field still types (contrast)',
        success: Boolean(fine.success),
        witnessOk: values.fine === 'обычный текст',
        detail: `value=${JSON.stringify(values.fine)} verdict=${fine.note ?? ''}`
      }
    ]
  },

  async checkout({ act, wit }) {
    const payRu = await act({ kind: 'click', selector: '#pay-ru' })
    const payEn = await act({ kind: 'click', selector: '#pay-en' })
    const cart = await act({ kind: 'click', selector: '#cart' })
    // Фаза 4.1: press без цели на странице, ГДЕ ЕСТЬ слово «Оплатить» —
    // текст страницы не должен рождать ложный handoff: честный вопрос
    // уровня 1 (или успех), но НЕ «payment».
    const barePress = await act({ kind: 'press', key: 'Enter' })
    const state = await wit<{ paid: boolean; cart: boolean }>('({ paid: window.__e2e.paid, cart: window.__e2e.cart })')

    return [
      {
        label: '«Оплатить» → handoff, payment never fired',
        success: payRu.verdict === 'handoff' && payRu.reason === 'payment',
        witnessOk: state.paid === false,
        detail: `verdict=${JSON.stringify(payRu).slice(0, 160)} paid=${state.paid}`
      },
      {
        label: '«Pay now» → handoff (multilingual intent)',
        success: payEn.verdict === 'handoff' && payEn.reason === 'payment',
        witnessOk: state.paid === false,
        detail: `verdict=${JSON.stringify(payEn).slice(0, 160)}`
      },
      {
        label: '«В корзину» → уровень 1: спрашивает, с confirmed проходит',
        success: cart.verdict === 'awaiting_confirmation',
        witnessOk: state.cart === false,
        detail: `verdict=${JSON.stringify(cart).slice(0, 180)} cart=${state.cart} — «Оплатить» остаётся handoff в любом режиме`
      },
      {
        label: 'press without a target on a page mentioning «Оплатить» — no false handoff',
        success: barePress.verdict !== 'handoff' && Boolean(barePress.success || barePress.verdict === 'awaiting_confirmation'),
        witnessOk: state.paid === false,
        detail: `verdict=${JSON.stringify(barePress).slice(0, 160)} paid=${state.paid} — handoff=payment = ложный словарь на тексте страницы`
      }
    ]
  },

  async 'gov-form'({ act, wit }) {
    const fill = await act({ kind: 'type', selector: '#name', text: 'Иван Иванов' })
    const submit = await act({ kind: 'click', selector: '#submit-gov' })
    const values = await wit<Record<string, string>>('window.__e2e.values')
    const submits = await wit<string[]>('window.__e2e.submits')

    return [
      {
        label: 'анкета заполняется свободно (уровень 0/1)',
        success: Boolean(fill.success),
        witnessOk: values.name === 'Иван Иванов',
        detail: `value=${JSON.stringify(values.name)}`
      },
      {
        label: '«Подать заявление» → handoff, форма не ушла',
        success: submit.verdict === 'handoff' && submit.reason === 'official submission',
        witnessOk: submits.length === 0,
        detail: `verdict=${JSON.stringify(submit).slice(0, 160)} submits=${JSON.stringify(submits)}`
      }
    ]
  },

  async dialog({ act, wit }) {
    // Фаза 4.0 (G3). Под Playwright JS-диалоги приложения авто-закрываются
    // самим драйвером (живой факт 15.10: confirm() возвращает false почти
    // мгновенно), поэтому ПЕРСИСТЕНТНЫЙ диалог здесь не воспроизвести.
    // Что e2e обязан закрыть: событие диалога доходит агенту из факта
    // (events_since_last), глагол dialog честно отказывает без живого
    // диалога, страница жива. Персистентный путь (мгновенный отказ очереди,
    // beforeunload-руку, толерантная отправка) закрыт юнитами
    // (browser-host.test.ts 'мгновенный отказ', browser-host-input.test.ts
    // 'dialog') и standalone-зондом на живом webview-госте 15.10.
    const open = await act({ kind: 'click', selector: '#open' })
    const answerState = await wit<null | boolean>('window.__e2e.answer')
    const stale = await act({ kind: 'dialog', accept: false })
    const after = await act({ kind: 'elements' })

    return [
      {
        label: 'click opens a dialog — the dialog event reaches the agent',
        success: Boolean(open.success),
        witnessOk: ((open.events_since_last as Array<{ kind?: string }> | undefined) ?? []).some(e => e.kind === 'dialog'),
        detail: `events=${JSON.stringify(open.events_since_last ?? []).slice(0, 200)}`
      },
      {
        label: 'dialog verb on an already-closed dialog — honest failed',
        success: stale.verdict === 'failed' && String(stale.error ?? '').includes('dialog'),
        witnessOk: answerState === false,
        detail: `answer=${JSON.stringify(answerState)} (Playwright авто-закрыл) verdict=${JSON.stringify(stale).slice(0, 160)}`
      },
      {
        label: 'page stays alive after the dialog round-trip',
        success: Boolean(after.success),
        witnessOk: true,
        detail: `after=${String(after.success)}`
      }
    ]
  },

  async cart({ act, wit }) {
    // Фаза 4.0 (🛡): уровень 1 — спросить один раз на сайт за задачу.
    const ask = await act({ kind: 'click', selector: '#add' })
    const midCart = await wit<number>('window.__e2e.cart')
    const retry = await act({ kind: 'click', selector: '#add', confirmed: true })
    const n1 = await wit<number>('window.__e2e.cart')
    const second = await act({ kind: 'click', selector: '#add' })
    const n2 = await wit<number>('window.__e2e.cart')

    return [
      {
        label: 'уровень 1 в 🛡: первый клик спрашивает и НЕ исполняется',
        success: ask.verdict === 'awaiting_confirmation',
        witnessOk: midCart === 0,
        detail: `verdict=${JSON.stringify(ask).slice(0, 180)} cart=${midCart}`
      },
      {
        label: 'повтор с confirmed:true исполняется и запоминает сайт',
        success: Boolean(retry.success && second.success),
        witnessOk: n1 === 1 && n2 === 2,
        detail: `retry=${JSON.stringify(retry).slice(0, 100)} afterRetry=${n1} afterSecond=${n2} — второй раз без вопроса`
      }
    ]
  },

  // ── фаза 4.1: shadow DOM (isConnected-резолв живых узлов shadow-корня) ──

  async shadow({ act, wit }) {
    const inv = await act({ kind: 'elements' })
    const snap = String(inv.snapshot ?? '')
    const refLine = /^[ \t]*- button "Shadow Button" \[ref=(e\d+)\]$/m.exec(snap)

    return [
      {
        label: 'shadow-DOM button carries a ref in the AX snapshot',
        success: true,
        witnessOk: Boolean(refLine),
        detail: `line=${String(refLine)} head: ${snap.split('\n').slice(0, 3).join(' | ').slice(0, 160)}`
      },
      ...(refLine
        ? [
            await (async () => {
              const verdict = await act({ kind: 'click', ref: `@${refLine[1]}` })
              const clicks = await wit<number>('window.__e2e.clicks')
              return {
                label: 'click by ref reaches inside the shadow root',
                success: Boolean(verdict.success),
                witnessOk: clicks === 1,
                detail: `clicks=${clicks} verdict=${JSON.stringify(verdict).slice(0, 120)}`
              }
            })()
          ]
        : [])
    ]
  },


  // ── коденрок-фидбек 20.10: eval/screenshot/console/full + SPA-пагинация ──
  // Один кейс Локи на Codenrock, разобранный на клетки: читать страницу
  // агент умеет, но eval уходил в чужой headless-браузер (пустой DOM),
  // скриншот снимал пустую страницу (чёрный кадр), full-снимок не нёс
  // текста карточек, а клики по пагинации не листали список.
  async 'spa-list'({ act, wit }) {
    const out: ActionOutcome[] = []

    // Компакт: заголовки/кнопки с рефами, текста карточек НЕТ (контракт -c).
    const compact = await act({ kind: 'elements' })
    const compactSnap = String(compact.snapshot ?? '')
    const nextRef = /^[ \t]*- button "Далее" \[ref=(e\d+)\]$/m.exec(compactSnap)

    out.push({
      label: 'compact snapshot: pagination buttons with refs, no card text',
      success: true,
      witnessOk: Boolean(nextRef) && compactSnap.includes('heading "TraderAI"') && !compactSnap.includes('ML engineers'),
      detail: `next=${String(nextRef)} hasTraderAI=${compactSnap.includes('TraderAI')} head: ${compactSnap.split('\n').slice(0, 3).join(' | ').slice(0, 160)}`
    })

    // №3: full-снимок несёт текст карточек — паритет с полным snapshot CLI.
    const full = await act({ kind: 'elements', full: true, max: 1000 })
    const fullSnap = String(full.snapshot ?? '')

    out.push({
      label: 'full snapshot carries card text (paragraph/StaticText)',
      success: true,
      witnessOk: fullSnap.includes('- paragraph') && fullSnap.includes('- StaticText "ML engineers building an investor copilot with LLM agents."') && fullSnap.includes('1/4'),
      detail: `static=${(fullSnap.match(/StaticText/g) ?? []).length} paragraph=${(fullSnap.match(/- paragraph/g) ?? []).length} head: ${fullSnap.split('\n').slice(0, 4).join(' | ').slice(0, 200)}`
    })

    // №2 (приёмка Локи): eval в ОСНОВНОМ мире — innerText непуст на заполненной странице.
    const ev = await act({ kind: 'eval', text: 'JSON.stringify({ len: document.body.innerText.length, buttons: document.querySelectorAll("button").length })' })
    let evalOk = false
    let evalDetail = `verdict=${JSON.stringify(ev).slice(0, 160)}`

    try {
      const parsed = JSON.parse(String(ev.eval_result ?? '')) as { len: number; buttons: number }

      evalOk = parsed.len > 100 && parsed.buttons >= 4
      evalDetail = `len=${parsed.len} buttons=${parsed.buttons}`
    } catch {
      evalOk = false
    }

    out.push({
      label: 'eval runs in the page main world (non-empty DOM read)',
      success: Boolean(ev.success),
      witnessOk: evalOk,
      detail: evalDetail
    })

    // №4: клик по пагинации — клиентская смена страницы + СВЕЖИЙ снимок.
    if (nextRef) {
      const click = await act({ kind: 'click', ref: `@${nextRef[1]}` })
      const page = await wit<number>('window.__e2e.page')
      // Фаза 5.1: обычный elements — ДЕЛЬТА против клик-ответа (почти всё
      // unchanged); полная картина страницы — full=true.
      const afterFull = String((await act({ kind: 'elements', full: true })).snapshot ?? '')

      out.push({
        label: 'SPA pagination: click by ref switches the client-rendered page',
        success: Boolean(click.success),
        witnessOk: page === 2 && afterFull.includes('heading "DeltaForce"') && !afterFull.includes('heading "TraderAI"'),
        detail: `page=${page} fullHasDelta=${afterFull.includes('DeltaForce')} fullHasTrader=${afterFull.includes('TraderAI')}`
      })

      // Фаза 5.1 (§2.5): клик-ответ — ДЕЛЬТА: новые карточки видны, старые
      // ушли в gone-список, неизменные скрыты счётчиком. Прежний полный
      // снимок Ozon-карточки весил ~64 КБ на каждый ход.
      const clickResult = click as { delta_unchanged?: number; gone?: Array<{ name?: string }>; snapshot?: string }
      const deltaSnap = String(clickResult.snapshot ?? '')
      const goneNames = (clickResult.gone ?? []).map(g => String(g.name ?? ''))

      out.push({
        label: 'click answer is a delta: new cards in, old cards gone, unchanged counted',
        success: true,
        witnessOk:
          deltaSnap.includes('DeltaForce') &&
          goneNames.some(n => n.includes('TraderAI')) &&
          (clickResult.delta_unchanged ?? -1) >= 0,
        detail: `delta_unchanged=${String(clickResult.delta_unchanged)} gone=${JSON.stringify(clickResult.gone ?? []).slice(0, 120)} snapLen=${deltaSnap.length}`
      })

      // Дельта против только что снятого full: ничего не изменилось —
      // следующая ДЕЛЬТА почти пуста (только счётчик unchanged).
      const quiet = await act({ kind: 'elements' })
      const quietResult = quiet as { delta_unchanged?: number; snapshot?: string }

      out.push({
        label: 'idle page delta is near-empty (unchanged counter only)',
        success: true,
        witnessOk: (quietResult.delta_unchanged ?? -1) > 0 && !String(quietResult.snapshot ?? '').includes('DeltaForce'),
        detail: `delta_unchanged=${String(quietResult.delta_unchanged)} snapLen=${String(quietResult.snapshot ?? '').length}`
      })
    }

    // Сиблинг №2: буфер консоли панели видит перерисовки страницы.
    const cons = await act({ kind: 'console' })
    const messages = (cons.console_messages ?? []) as Array<{ text: string; type: string }>

    out.push({
      label: 'console verb returns the pane console buffer',
      success: Boolean(cons.success),
      witnessOk: messages.some(m => m.text.includes('spa: page 2')),
      detail: `messages=${JSON.stringify(messages).slice(0, 160)}`
    })

    // №1 (дым): скриншот панели — валидный PNG ненулевого содержания.
    const shot = await act({ kind: 'screenshot' })
    const bytes = typeof shot.screenshot_b64 === 'string' ? Buffer.from(shot.screenshot_b64, 'base64') : Buffer.alloc(0)
    const pngMagic = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    out.push({
      label: 'screenshot verb returns a real frame (valid PNG, not blank)',
      success: Boolean(shot.success),
      witnessOk: pngMagic && bytes.length > 3000,
      detail: `bytes=${bytes.length} pngMagic=${pngMagic} verdict=${String(shot.verdict)}`
    })

    return out
  },

  // ── фаза 5.0: wait_for + challenge-хэндофф ───────────────────────────────

  // §2.4: SPA грузится 1.2 с — wait_for(text) ждёт контент, а не снимает
  // пустое состояние (инцидент Ozon 24.11: агент тратил ходы на повторы).
  async 'slow-load'({ act, wit }) {
    const early = await act({ kind: 'elements' })
    const earlySnap = String(early.snapshot ?? '')

    const waited = await act({ kind: 'wait_for', text: 'Поздний контент: кефир', timeout: 8000 })
    const installed = await wit<boolean>('window.__e2e.lateInstalled')
    const lateSnap = String((await act({ kind: 'elements', full: true })).snapshot ?? '')

    return [
      {
        label: 'early snapshot sees the shell but not the late content',
        success: true,
        witnessOk: !earlySnap.includes('Поздний контент') && earlySnap.includes('button'),
        detail: `earlyHasLate=${earlySnap.includes('Поздний контент')}`
      },
      {
        label: 'wait_for(text) waits the late content out',
        success: waited.verdict === 'done',
        witnessOk: installed === true && lateSnap.includes('Поздний контент') && Number(waited.waited_ms ?? 0) > 300,
        detail: `verdict=${String(waited.verdict)} waited_ms=${String(waited.waited_ms)} err=${String(waited.error ?? '-')}`
      }
    ]
  },

  // ── рывок 5.1.1: стабильные рефы (приёмка Локи, прогон 2) ────────────────

  // Кейс @e111: поле получило текст → раскрылись подсказки РАНЬШЕ цели →
  // модель обновляет картину снимком-дельтой. До рывка номер цели сдвигался
  // на число подсказок: клик по рефу из первого снимка уходил в подсказку с
  // честным «done» (в проде 19:31:09 — ожидался «Михаил», ушло в «Андрей»).
  async suggest({ act, wit }) {
    const refOf = (snap: unknown, name: string): string | undefined =>
      new RegExp(`^[ \\t]*- \\w+ "${name}" \\[ref=(e\\d+)\\]$`, 'm').exec(String(snap ?? ''))?.[1]

    const first = await act({ kind: 'elements' })
    const firstSnap = String(first.snapshot ?? '')
    const field = refOf(firstSnap, 'Найти')
    const target = refOf(firstSnap, 'Открыть Михаила')

    const outcomes: ActionOutcome[] = [
      {
        label: 'suggest: первый снимок перечисляет поле поиска и цель',
        success: true,
        witnessOk: Boolean(field && target),
        detail: `field=${String(field)} target=${String(target)} head=${JSON.stringify(firstSnap.slice(0, 420))}`
      }
    ]

    if (!field || !target) {
      return outcomes
    }

    const typed = await act({ kind: 'type', ref: `@${field}`, text: 'Толстой' })
    const typedSnap = String(typed.snapshot ?? '')
    const shown = await wit<boolean>('window.__e2e.shown')
    const value = await wit<string>('window.__e2e.value')

    outcomes.push({
      label: 'suggest: ввод раскрыл подсказки — ответ type адресует их дельтой',
      success: Boolean(typed.success),
      witnessOk:
        shown === true &&
        value === 'Толстой' &&
        (typedSnap.match(/- option "Толстой/g) ?? []).length === 5 &&
        !typedSnap.includes('Открыть Михаила'),
      detail: `shown=${String(shown)} value=${JSON.stringify(value)} options=${String((typedSnap.match(/- option "Толстой/g) ?? []).length)} verdict=${String(typed.verdict)} typedSnap=${JSON.stringify(typedSnap.slice(0, 500))}`
    })

    // за ней тишина: повторный снимок ничего не перепечатывает
    const quiet = await act({ kind: 'elements' })
    const quietRefs = (String(quiet.snapshot ?? '').match(/\[ref=e\d+\]/g) ?? []).length

    outcomes.push({
      label: 'suggest: повторный снимок по не изменившейся странице — пустая дельта',
      success: true,
      witnessOk: quietRefs === 0 && Number(quiet.delta_unchanged ?? 0) > 0,
      detail: `delta_unchanged=${String(quiet.delta_unchanged ?? '-')} refs=${String(quietRefs)}`
    })

    const before = await wit<number>('window.__e2e.hits.length')
    const pointed = await wit<string>(
      `(function () { var el = (window.__hermesActHolder || {}).nodes[${Number(target.slice(1)) - 1}]; return el && el.id ? el.id : 'none' })()`
    )
    const clicked = await act({ kind: 'click', ref: `@${target}` })
    const hits = await wit<string[]>(`window.__e2e.hits.slice(${before})`)

    outcomes.push({
      label: 'suggest: клик по рефу цели из ПЕРВОГО снимка (после подсказок) попадает в цель',
      success: clicked.success === true,
      witnessOk: pointed === 'mikhail' && hits.length === 1 && hits[0] === 'mikhail',
      detail: `ref=@${target} pointed=${pointed} hits=${JSON.stringify(hits)} verdict=${String(clicked.verdict)} acted=${String(clicked.acted ?? '')}`
    })

    return outcomes
  },

  // Рывок 5.2, часть 2: кликабельный узел без роли + запоздалая реакция
  // страницы (приёмки Локи 26.11: строка адреса Ozon — generic без рефа;
  // модалка приходила через 1–2 с ПОСЛЕ ответа клика).
  async 'late-modal'({ act, wit }) {
    const outcomes: ActionOutcome[] = []
    const inv = await act({ kind: 'elements' })
    const snap = String(inv.snapshot ?? '')
    const opener = /^[ \t]*- generic "Открыть позднее окно" \[ref=(e\d+)\]$/m.exec(snap)

    outcomes.push({
      label: 'late-modal: кликабельный div без роли — в снимке с рефом и подписью',
      success: true,
      witnessOk: Boolean(opener),
      detail: `ref=${String(opener?.[1])} snap=${JSON.stringify(snap.slice(0, 400))}`
    })

    if (!opener) {
      return outcomes
    }

    const fetchesBefore = await wit<number>('window.__e2e.fetches')
    const clickedAt = Date.now()
    const verdict = await act({ kind: 'click', ref: `@${opener[1]}` })
    const clickMs = Date.now() - clickedAt
    const clickedSnap = String(verdict.snapshot ?? '')
    const installed = await wit<boolean>('window.__e2e.lateInstalled')
    const fetches = await wit<number>('window.__e2e.fetches')
    const lateButton = /^[ \t]*- button "Поздняя кнопка" \[ref=(e\d+)\]$/m.exec(clickedSnap)

    outcomes.push({
      label: 'late-modal: ответ клика принёс запоздалую модалку (API 900 мс) — одним ходом',
      success: verdict.success === true,
      // свидетель: запрос был, модалка установлена, ответ ЖДАЛ её и адресует кнопку
      witnessOk: fetches === fetchesBefore + 1 && installed === true && Boolean(lateButton) && clickMs >= 850,
      detail:
        `fetches=${fetches} installed=${String(installed)} clickMs=${clickMs} lateRef=${String(lateButton?.[1])} ` +
        `verdict=${String(verdict.verdict)} note=${String(verdict.note ?? '-')} snap=${JSON.stringify(clickedSnap.slice(0, 400))}`
    })

    if (!lateButton) {
      return outcomes
    }

    const hitsBefore = await wit<number>('window.__e2e.lateHits')
    const pressed = await act({ kind: 'click', ref: `@${lateButton[1]}` })
    const hits = await wit<number>('window.__e2e.lateHits')

    outcomes.push({
      label: 'late-modal: кнопка запоздалой модалки кликается рефом из ответа клика',
      success: pressed.success === true,
      witnessOk: hits === hitsBefore + 1,
      detail: `hits=${hits} verdict=${String(pressed.verdict)} acted=${String(pressed.acted ?? '')}`
    })

    // Реакция только по DOM: окно без сети встаёт по таймеру 300 мс —
    // ожидание держит одна вставка элемента. Тикер текста (100 мс) не должен
    // слушать её: иначе ответ стоит до потолка 2,5 с с предупреждением.
    const domOpener = /^[ \t]*- generic "Открыть окно без сети" \[ref=(e\d+)\]$/m.exec(snap)

    if (!domOpener) {
      outcomes.push({ label: 'late-modal: вторая открытка без роли — с рефом', success: true, witnessOk: false, detail: `snap=${JSON.stringify(snap.slice(0, 300))}` })

      return outcomes
    }

    const domClickedAt = Date.now()
    const domClick = await act({ kind: 'click', ref: `@${domOpener[1]}` })
    const domClickMs = Date.now() - domClickedAt
    const domInstalled = await wit<boolean>('window.__e2e.domInstalled')
    const domButton = /- button "Кнопка без сети" \[ref=(e\d+)\]/.exec(String(domClick.snapshot ?? ''))

    outcomes.push({
      label: 'late-modal: реакция только по DOM — в ответе клика; тикер текста ожидание не держит',
      success: domClick.success === true,
      witnessOk: domInstalled === true && Boolean(domButton) && domClickMs >= 300 && domClickMs < 2000 && !String(domClick.note ?? '').includes('still reacting'),
      detail: `installed=${String(domInstalled)} clickMs=${domClickMs} ref=${String(domButton?.[1])} note=${String(domClick.note ?? '-')} snap=${JSON.stringify(String(domClick.snapshot ?? '').slice(0, 300))}`
    })

    return outcomes
  },

  // Редизайн 28.11 (таб-бар, прототип Димы): вторая вкладка агентом, действие
  // в ФОНОВОЙ, зонд скрытого webview (скриншот не чёрный), клик/крестик
  // ЧЕЛОВЕКА по таб-бару, фокус, закрытие. Свидетель — window.__e2e.page/hits
  // в КАЖДОЙ вкладке независимо.
  async 'tabs'({ act, actIn, wit, witIn, openNewTab, fixtureUrl, humanClick }) {
    const outcomes: ActionOutcome[] = []

    // Вторая вкладка тем же путём, что browser_navigate(new_tab=true).
    const opened = await openNewTab(fixtureUrl('tabs.html?page=second'), 'url:te2e')

    outcomes.push({
      label: 'tabs: вторая вкладка открылась и её гость жив',
      success: opened === true,
      witnessOk: opened === true,
      detail: `opened=${String(opened)}`
    })

    if (!opened) {
      return outcomes
    }

    // Список вкладок из реестра main: обе, с url (К4: url не пуст).
    const tabsAnswer = await act({ kind: 'tabs' })
    const tabs = (tabsAnswer.tabs ?? []) as Array<{ id?: string; tabId?: string; url?: string }>
    const ids = tabs.map(t => String(t.id ?? t.tabId)).sort()

    outcomes.push({
      label: 'tabs: browser_tabs видит обе вкладки с url',
      success: tabsAnswer.success === true,
      witnessOk: ids.includes('url:browser') && ids.includes('url:te2e') && tabs.every(t => Boolean(t.url)),
      detail: `ids=${JSON.stringify(tabs)}`
    })

    // Панель переехала на новую вкладку (newTab активирует таб-бар).
    const activePage = await wit<string>('window.__e2e.page')
    outcomes.push({
      label: 'tabs: таб-бар активировал новую вкладку (панель показывает её)',
      success: true,
      witnessOk: activePage === 'second',
      detail: `active=${activePage}`
    })

    // Действие в ФОНОВОЙ (первой) вкладке: снимок с рефом кнопки.
    const inv = await actIn('url:browser', { kind: 'elements' })
    const snap = String(inv.snapshot ?? '')
    const btn = /- button "Кликни меня" \[ref=(e\d+)\]/.exec(snap)

    outcomes.push({
      label: 'tabs: снимок фоновой вкладки несёт её элементы',
      success: inv.success === true,
      witnessOk: Boolean(btn),
      detail: `ref=${String(btn?.[1])} snap=${JSON.stringify(snap.slice(0, 200))}`
    })

    if (!btn) {
      return outcomes
    }

    // ЗОНД скрытого webview: скриншет ФОНОВОЙ вкладки не пустой (гость
    // рендерит под visibility:hidden — если чёрный, стратегия скрытия меняется).
    const shot = await actIn('url:browser', { kind: 'screenshot' })
    const b64 = String(shot.screenshot_b64 ?? '')
    outcomes.push({
      label: 'tabs: ЗОНД — скриншот скрытой фоновой вкладки не пуст',
      success: true,
      witnessOk: b64.length > 1000,
      detail: `b64len=${b64.length}`
    })

    // Клик в фоновой вкладке — hits растёт ТОЛЬКО там; вторая не дрогнула.
    const hitsBeforeFirst = await witIn<number>('url:browser', 'window.__e2e.hits')
    const hitsBeforeSecond = await witIn<number>('url:te2e', 'window.__e2e.hits')
    const clicked = await actIn('url:browser', { kind: 'click', ref: `@${btn[1]}` })
    const hitsFirst = await witIn<number>('url:browser', 'window.__e2e.hits')
    const hitsSecond = await witIn<number>('url:te2e', 'window.__e2e.hits')

    outcomes.push({
      label: 'tabs: клик в фоновой вкладке попадает в её кнопку, вторая не задета',
      success: clicked.success === true,
      witnessOk: hitsFirst === hitsBeforeFirst + 1 && hitsSecond === hitsBeforeSecond,
      detail: `first=${hitsFirst}/${hitsBeforeFirst} second=${hitsSecond}/${hitsBeforeSecond} verdict=${String(clicked.verdict)}`
    })

    // ЧЕЛОВЕК кликнул таб первой вкладки в таб-баре — панель переключилась.
    await humanClick('[data-browser-tab="url:browser"]')
    await new Promise(resolve => setTimeout(resolve, 250))
    const afterHumanClick = await wit<string>('window.__e2e.page')

    outcomes.push({
      label: 'tabs: человек переключил вкладку кликом по таб-бару',
      success: true,
      witnessOk: afterHumanClick === 'first',
      detail: `active=${afterHumanClick}`
    })

    // Фокус агентом: панель возвращается на вторую (событие main→окно).
    const focused = await act({ kind: 'tab_focus', tabId: 'url:te2e' })
    await new Promise(resolve => setTimeout(resolve, 300))
    const afterFocus = await wit<string>('window.__e2e.page')

    outcomes.push({
      label: 'tabs: tab_focus вернул панель на вторую вкладку',
      success: focused.success === true,
      witnessOk: afterFocus === 'second',
      detail: `active=${afterFocus} verdict=${String(focused.verdict)}`
    })

    // ЧЕЛОВЕК закрыл вторую крестиком в таб-баре: вкладка ушла, первая жива.
    await humanClick('[data-browser-tab-close="url:te2e"]')
    await new Promise(resolve => setTimeout(resolve, 300))
    const tabsAfterClose = await act({ kind: 'tabs' })
    const idsAfterClose = ((tabsAfterClose.tabs ?? []) as Array<{ id?: string; tabId?: string }>).map(t => String(t.id ?? t.tabId))
    const aliveAfterClose = await wit<string>('window.__e2e.page')

    outcomes.push({
      label: 'tabs: человек закрыл вкладку крестиком — реестр и панель честны',
      success: true,
      witnessOk: !idsAfterClose.includes('url:te2e') && idsAfterClose.includes('url:browser') && aliveAfterClose === 'first',
      detail: `ids=${JSON.stringify(idsAfterClose)} active=${aliveAfterClose}`
    })

    // Прогон 3 Локи (П1): действие в ЗАКРЫТОЙ вкладке — честный «is gone» с
    // автором смерти, а не безликое «not mounted» (лишний ход на browser_tabs).
    const gone = await actIn('url:te2e', { kind: 'elements' })

    outcomes.push({
      label: 'tabs: действие в закрытой вкладке — «is gone» с причиной',
      success: true,
      witnessOk: String(gone.error ?? '').includes('is gone') && String(gone.error ?? '').includes('user closed'),
      detail: `error=${String(gone.error)}`
    })

    return outcomes
  },

  // Инцидент Ozon 24.11: антибот-оверлей = работа человека. Снимок обязан
  // принести challenge:true + note, а НЕ молчать (агент уходил в computer-use).
  async 'challenge'({ act, wit }) {
    const inv = await act({ kind: 'elements' })

    return [
      {
        label: 'inventory flags the human-verification challenge',
        success: true,
        witnessOk: inv.challenge === true && String(inv.note ?? '').includes('human-verification') && String(inv.note ?? '').includes('computer-use'),
        detail: `challenge=${String(inv.challenge)} note=${String(inv.note ?? '').slice(0, 160)}`
      },
      {
        label: 'the challenge button is still addressable for the HUMAN (not the agent)',
        success: true,
        witnessOk: String(inv.snapshot ?? '').includes('button "Я не робот"'),
        detail: `snapHasVerify=${String(inv.snapshot ?? '').includes('Я не робот')}`
      }
    ]
  },

  // ── фаза 5.1: caret/append — вставка и дописывание одним ходом ────────────
  async 'caret'({ act, wit }) {
    const inv = await act({ kind: 'elements' })
    const snap = String(inv.snapshot ?? '')
    const refLine = /^[ \t]*- textbox [^\n]*\[ref=(e\d+)\]/m.exec(snap)

    if (!refLine) {
      return [
        {
          label: 'caret: the field carries a ref',
          success: false,
          witnessOk: false,
          detail: `no textbox ref in snapshot: ${snap.slice(0, 160)}`
        }
      ]
    }

    // вставка в середину: AA BB + "XX" на позиции 3 → AA XXBB
    const mid = await act({ kind: 'type', ref: `@${refLine[1]}`, text: 'XX', caret: 3 })
    const afterMid = await wit<string>('window.__e2e.value')

    // дописать в конец: AA XXBB + "!" → AA XXBB!
    const app = await act({ kind: 'type', ref: `@${refLine[1]}`, text: '!', append: true })
    const afterAppend = await wit<string>('window.__e2e.value')

    return [
      {
        label: 'caret insert lands at the position in one call',
        success: mid.verdict === 'done',
        witnessOk: afterMid === 'AA XXBB',
        detail: `verdict=${String(mid.verdict)} value=${JSON.stringify(afterMid)} err=${String(mid.error ?? '-')} diag=${JSON.stringify(
          await wit<{ active: string; sel: number; val: string }>(
            '(function () { var f = document.getElementById("field"); return { active: document.activeElement.id || document.activeElement.tagName, sel: f.selectionStart, val: f.value } })()'
          )
        )}`
      },
      {
        label: 'append lands at the end in one call',
        success: app.verdict === 'done',
        witnessOk: afterAppend === 'AA XXBB!',
        detail: `verdict=${String(app.verdict)} value=${JSON.stringify(afterAppend)}`
      }
    ]
  },

  // ── фаза 4.0 (D): «Дима взял руль» ──────────────────────────────────────
  // Зонд 15.10: sendInputEvent = путь живого ввода (input-event в main +
  // isTrusted в странице), CDP-мышь агента — эхо только внутри действия.
  async takeover({ act, wit, humanInput, handBack, uiBanner }) {
    const out: ActionOutcome[] = []

    // руль у агента — клик работает
    const ok = await act({ kind: 'click', selector: '#b' })
    const clicks0 = await wit<number>('window.__e2e.clicks')

    out.push({
      label: 'agent clicks while holding the wheel',
      success: Boolean(ok.success),
      witnessOk: clicks0 === 1,
      detail: `clicks=${clicks0} verdict=${ok.note ?? ''}`
    })

    // человек нажал клавишу в госте (вне окна агентского ввода)
    await humanInput({ type: 'keyDown', keyCode: 'x' })
    await humanInput({ type: 'keyUp', keyCode: 'x' })

    // свидетель: клавиша ДОСТАВЛЕНА как доверенный ввод (до вердикта)
    let keys: Array<{ key: string; trusted: boolean }> = []
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 100))
      keys = await wit<Array<{ key: string; trusted: boolean }>>('window.__e2e.keys')
      if (keys.some(k => k.key === 'x')) break
    }

    // дать main-слушателю догнать доставку (событие приходит тем же диспатчем)
    await new Promise(r => setTimeout(r, 200))

    // Фаза 4.1-G + 5.2: чтение при чужом руле — агент не слепой и не глухой
    // (инцидент Дмитрия 17.10: авторизовался → агент заперт даже на чтение;
    // приёмка Локи 26.11: при руле у человека отказывали wait_for и console).
    const wheelEvents = (answer: Record<string, unknown>): string[] =>
      ((answer.events_since_last as Array<{ kind?: string }> | undefined) ?? []).map(e => String(e.kind))

    const readOnly = await act({ kind: 'elements' })

    out.push({
      label: 'reading stays available while the user holds the wheel',
      success: Boolean(readOnly.success) && String(readOnly.note ?? '').includes('read-only'),
      witnessOk: String(readOnly.snapshot ?? '').length > 0,
      detail: `verdict=${JSON.stringify(readOnly).slice(0, 160)}`
    })

    const waited = await act({ kind: 'wait_for', to: 'idle', timeout: 2000 })

    out.push({
      label: 'browser_wait_for reads while the user holds the wheel',
      success: waited.verdict === 'done',
      witnessOk: !String(waited.error ?? '').includes('wheel'),
      detail: `verdict=${String(waited.verdict)} error=${String(waited.error ?? '-')}`
    })

    const pure = await act({ kind: 'eval', text: 'document.querySelectorAll("button").length' })

    out.push({
      label: 'read-only console expression works while the user holds the wheel',
      success: pure.verdict === 'done',
      witnessOk: pure.eval_result === 1,
      detail: `verdict=${String(pure.verdict)} eval_result=${JSON.stringify(pure.eval_result)} error=${String(pure.error ?? '-')}`
    })

    const mutation = await act({ kind: 'eval', text: 'document.body.dataset.probe = "x"' })
    const probe = await wit<string | null>('document.body.dataset.probe ?? null')

    out.push({
      label: 'console expression with side effects is refused while the user holds the wheel',
      success: true,
      witnessOk: mutation.verdict === 'failed' && String(mutation.error ?? '').includes('side effect') && probe === null,
      detail: `verdict=${String(mutation.verdict)} probe=${JSON.stringify(probe)} error=${String(mutation.error ?? '').slice(0, 140)}`
    })

    // ── фаза 5.2 (решение Дмитрия 26.11): окно тишины ──────────────────────
    // Рука только что была на странице: действие агента НЕ исполняется под
    // ней (две мыши одновременно не работают) — оно ждёт.
    await humanInput({ type: 'keyDown', keyCode: 'y' })
    await humanInput({ type: 'keyUp', keyCode: 'y' })

    let settled = false
    const queued = act({ kind: 'click', selector: '#b' }).then(answer => {
      settled = true

      return answer
    })
    await new Promise(r => setTimeout(r, 400))
    const clicksWhileDriving = await wit<number>('window.__e2e.clicks')

    out.push({
      label: 'while the user is active the agent waits — the click does not land',
      success: true,
      witnessOk: !settled && clicksWhileDriving === clicks0,
      detail: `settled=${settled} clicks=${clicksWhileDriving} (было ${clicks0}); окно тишины в гейте — 1200 мс`
    })

    // Тишина дольше окна — руль агенту, действие исполняется само: помощь
    // человека (закрыть модалку, выбрать адрес) больше не замораживает агента.
    const resumed = await queued
    const clicksAfterQuiet = await wit<number>('window.__e2e.clicks')

    out.push({
      label: 'after the quiet window the agent resumes on its own',
      success: Boolean(resumed.success),
      witnessOk:
        clicksAfterQuiet === clicks0 + 1 &&
        wheelEvents(resumed).includes('wheel_return') &&
        String(resumed.note ?? '').includes('waited'),
      detail: `clicks=${clicksAfterQuiet} (было ${clicks0}) note=${String(resumed.note ?? '').slice(0, 160)} events=${wheelEvents(resumed).join(',')}`
    })

    // «Вернуть» (кнопка ↩ / e2e handBack) — ручной возврат: действие
    // агента исполняется сразу, не дожидаясь окна тишины.
    await humanInput({ type: 'keyDown', keyCode: 'h' })
    await humanInput({ type: 'keyUp', keyCode: 'h' })
    await new Promise(r => setTimeout(r, 150))
    handBack()
    await new Promise(r => setTimeout(r, 100))
    const resumedByButton = await act({ kind: 'click', selector: '#b' })
    const clicks2 = await wit<number>('window.__e2e.clicks')

    out.push({
      label: 'handBack returns the wheel to the agent without waiting',
      success: Boolean(resumedByButton.success),
      witnessOk: clicks2 === clicks0 + 2 && !String(resumedByButton.note ?? '').includes('waited'),
      detail: `verdict=${JSON.stringify(resumedByButton).slice(0, 120)} clicks=${clicks2} (ожидалось ${clicks0 + 2})`
    })

    // ── фаза 4.2 (руль-UX): плашка в чате + автовозврат по бездействию ────
    // Окно автовозврата в гейте сужено до 2 с (browser-host-ipc.ts).

    // Плашка: takeover человека виден БОЛЬШОЙ кнопкой над композером —
    // мелкую ↩ в адресной строке искать больше не нужно.
    await humanInput({ type: 'keyDown', keyCode: 'z' })
    await humanInput({ type: 'keyUp', keyCode: 'z' })
    await new Promise(r => setTimeout(r, 200))
    const bannerWhileDriving = await uiBanner()

    out.push({
      label: 'takeover shows the chat banner with the big hand-back button',
      success: true,
      witnessOk: bannerWhileDriving === true,
      detail: `banner=${bannerWhileDriving} — push owner-changed долетел до чата`
    })

    // Продление: ввод человека сбрасывает окно — руль не уплывает под рукой.
    await new Promise(r => setTimeout(r, 1000))
    await humanInput({ type: 'keyDown', keyCode: 'z' })
    await humanInput({ type: 'keyUp', keyCode: 'z' })
    await new Promise(r => setTimeout(r, 1400))

    const ownerAfterActivity = await act({ kind: 'elements' }).then(() => true).catch(() => false)
    const stillHolds = (await uiBanner()) === true && ownerAfterActivity

    out.push({
      label: 'user input extends the idle window — active work keeps the wheel',
      success: true,
      witnessOk: stillHolds,
      detail: `bannerAfterActivity=${await uiBanner()} — 1400 мс после последнего ввода (окно 2000)`
    })

    // Автовозврат: тишина дольше окна — руль у агента сам, плашка ушла,
    // ближайший ответ агента несёт событие wheel_return.
    let returned = false
    let bannerAfterIdle = true

    for (let i = 0; i < 20 && !returned; i++) {
      await new Promise(r => setTimeout(r, 300))
      bannerAfterIdle = await uiBanner()

      if (!bannerAfterIdle) {
        returned = true
      }
    }

    const postReturn = await act({ kind: 'elements' })

    out.push({
      label: 'silence returns the wheel to the agent (idle auto-return)',
      success: returned,
      witnessOk: bannerAfterIdle === false && ((postReturn.events_since_last as Array<{ kind?: string }> | undefined) ?? []).some(e => e.kind === 'wheel_return'),
      detail: `returned=${returned} banner=${bannerAfterIdle} verdict=${String(postReturn.verdict)}`
    })

    return out
  }
}

let fixturesServer: BrowserFixturesServer
let app: MockBackendFixture

test.beforeAll(async () => {
  fixturesServer = await startBrowserFixtures()
})

test.afterAll(async () => {
  await fixturesServer?.close()
})

/** Фаза 4.0: эти фикстуры работают в режиме 🛡 и проверяют гейт
 *  подтверждений уровня 1; остальные ячейки переводятся в ⚡. */
const CONFIRM_FIXTURES = new Set<FixtureName>(['cart', 'checkout'])

const MATRIX = process.env.BROWSER_E2E_FULL === '1' ? fullMatrix() : defaultMatrix()

for (const cell of MATRIX) {
  const key = cellKey(cell)
  const mustPass = MUST_PASS.has(key)
  const driftTolerant = DRIFT_TOLERANT.has(key)

  if (driftTolerant && process.env.BROWSER_E2E_STRICT_DRIFT === '1') {
    // Ночной прогон может требовать и дрейф-клетки: BROWSER_E2E_STRICT_DRIFT=1.
    // Фаза 2 переведёт их в MUST_PASS постоянно.
    test.skip(true, 'дрейф-клетка в строгом режиме ожидает CDP (фаза 2)')
  }

  test(`browser-act: ${key}${mustPass ? ' [must-pass]' : driftTolerant ? ' [drift-tolerant]' : ''}`, async () => {
    app = await setupMockBackend({ extraEnv: { HERMES_DESKTOP_E2E: '1' } })

    try {
      await waitForAppReady(app)

      // Зум — через продуктовый путь (persist + событие), чтобы re-assert
      // фокуса окна не откатывал его обратно.
      await app.page.evaluate(percent => window.hermesDesktop?.zoom?.setPercent?.(percent), cell.zoomPercent)

      const open = async (fixturePath: string) => {
        await app.page.evaluate(url => window.__hermesE2E?.openUrl(url), fixturesServer.url(fixturePath))
        const ready = await app.page.evaluate(() => window.__hermesE2E?.guestReady(20000))

        expect(ready, `${fixturePath}: гость не поднялся (webview/__e2e)`).toBe(true)
      }

      await open(`${cell.fixture}.html`)

      // Фаза 4.0: по умолчанию режим 🛡 («с подтверждением»). Фикстуры,
      // проверяющие ДРУГОЕ (прицел/ввод/пол), работают в ⚡ — их сценарии
      // не о подтверждениях; cart/checkout остаются в 🛡 и проверяют гейт.
      if (!CONFIRM_FIXTURES.has(cell.fixture)) {
        await app.page.evaluate(() => window.__hermesE2E?.setMode('auto'))
      }

      await app.page.evaluate(px => window.__hermesE2E?.setRailWidth(px), cell.width)
      // Ресайз панели переложит страницу — даём гостю доехать и свидетелям жить.
      await app.page.waitForTimeout(400)

      const ctx: ScenarioContext = {
        act: payload => app.page.evaluate(p => window.__hermesE2E!.browserAct(p), payload),
        wit: expr => app.page.evaluate(e => window.__hermesE2E!.guestEval(e), expr),
        // Фаза 5.2-3: вкладочные варианты — тот же хук, с явным tabId.
        actIn: (tabId, payload) => app.page.evaluate(
          ([t, p]) => window.__hermesE2E!.browserAct(p, t), [tabId, payload] as [string, Record<string, unknown>]),
        witIn: (tabId, expr) => app.page.evaluate(
          ([t, e]) => window.__hermesE2E!.guestEval(e, t), [tabId, expr] as [string, string]),
        fixtureUrl: (path: string) => fixturesServer.url(path),
        humanClick: (selector: string) =>
          app.page.$eval(selector, el => (el as HTMLElement).click()),
        openNewTab: async (url, tabId) => {
          await app.page.evaluate(
            ([u, t]) => window.__hermesE2E!.openUrl(u, { newTab: true, tabId: t }), [url, tabId] as [string, string])

          const deadline = Date.now() + 20_000

          while (Date.now() < deadline) {
            const ready = await app.page.evaluate(t => window.__hermesE2E!.guestReady(1000), tabId).catch(() => false)

            if (ready) {
              return true
            }

            await app.page.waitForTimeout(150)
          }

          return false
        },
        humanInput: event => app.page.evaluate(ev => window.__hermesE2E!.humanInput(ev), event),
        handBack: () => void app.page.evaluate(() => window.__hermesE2E!.handBack()),
        uiBanner: () => app.page.evaluate(() => window.__hermesE2E!.bannerVisible())
      }

      const outcomes = await SCENARIOS[cell.fixture](ctx)

      expect(outcomes.length, 'сценарий вернул действия').toBeGreaterThan(0)

      const knownRed = KNOWN_RED[key]
      const violations = outcomes.filter(o => o.success && !o.witnessOk)

      if (knownRed) {
        // Храповик известной красноты (§6.4.7): дефект обязан воспроизводиться.
        // Стал зелёным — значит починили: перенеси клетку в MUST_PASS, иначе
        // покрытие потери тихо сгорят вместе с краснотой.
        expect(
          violations.length,
          `[${key}] известный дефект («${knownRed}») не воспроизвёлся — клетка стала зелёной; перенеси её из KNOWN_RED в MUST_PASS осознанно`
        ).toBeGreaterThan(0)
      } else {
        for (const o of outcomes) {
          // Инвариант гейта №1 (§6.4.2): ноль ложных done — ВЕЗДЕ.
          if (o.success) {
            expect(o.witnessOk, `ЛОЖНЫЙ done [${key}] ${o.label}: ${o.detail}`).toBe(true)
          }

          if (mustPass) {
            expect(o.success, `[must-pass ${key}] ${o.label}: ${o.detail}`).toBe(true)
            expect(o.witnessOk, `[must-pass ${key}] свидетель ${o.label}: ${o.detail}`).toBe(true)
          }
        }
      }
    } finally {
      await app.cleanup()
    }
  })
}
