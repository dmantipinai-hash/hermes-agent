/**
 * Unit tests for the AX snapshot planner/driver (фаза 3) on canned trees and
 * a fake CDP `send`: формат = живой сэмпл headless browser_snapshot
 * (agent-browser CLI 0.26.0), BFS-нумерация рефов, обрезка пустых поддеревьев,
 * парковка рефов в держатель страницы.
 */

import { expect, test } from 'vitest'

import {
  buildAxSnapshot,
  detectChallenge,
  planAxSnapshot,
  type AxNode,
  type AxSnapshotDeps
} from './browser-host-snapshot'

/** Живой сэмпл agent-browser (file:///tmp/ax-demo.html) — эталон формата.
 *  Роли — СТРОЧНЫЕ строки, как их даёт getFullAXTree на Electron 40
 *  (зонд 15.10: textbox/searchbox/combobox/checkbox; RootWebArea — с
 *  заглавной). camelCase-алиасы картятся тоже — тест ниже. */
const LIVE_TREE: AxNode[] = [
  {
    nodeId: 'root',
    role: { value: 'RootWebArea' },
    name: { value: 'Demo' },
    childIds: ['h', 'inp', 'btn', 'lnk', 'sel', 'lbl']
  },
  {
    nodeId: 'h',
    parentId: 'root',
    backendDOMNodeId: 101,
    role: { value: 'heading' },
    name: { value: 'Hi' },
    properties: [{ name: 'level', value: { value: 1 } }]
  },
  {
    nodeId: 'inp',
    parentId: 'root',
    backendDOMNodeId: 102,
    role: { value: 'textbox' },
    name: { value: 'Search' }
  },
  {
    nodeId: 'btn',
    parentId: 'root',
    backendDOMNodeId: 103,
    role: { value: 'button' },
    name: { value: 'Go' }
  },
  {
    nodeId: 'lnk',
    parentId: 'root',
    backendDOMNodeId: 104,
    role: { value: 'link' },
    name: { value: 'A link' }
  },
  {
    nodeId: 'sel',
    parentId: 'root',
    backendDOMNodeId: 105,
    role: { value: 'combobox' },
    value: { value: 'a' },
    properties: [{ name: 'expanded', value: { value: false } }],
    childIds: ['popup']
  },
  {
    nodeId: 'popup',
    parentId: 'sel',
    role: { value: 'MenuListPopup' },
    childIds: ['opt']
  },
  {
    nodeId: 'opt',
    parentId: 'popup',
    backendDOMNodeId: 106,
    role: { value: 'option' },
    name: { value: 'a' },
    properties: [{ name: 'selected', value: { value: true } }]
  },
  {
    nodeId: 'lbl',
    parentId: 'root',
    backendDOMNodeId: 107,
    role: { value: 'checkbox' },
    name: { value: 'Check me' },
    properties: [{ name: 'checked', value: { value: false } }]
  }
]

test('planAxSnapshot: дословный формат живого сэмпла agent-browser', () => {
  const plan = planAxSnapshot(LIVE_TREE)

  expect(plan.snapshot).toBe(
    [
      '- heading "Hi" [level=1, ref=e1]',
      '- textbox "Search" [ref=e2]',
      '- button "Go" [ref=e3]',
      '- link "A link" [ref=e4]',
      '- combobox [expanded=false, ref=e5]: a',
      '  - MenuListPopup',
      '    - option "a" [selected, ref=e7]',
      '- checkbox "Check me" [checked=false, ref=e6]'
    ].join('\n')
  )

  // Нумерация BFS: option на глубине дерева — e7 ПОСЛЕ чекбокса e6.
  expect(plan.elements.map(e => e.ref)).toEqual([
    '@e1',
    '@e2',
    '@e3',
    '@e4',
    '@e5',
    '@e7',
    '@e6'
  ])

  // Индексы парковки — 0-based позиции рефов для holder.nodes.
  expect(plan.refNodes).toEqual([
    { backendDOMNodeId: 101, index: 0 },
    { backendDOMNodeId: 102, index: 1 },
    { backendDOMNodeId: 103, index: 2 },
    { backendDOMNodeId: 104, index: 3 },
    { backendDOMNodeId: 105, index: 4 },
    { backendDOMNodeId: 107, index: 5 },
    { backendDOMNodeId: 106, index: 6 }
  ])

  expect(plan.truncated).toBe(0)
})

test('planAxSnapshot: поля ввода получают рефы — живые строчные роли Electron 40', () => {
  // Блокер приёмки Локи фазы 3: карта ролей была camelCase, а реальный
  // getFullAXTree даёт строчные (textbox/searchbox/combobox/checkbox/
  // radio/menuitem/spinbutton — зонд 15.10) → ВСЕ поля ввода вырезались
  // из снимка, ввод по рефу был невыполним. Пиним оба написания.
  const tree: AxNode[] = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['a', 'b', 'c', 'd'] },
    { nodeId: 'a', parentId: 'root', backendDOMNodeId: 1, role: { value: 'textbox' }, name: { value: 'Q' } },
    { nodeId: 'b', parentId: 'root', backendDOMNodeId: 2, role: { value: 'searchbox' } },
    { nodeId: 'c', parentId: 'root', backendDOMNodeId: 3, role: { value: 'checkbox' } },
    { nodeId: 'd', parentId: 'root', backendDOMNodeId: 4, role: { value: 'radio' } }
  ]

  const plan = planAxSnapshot(tree)

  expect(plan.snapshot).toBe(
    ['- textbox "Q" [ref=e1]', '- searchbox [ref=e2]', '- checkbox [ref=e3]', '- radio [ref=e4]'].join('\n')
  )

  // camelCase-алиасы (другая сериализация Chromium) картятся в те же ARIA-имена
  const camel: AxNode[] = [
    { nodeId: 'root', role: { value: 'rootWebArea' }, childIds: ['a'] },
    { nodeId: 'a', parentId: 'root', backendDOMNodeId: 1, role: { value: 'textField' }, name: { value: 'Q' } }
  ]

  expect(planAxSnapshot(camel).snapshot).toBe('- textbox "Q" [ref=e1]')
})

test('planAxSnapshot: пустые поддеревья вырезаны, интересное оставлено с гнездом', () => {  const tree: AxNode[] = [
    { nodeId: 'root', role: { value: 'rootWebArea' }, childIds: ['noise', 'docs'] },
    { nodeId: 'noise', parentId: 'root', role: { value: 'genericContainer' }, childIds: ['txt'] },
    { nodeId: 'txt', parentId: 'noise', role: { value: 'staticText' }, name: { value: 'декор' } },
    {
      nodeId: 'docs',
      parentId: 'root',
      role: { value: 'genericContainer' },
      childIds: ['lnk']
    },
    { nodeId: 'lnk', parentId: 'docs', backendDOMNodeId: 201, role: { value: 'link' }, name: { value: 'Docs' } }
  ]

  const plan = planAxSnapshot(tree)

  // структурные роли печатаются с заглавной (как headless MenuListPopup)
  expect(plan.snapshot).toBe(['- GenericContainer', '  - link "Docs" [ref=e1]'].join('\n'))
})

test('planAxSnapshot: кап — интересное за лимитом считается, subtree не осиротевает', () => {
  const plan = planAxSnapshot(LIVE_TREE, 5)

  // e1..e5 разданы, option/checkbox за капом; хвост combobox (MenuListPopup
  // без запечатлённых потомков) отваливается ЦЕЛИКОМ — в «+2 more».
  expect(plan.snapshot).toBe(
    [
      '- heading "Hi" [level=1, ref=e1]',
      '- textbox "Search" [ref=e2]',
      '- button "Go" [ref=e3]',
      '- link "A link" [ref=e4]',
      '- combobox [expanded=false, ref=e5]: a',
      '- … (+2 more; full=true raises the ref limit and adds page text)'
    ].join('\n')
  )
  expect(plan.truncated).toBe(2)
  expect(plan.refNodes).toHaveLength(5)
})

test('buildAxSnapshot: getFullAXTree → сброс держателя → парковка каждого рефа', async () => {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
  const deps: AxSnapshotDeps = {
    send: async (method, params = {}) => {
      calls.push({ method, params })

      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: LIVE_TREE }
      }

      if (method === 'DOM.resolveNode') {
        return { object: { objectId: `obj-${(params as { backendNodeId: number }).backendNodeId}` } }
      }

      return {}
    }
  }

  const out = await buildAxSnapshot(deps)

  expect(out?.parked).toBe(7)

  const reset = calls.find(c => c.method === 'Runtime.evaluate')

  expect(String(reset?.params?.expression ?? '')).toContain('__hermesActHolder')

  const parks = calls.filter(c => c.method === 'Runtime.callFunctionOn')

  expect(parks).toHaveLength(7)
  // каждый вызов: objectId из resolveNode + 0-based индекс аргументом
  expect(parks.map(p => (p.params?.arguments as Array<{ value: number }>)[0]?.value)).toEqual([0, 1, 2, 3, 4, 5, 6])
  expect(parks.every(p => String(p.params?.objectId ?? '').startsWith('obj-'))).toBe(true)
  expect(String(parks[0]?.params?.functionDeclaration ?? '')).toContain('nodes[index] = this')
})

test('buildAxSnapshot: узел умер между снимком и парковкой — остальные паркуются', async () => {
  const deps: AxSnapshotDeps = {
    send: async (method, params = {}) => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: LIVE_TREE }
      }

      if (method === 'DOM.resolveNode') {
        const id = (params as { backendNodeId: number }).backendNodeId

        if (id === 105) {
          throw new Error('No node with given id found')
        }

        return { object: { objectId: `obj-${id}` } }
      }

      return {}
    }
  }

  const out = await buildAxSnapshot(deps)

  expect(out?.parked).toBe(6)
  // сам план не порушен: реф e5 у combobox остался в тексте
  expect(out?.snapshot).toContain('combobox [expanded=false, ref=e5]')
})

test('buildAxSnapshot: пустое дерево — undefined, вызывающий честно падает к DOM-обходу', async () => {
  const deps: AxSnapshotDeps = {
    send: async method => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: [] }
      }

      return {}
    }
  }

  expect(await buildAxSnapshot(deps)).toBeUndefined()
})

test('buildAxSnapshot: параметр парковки — functionDeclaration, не function', async () => {
  // Регрессия живого бага гейта фазы 3: с «function» CDP отвечает Invalid
  // parameters — каждый реф молча падал в catch, locate умирал на «Unknown
  // element @eN». Имя параметра — контракт, пиним его.
  const parks: Array<Record<string, unknown>> = []
  const deps: AxSnapshotDeps = {
    send: async (method, params = {}) => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: LIVE_TREE }
      }

      if (method === 'DOM.resolveNode') {
        return { object: { objectId: `obj-${(params as { backendNodeId: number }).backendNodeId}` } }
      }

      if (method === 'Runtime.callFunctionOn') {
        parks.push(params)
      }

      return {}
    }
  }

  await buildAxSnapshot(deps)

  expect(parks).toHaveLength(7)
  expect(parks.every(p => typeof p.functionDeclaration === 'string' && !('function' in p))).toBe(true)
})

test('buildAxSnapshot: сеть безопасности — узлы в чужом мире не считаются запаркованными', async () => {
  // callFunctionOn отвечает успех, но основной мир держателя не видит: счёт
  // из страницы честно понижает parked (ответ получит note, рефы не соврут).
  const deps: AxSnapshotDeps = {
    send: async (method, params = {}) => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: LIVE_TREE }
      }

      if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('for (var i')) {
        return { result: { value: 0 } }
      }

      return {}
    }
  }

  const out = await buildAxSnapshot(deps)

  expect(out?.parked).toBe(0)
  expect(out?.refNodes).toHaveLength(7)
})

// ── коденрок-фидбек 20.10 (№3): full-снимок несёт текст узлов ──────────────
// Живой эталон agent-browser CLI 0.26.0 (darwin-arm64, 20.10): полный
// `snapshot` печатает `- paragraph` → `- StaticText "…"`, компактный `-c` —
// нет. Структурные роли — строчными (generic/article/paragraph).

const CARD_TREE: AxNode[] = [
  { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['h1', 'art', 'btn'] },
  {
    nodeId: 'h1',
    parentId: 'root',
    backendDOMNodeId: 1,
    role: { value: 'heading' },
    name: { value: 'Teams' },
    properties: [{ name: 'level', value: { value: 1 } }]
  },
  { nodeId: 'art', parentId: 'root', role: { value: 'article' }, childIds: ['h3', 'p', 'meta'] },
  { nodeId: 'h3', parentId: 'art', backendDOMNodeId: 2, role: { value: 'heading' }, name: { value: 'TraderAI' }, properties: [{ name: 'level', value: { value: 3 } }] },
  { nodeId: 'p', parentId: 'art', role: { value: 'paragraph' }, childIds: ['st'] },
  { nodeId: 'st', parentId: 'p', role: { value: 'StaticText' }, name: { value: 'ML engineers copilot' } },
  { nodeId: 'meta', parentId: 'art', role: { value: 'StaticText' }, name: { value: '1/4 Ищут' } },
  { nodeId: 'btn', parentId: 'root', backendDOMNodeId: 3, role: { value: 'button' }, name: { value: 'Next page' } }
]

test('full: текст карточек печатается — paragraph/StaticText как у полного snapshot CLI', () => {
  const plan = planAxSnapshot(CARD_TREE, 120, { full: true })

  expect(plan.snapshot).toContain('- article')
  expect(plan.snapshot).toContain('- paragraph')
  expect(plan.snapshot).toContain('- StaticText "ML engineers copilot"')
  expect(plan.snapshot).toContain('- StaticText "1/4 Ищут"')
  expect(plan.snapshot).toContain('heading "TraderAI"')
})

test('compact: той же страницы текста НЕТ — паритет с headless snapshot -c', () => {
  const plan = planAxSnapshot(CARD_TREE, 120)

  expect(plan.snapshot).not.toContain('ML engineers copilot')
  expect(plan.snapshot).not.toContain('1/4')
  expect(plan.snapshot).not.toContain('- paragraph')
  expect(plan.snapshot).toContain('heading "TraderAI" [level=3, ref=')
})

test('full: текст НЕ получает рефа — рефы только интерактивным, как у headless', () => {
  const plan = planAxSnapshot(CARD_TREE, 120, { full: true })

  const refLines = plan.snapshot.split('\n').filter(line => line.includes('ref='))

  expect(refLines.every(line => !line.includes('StaticText'))).toBe(true)
  expect(plan.elements.every(el => el.role !== 'StaticText')).toBe(true)
})

test('full: структурные роли строчными (generic/article/paragraph), не «Paragraph»', () => {
  const tree: AxNode[] = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['g'] },
    { nodeId: 'g', parentId: 'root', role: { value: 'generic' }, childIds: ['p', 'btn'] },
    { nodeId: 'p', parentId: 'g', role: { value: 'paragraph' }, childIds: ['st'] },
    { nodeId: 'st', parentId: 'p', role: { value: 'StaticText' }, name: { value: 'x' } },
    { nodeId: 'btn', parentId: 'g', backendDOMNodeId: 9, role: { value: 'button' }, name: { value: 'Go' } }
  ]
  const plan = planAxSnapshot(tree, 120, { full: true })

  expect(plan.snapshot.startsWith('- generic')).toBe(true)
  expect(plan.snapshot).toContain('- paragraph')
  expect(plan.snapshot).not.toContain('- Generic')
  expect(plan.snapshot).not.toContain('- Paragraph')
})

test('full: длинный текст ужимается NAME_CAP-ом (одна строка, многоточие)', () => {
  const tree: AxNode[] = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['p'] },
    { nodeId: 'p', parentId: 'root', role: { value: 'paragraph' }, childIds: ['st'] },
    { nodeId: 'st', parentId: 'p', role: { value: 'StaticText' }, name: { value: 'слово '.repeat(80) } }
  ]
  const plan = planAxSnapshot(tree, 120, { full: true })
  const textLine = plan.snapshot.split('\n').find(line => line.includes('StaticText'))

  expect(textLine).toBeDefined()
  expect(textLine!.length).toBeLessThan(220)
  expect(textLine!.trimEnd().endsWith('…"')).toBe(true)
})

test('живой дамп 20.10: ignored-обёртки (html/body) не рвут цепочку вложенности', () => {
  // Ровно форма сырого Accessibility.getFullAXTree Chromium на spa-list.html:
  // root → none[ignored] → none[ignored] → main → article → paragraph →
  // StaticText. До фикса parentPrinted рвался на обёртках: article/paragraph
  // не печатались вообще, рефы «список плоский».
  const tree: AxNode[] = [
    { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['w1'] },
    { nodeId: 'w1', parentId: 'r', role: { value: 'none' }, ignored: true, childIds: ['w2'] },
    { nodeId: 'w2', parentId: 'w1', role: { value: 'none' }, ignored: true, childIds: ['main'] },
    { nodeId: 'main', parentId: 'w2', role: { value: 'main' }, childIds: ['art'] },
    { nodeId: 'art', parentId: 'main', role: { value: 'article' }, childIds: ['h3', 'p', 'seats'] },
    { nodeId: 'h3', parentId: 'art', backendDOMNodeId: 11, role: { value: 'heading' }, name: { value: 'TraderAI' }, properties: [{ name: 'level', value: { value: 3 } }] },
    { nodeId: 'p', parentId: 'art', role: { value: 'paragraph' }, childIds: ['desc'] },
    { nodeId: 'desc', parentId: 'p', role: { value: 'StaticText' }, name: { value: 'ML engineers copilot' } },
    { nodeId: 'seats', parentId: 'art', role: { value: 'StaticText' }, name: { value: '1/4 Ищут' } }
  ]

  const full = planAxSnapshot(tree, 120, { full: true })
  const lines = full.snapshot.split('\n')

  expect(full.snapshot).toContain('- main')
  expect(full.snapshot).toContain('- article')
  expect(full.snapshot).toContain('- paragraph')
  expect(full.snapshot).toContain('- StaticText "ML engineers copilot"')
  expect(full.snapshot).toContain('- StaticText "1/4 Ищут"')
  // вложенность: article глубже main, текст глубже article
  expect(lines.findIndex(l => l.includes('- main'))).toBeLessThan(lines.findIndex(l => l.includes('- article')))
  expect(lines.findIndex(l => l.includes('- article'))).toBeLessThan(lines.findIndex(l => l.includes('ML engineers')))

  // компакт: структурные строки с рефами в поддереве печатаются (эталон CLI:
  // «- generic / - article» в компактном снимке), текста нет
  const compact = planAxSnapshot(tree, 120)

  expect(compact.snapshot).toContain('- main')
  expect(compact.snapshot).toContain('- article')
  expect(compact.snapshot).not.toContain('ML engineers')
})

test('живой дамп 20.10: StaticText-дубль имени кнопки не печатается, чужой текст — печатается', () => {
  const tree: AxNode[] = [
    { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['btn'] },
    { nodeId: 'btn', parentId: 'r', backendDOMNodeId: 5, role: { value: 'button' }, name: { value: 'Go' }, childIds: ['st1'] },
    { nodeId: 'st1', parentId: 'btn', role: { value: 'StaticText' }, name: { value: 'Go' } }
  ]

  const plan = planAxSnapshot(tree, 120, { full: true })

  expect(plan.snapshot).toContain('- button "Go" [ref=e1]')
  expect(plan.snapshot.split('\n').filter(l => l.includes('StaticText'))).toEqual([])
})

// ── фаза 5.0 (инцидент Ozon 24.11): детект челленджа человека ──────────────

test('detectChallenge: маркеры антибота узнаются в любом регистре, чистый текст — нет', () => {
  expect(detectChallenge('- StaticText "Подтвердите, что Вы не робот"')).toBe('подтвердите, что вы не робот')
  expect(detectChallenge('- button "PRESS & HOLD to continue"')).toBe('press & hold')
  expect(detectChallenge('- heading "Just a moment..."')).toBe('just a moment')
  expect(detectChallenge('- StaticText "Проверка безопасности"')).toBe('проверка безопасности')

  expect(detectChallenge('- heading "Кефир Простоквашино 930 г"')).toBeUndefined()
  expect(detectChallenge('- button "В корзину" [ref=e1]')).toBeUndefined()
  expect(detectChallenge('')).toBeUndefined()
})

// ── фаза 5.1 (§2.5): дельта-снимок ────────────────────────────────────────

const SHOP_TREE: AxNode[] = [
  { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['a', 'b'] },
  { nodeId: 'a', parentId: 'r', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'В корзину' } },
  { nodeId: 'b', parentId: 'r', backendDOMNodeId: 2, role: { value: 'button' }, name: { value: 'Отзывы' } }
]

function baselineOf(plan: ReturnType<typeof planAxSnapshot>): Map<number, string> {
  // fingerprint'ы узлов — как их соберёт buildAxSnapshot
  const nodes = SHOP_TREE.filter(n => typeof n.backendDOMNodeId === 'number')
  const fp = new Map<number, string>()

  for (const n of nodes) {
    fp.set(n.backendDOMNodeId as number, `${String(n.role?.value ?? '')}|${String(n.name?.value ?? '')}||`)
  }

  return fp
}

test('delta: без prev снимок полный; с prev — только изменившееся + счётчики', () => {
  const full = planAxSnapshot(SHOP_TREE, 120)

  expect(full.snapshot).toContain('button "В корзину" [ref=e1]')
  expect(full.snapshot).toContain('button "Отзывы" [ref=e2]')
  expect(full.delta).toBeUndefined()

  // страница изменилась: кнопка стала «В корзине», отзывы не тронуты
  const changed: AxNode[] = [
    { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['a', 'b'] },
    { nodeId: 'a', parentId: 'r', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'В корзине' } },
    { nodeId: 'b', parentId: 'r', backendDOMNodeId: 2, role: { value: 'button' }, name: { value: 'Отзывы' } }
  ]
  const prev = new Map<number, string>([
    [1, 'button|В корзину||'],
    [2, 'button|Отзывы||']
  ])
  const delta = planAxSnapshot(changed, 120, { prev })

  expect(delta.snapshot).toContain('button "В корзине"')
  expect(delta.snapshot).not.toContain('button "Отзывы"')
  expect(delta.snapshot).toContain('delta:')
  expect(delta.delta?.unchanged).toBe(1)
  expect(delta.delta?.gone).toEqual([])
  // парковка полная: оба рефа в holder, скрытый тоже
  expect(delta.refNodes).toHaveLength(2)
})

test('delta: исчезнувшие узлы попадают в gone с ролью и именем', () => {
  const prev = new Map<number, string>([
    [1, 'button|В корзину||'],
    [2, 'button|Отзывы||']
  ])
  const after: AxNode[] = [
    { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['a'] },
    { nodeId: 'a', parentId: 'r', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'В корзину' } }
  ]
  const delta = planAxSnapshot(after, 120, { prev })

  expect(delta.delta?.gone).toEqual([{ name: 'Отзывы', role: 'button' }])
  expect(delta.snapshot).toContain('gone')
})

test('delta: full=true отключает дельту — полный снимок с текстом', () => {
  const prev = new Map<number, string>([[1, 'button|В корзину||']])
  const plan = planAxSnapshot(SHOP_TREE, 120, { full: true, prev })

  expect(plan.snapshot).toContain('button "В корзину" [ref=e1]')
  expect(plan.snapshot).toContain('button "Отзывы" [ref=e2]')
  expect(plan.delta).toBeUndefined()
})

// ── рывок 5.1.1 (приёмка Локи, прогон 2): дельта после перехода ────────────

function linkPage(linkCount: number): AxNode[] {
  const tree: AxNode[] = [{ nodeId: 'r', role: { value: 'RootWebArea' }, childIds: [] }]
  const ids: string[] = []

  for (let i = 1; i <= linkCount; i += 1) {
    const id = `l${i}`

    ids.push(id)
    tree.push({ nodeId: id, parentId: 'r', backendDOMNodeId: i, role: { value: 'link' }, name: { value: `Ссылка ${i}` } })
  }

  // поддерево БЕЗ рефов: контейнер → абзац → текст
  tree[0].childIds = [...ids, 'g']
  tree.push({ nodeId: 'g', parentId: 'r', role: { value: 'generic' }, childIds: ['p'] })
  tree.push({ nodeId: 'p', parentId: 'g', role: { value: 'paragraph' }, childIds: ['st'] })
  tree.push({ nodeId: 'st', parentId: 'p', backendDOMNodeId: 500, role: { value: 'StaticText' }, name: { value: 'текст страницы' } })

  return tree
}

test('delta compact: после смены документа едут только узлы с рефами — не вся страница', () => {
  // prev — база прежней страницы: всё дерево «new». Приёмка Локи: в ответе
  // «Ордена» 331 напечатанная ссылка на 120 рефов, navigate «Вторая мировая»
  // = 209 КБ — ссылки за лимитом и пустые структурные строки съедали ответ.
  const prev = new Map<number, string>([[99, 'button|Go||']])
  const plan = planAxSnapshot(linkPage(5), 2, { prev })

  expect(plan.snapshot.match(/- link /g)).toHaveLength(2)
  expect(plan.truncated).toBe(3)
  expect(plan.snapshot).not.toContain('- generic')
  expect(plan.snapshot).not.toContain('- paragraph')
})

test('полный compact: та же дисциплина без prev — рефы и их гнездо', () => {
  const plan = planAxSnapshot(linkPage(5), 2)

  expect(plan.snapshot.match(/- link /g)).toHaveLength(2)
  expect(plan.snapshot).not.toContain('- generic')
})

test('delta compact: изменившийся текст скрыт, но посчитан в хвосте дельты', () => {
  const before: AxNode[] = [
    { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['btn', 'p'] },
    { nodeId: 'btn', parentId: 'r', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'Корзина' } },
    { nodeId: 'p', parentId: 'r', role: { value: 'paragraph' }, childIds: ['st'] },
    { nodeId: 'st', parentId: 'p', backendDOMNodeId: 2, role: { value: 'StaticText' }, name: { value: 'Корзина пуста' } }
  ]
  const after = before.map(n => (n.nodeId === 'st' ? { ...n, name: { value: 'В корзине 3 товара' } } : n))
  const prev = new Map<number, string>([
    [1, 'button|Корзина||'],
    [2, 'StaticText|Корзина пуста||']
  ])

  const plan = planAxSnapshot(after, 120, { prev })

  expect(plan.snapshot).not.toContain('В корзине 3 товара')
  expect(plan.delta?.textChanged).toBe(1)
  expect(plan.snapshot).toContain('1 text node changed')

  // ничего не менялось — счётчик нулевой и в хвост не едет
  const quiet = planAxSnapshot(before, 120, { prev })

  expect(quiet.delta?.textChanged).toBe(0)
  expect(quiet.snapshot).not.toContain('text node')
})

test('хвост лимита честен: параметра max нет — лимит поднимает full=true', () => {
  const plan = planAxSnapshot(linkPage(5), 2)

  expect(plan.snapshot).not.toContain('pass max')
  expect(plan.snapshot).toContain('+3 more')
  expect(plan.snapshot).toContain('full=true')
})

// ── рывок 5.1.1: стабильные рефы (приёмка Локи: @e111 без навигации стал
//    ссылкой «Петра Толстого»; в проде — click done по чужому узлу) ─────────

/** Выдача поиска: поле, контейнер подсказок (пуст или N option), две кнопки.
 *  Подсказки в обходе дерева стоят РАНЬШЕ кнопок — как dropdown Википедии. */
function suggestPage(suggestions: number): AxNode[] {
  const optionIds: string[] = []
  const tree: AxNode[] = [
    { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['q', 'sug', 'list'] },
    { nodeId: 'q', parentId: 'r', backendDOMNodeId: 10, role: { value: 'searchbox' }, name: { value: 'Найти' } },
    { nodeId: 'sug', parentId: 'r', role: { value: 'listbox' }, childIds: optionIds },
    { nodeId: 'list', parentId: 'r', role: { value: 'generic' }, childIds: ['mikhail', 'andrey'] },
    { nodeId: 'mikhail', parentId: 'list', backendDOMNodeId: 21, role: { value: 'button' }, name: { value: 'Открыть Михаила' } },
    { nodeId: 'andrey', parentId: 'list', backendDOMNodeId: 22, role: { value: 'button' }, name: { value: 'Открыть Андрея' } }
  ]

  for (let i = 1; i <= suggestions; i += 1) {
    const id = `o${i}`

    optionIds.push(id)
    tree.push({ nodeId: id, parentId: 'sug', backendDOMNodeId: 100 + i, role: { value: 'option' }, name: { value: `Подсказка ${i}` } })
  }

  return tree
}

const refOfName = (plan: { elements: Array<{ label: string; ref: string }> }, name: string): string | undefined =>
  plan.elements.find(e => e.label === name)?.ref

test('refs: вставленные перед целью узлы не меняют номер цели', () => {
  const first = planAxSnapshot(suggestPage(0))

  expect(refOfName(first, 'Открыть Михаила')).toBe('@e2')

  // поле получило текст — раскрылись подсказки; навигации не было
  const second = planAxSnapshot(suggestPage(3), 120, { refs: first.refLedger })

  expect(refOfName(second, 'Открыть Михаила')).toBe('@e2')
  expect(refOfName(second, 'Открыть Андрея')).toBe('@e3')
  // новым узлам — свежие номера поверх выданных
  expect(refOfName(second, 'Подсказка 1')).toBe('@e4')
  // в holder цель стоит на месте своего номера
  expect(second.refNodes.find(n => n.backendDOMNodeId === 21)?.index).toBe(1)
})

test('refs: номер не переиспользуется — реф умершего узла не достаётся новому', () => {
  const first = planAxSnapshot(suggestPage(0))
  // «Андрей» ушёл из страницы, на его место в обходе встал новый узел
  const reborn = suggestPage(0).map(n =>
    n.nodeId === 'andrey' ? { ...n, backendDOMNodeId: 23, name: { value: 'Открыть Льва' } } : n
  )

  const second = planAxSnapshot(reborn, 120, { refs: first.refLedger })

  expect(refOfName(second, 'Открыть Льва')).toBe('@e4')
  expect(second.refLedger.byDomId.has(22)).toBe(false)
})

test('refs: при лимите изменившееся адресуемо раньше нетронутого', () => {
  const buttonsPage = (rebuilt: boolean): AxNode[] => {
    const tree: AxNode[] = [{ nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['b1', 'b2', 'b3', 'b4', 'b5'] }]

    for (let i = 1; i <= 5; i += 1) {
      const isNew = rebuilt && i >= 4

      tree.push({
        nodeId: `b${i}`,
        parentId: 'r',
        backendDOMNodeId: isNew ? 40 + i : i,
        role: { value: 'button' },
        name: { value: isNew ? `Обновлено ${i}` : `Кнопка ${i}` }
      })
    }

    return tree
  }

  // первый снимок: лимит 3 — четвёртая и пятая за ним, без рефов
  const first = planAxSnapshot(buttonsPage(false), 3)

  expect(refOfName(first, 'Кнопка 3')).toBe('@e3')
  expect(first.truncated).toBe(2)

  // клик пересобрал кнопки 4 и 5 (новые узлы) — дельта обязана их адресовать
  const prev = new Map<number, string>([
    [1, 'button|Кнопка 1||'],
    [2, 'button|Кнопка 2||'],
    [3, 'button|Кнопка 3||']
  ])
  const second = planAxSnapshot(buttonsPage(true), 3, { prev, refs: first.refLedger })

  expect(refOfName(second, 'Обновлено 4')).toBe('@e4')
  expect(refOfName(second, 'Обновлено 5')).toBe('@e5')
  // нетронутые уступили место: живых рефов не больше лимита, выживший номер не сдвинут
  // (дельта его не печатает — он не изменился; номер смотрим в ledger)
  expect(second.refLedger.byDomId.get(1)).toBe(1)
  expect(second.refLedger.byDomId.has(2)).toBe(false)
  expect(second.refNodes).toHaveLength(3)
  expect(second.truncated).toBe(2)
})

test('buildAxSnapshot: ledger принимается обратно и едет в результате; парки по стабильным номерам', async () => {
  let suggestions = 0
  const parks: Array<{ objectId?: string; index?: number }> = []
  const deps: AxSnapshotDeps = {
    send: async (method, params = {}) => {
      if (method === 'Accessibility.getFullAXTree') {
        return { nodes: suggestPage(suggestions) }
      }

      if (method === 'DOM.resolveNode') {
        return { object: { objectId: `obj-${(params as { backendNodeId: number }).backendNodeId}` } }
      }

      if (method === 'Runtime.callFunctionOn') {
        parks.push({
          objectId: String((params as { objectId?: string }).objectId ?? ''),
          index: (params as { arguments: Array<{ value: number }> }).arguments[0]?.value
        })
      }

      return {}
    }
  }

  const first = await buildAxSnapshot(deps)

  suggestions = 3
  const second = await buildAxSnapshot(deps, { refs: first?.refLedger ?? null })

  // до подсказок «Михаил» = e2 → после них тот же узел на том же индексе
  expect(parks.filter(p => p.objectId === 'obj-21').map(p => p.index)).toEqual([1, 1])
  expect(second?.refLedger.byDomId.get(101)).toBe(4)
})

// ── рывок 5.2, часть 2 (А): кликабельные узлы без роли ─────────────────────
// Живой зонд Ozon 26.11: строка адреса — div с cursor:pointer и своим
// click-слушателем, в AX — generic БЕЗ имени и свойств; календарь Ozon
// Travel — 72 ячейки-дни и 13 вкладок месяцев, все generic + курс-рука.
// Кандидатов на страницу даёт ценз DOM (clickableCensus), планировщик лишь
// принимает карту «узел AX → подпись».

const OZON_HEADER: AxNode[] = [
  { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['banner'] },
  { nodeId: 'banner', parentId: 'root', backendDOMNodeId: 10, role: { value: 'banner' }, childIds: ['addr', 'cart'] },
  { nodeId: 'addr', parentId: 'banner', backendDOMNodeId: 336, role: { value: 'generic' }, childIds: ['addrText'] },
  { nodeId: 'addrText', parentId: 'addr', backendDOMNodeId: 18, role: { value: 'StaticText' }, name: { value: 'Москва, ул. Ленина' } },
  { nodeId: 'cart', parentId: 'banner', backendDOMNodeId: 339, role: { value: 'link' }, name: { value: 'Корзина' } }
]

/** Календарь Ozon Travel: N ячеек-дней, каждая generic с текстом-потомком. */
const calendarPage = (days: number): AxNode[] => {
  const tree: AxNode[] = [{ nodeId: 'root', role: { value: 'RootWebArea' }, childIds: [] }]

  for (let day = 1; day <= days; day += 1) {
    tree[0].childIds!.push(`day${day}`)
    tree.push({ nodeId: `day${day}`, parentId: 'root', backendDOMNodeId: 1000 + day, role: { value: 'generic' }, childIds: [`t${day}`] })
    tree.push({ nodeId: `t${day}`, parentId: `day${day}`, backendDOMNodeId: 2000 + day, role: { value: 'StaticText' }, name: { value: String(day) } })
  }

  return tree
}

const DAYS_CLICKABLE = (days: number): Map<number, string> =>
  new Map(Array.from({ length: days }, (_, i) => [1001 + i, String(i + 1)]))

/** Baseline дельты для спокойного календаря (fingerprint'ы как у драйвера). */
const calendarBaseline = (days: number): Map<number, string> =>
  new Map(
    calendarPage(days)
      .filter(node => typeof node.backendDOMNodeId === 'number')
      .map(node => [
        node.backendDOMNodeId as number,
        node.role?.value === 'generic' ? 'generic|||' : `StaticText|${String(node.name?.value ?? '')}||`
      ])
  )

test('clickable: строка адреса Ozon — generic получает реф и подпись; без ценза снимок как прежде', () => {
  // как прежде: узел без роли не адресуется — его текст в компакт не печатается
  const blind = planAxSnapshot(OZON_HEADER)

  expect(blind.snapshot).toBe(['- banner', '  - link "Корзина" [ref=e1]'].join('\n'))

  const plan = planAxSnapshot(OZON_HEADER, 120, { clickable: new Map([[336, 'Москва, ул. Ленина']]) })

  expect(plan.snapshot).toBe(['- banner', '  - generic "Москва, ул. Ленина" [ref=e1]', '  - link "Корзина" [ref=e2]'].join('\n'))
  expect(plan.elements).toEqual([
    { label: 'Москва, ул. Ленина', ref: '@e1', role: 'generic' },
    { label: 'Корзина', ref: '@e2', role: 'link' }
  ])
  // парковка та же, что у кнопок: узел ляжет в holder.nodes[0]
  expect(plan.refNodes).toEqual([
    { backendDOMNodeId: 336, index: 0 },
    { backendDOMNodeId: 339, index: 1 }
  ])
})

test('clickable: у узла с собственным именем AX подпись ценза его не подменяет', () => {
  // ячейка LayoutTable несёт имя «28» — его и печатаем
  const tree: AxNode[] = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['cell'] },
    { nodeId: 'cell', parentId: 'root', backendDOMNodeId: 77, role: { value: 'LayoutTableCell' }, name: { value: '28' } }
  ]

  const plan = planAxSnapshot(tree, 120, { clickable: new Map([[77, '28 ноября, суббота']]) })

  expect(plan.snapshot).toBe('- LayoutTableCell "28" [ref=e1]')
})

test('clickable: бюджет — на спокойном первом снимке промо-рефов не больше 24; полный снимок бюджета не знает', () => {
  const calm = planAxSnapshot(calendarPage(30), 120, { clickable: DAYS_CLICKABLE(30) })

  expect(calm.refNodes).toHaveLength(24)
  expect(calm.truncated).toBe(6)
  // хвост честен: лимит поднимает full=true
  expect(calm.snapshot).toContain('+6 more; full=true raises the ref limit')

  const full = planAxSnapshot(calendarPage(30), 1000, { clickable: DAYS_CLICKABLE(30), full: true })

  expect(full.refNodes).toHaveLength(30)
  expect(full.truncated).toBe(0)
})

test('clickable: только что открывшийся календарь адресуется целиком — изменившееся идёт без бюджета', () => {
  // на странице уже был снимок (в базе кнопка «Поиск»): 30 новых ячеек — дельта
  const opened = planAxSnapshot(calendarPage(30), 120, { clickable: DAYS_CLICKABLE(30), prev: new Map([[999, 'button|Поиск||']]) })

  expect(opened.refNodes).toHaveLength(30)
  expect(opened.snapshot).toContain('- generic "27" [ref=e27]')
})

test('clickable: выданный промо-реф жив, пока жив узел — бюджет не снимает его на следующем снимке', () => {
  const opened = planAxSnapshot(calendarPage(30), 120, { clickable: DAYS_CLICKABLE(30), prev: new Map([[999, 'button|Поиск||']]) })
  const quiet = planAxSnapshot(calendarPage(30), 120, { clickable: DAYS_CLICKABLE(30), prev: calendarBaseline(30), refs: opened.refLedger })

  expect(quiet.refNodes).toHaveLength(30)
  // номер тот же: узел 27-го дня стоит на своём индексе
  expect(opened.refNodes.find(n => n.backendDOMNodeId === 1027)?.index).toBe(quiet.refNodes.find(n => n.backendDOMNodeId === 1027)?.index)
  // и в спокойной дельте он не перепечатан
  expect(quiet.snapshot).not.toContain('[ref=e27]')
})

test('clickable: настоящая роль, текст и ignored-узлы промоушен не удваивают и не поднимают', () => {
  const tree: AxNode[] = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['btn', 'txt', 'hidden', 'real'] },
    { nodeId: 'btn', parentId: 'root', backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'В корзину' } },
    { nodeId: 'txt', parentId: 'root', backendDOMNodeId: 2, role: { value: 'StaticText' }, name: { value: 'просто текст' } },
    { nodeId: 'hidden', parentId: 'root', backendDOMNodeId: 3, role: { value: 'generic' }, ignored: true, name: { value: 'спрятан' } },
    { nodeId: 'real', parentId: 'root', backendDOMNodeId: 4, role: { value: 'generic' } }
  ]
  const clickable = new Map([
    [1, 'кнопка'],
    [2, 'текст'],
    [3, 'спрятан'],
    [4, 'Настоящий кандидат']
  ])

  const plan = planAxSnapshot(tree, 120, { clickable })

  expect(plan.snapshot).toBe(['- button "В корзину" [ref=e1]', '- generic "Настоящий кандидат" [ref=e2]'].join('\n'))
  expect(plan.truncated).toBe(0)
})

test('clickable: full-снимок не печатает текст-дубль подписи промо-узла', () => {
  const plan = planAxSnapshot(OZON_HEADER, 1000, { clickable: new Map([[336, 'Москва, ул. Ленина']]), full: true })

  expect(plan.snapshot).toContain('- generic "Москва, ул. Ленина" [ref=e1]')
  expect(plan.snapshot).not.toContain('StaticText "Москва, ул. Ленина"')
})

// ── драйвер: ценз DOM → сверка с AX → промо-узел парковится как остальные ──

interface CensusPage {
  cands: Array<{ d: number; tag: string; label: string }>
  total: number
}

function censusDeps(page: CensusPage, opts: { docNodes?: number[]; described?: Record<number, { backendNodeId: number; nodeName: string }>; censusFails?: boolean } = {}) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
  const docNodes = opts.docNodes ?? Array.from({ length: page.total }, (_, i) => 100 + i)
  const described: Record<number, { backendNodeId: number; nodeName: string }> = opts.described ?? {
    101: { backendNodeId: 336, nodeName: 'DIV' }
  }

  const send: AxSnapshotDeps['send'] = async (method, params = {}) => {
    calls.push({ method, params })

    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: OZON_HEADER }
    }

    if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('querySelectorAll')) {
      if (opts.censusFails) {
        throw new Error('context destroyed')
      }

      return { result: { value: JSON.stringify(page) } }
    }

    if (method === 'DOM.getDocument') {
      return { root: { nodeId: 1 } }
    }

    if (method === 'DOM.querySelectorAll') {
      return { nodeIds: docNodes }
    }

    if (method === 'DOM.describeNode') {
      return { node: described[Number((params as { nodeId: number }).nodeId)] }
    }

    if (method === 'DOM.resolveNode') {
      return { object: { objectId: `obj-${(params as { backendNodeId: number }).backendNodeId}` } }
    }

    return {}
  }

  return { deps: { send } as AxSnapshotDeps, calls }
}

test('buildAxSnapshot: кликабельный generic из ценза получает реф, подпись и парковку', async () => {
  const { deps, calls } = censusDeps({ total: 3, cands: [{ d: 1, tag: 'DIV', label: 'Москва, ул. Ленина' }] })

  const out = await buildAxSnapshot(deps)

  expect(out?.snapshot).toContain('- generic "Москва, ул. Ленина" [ref=e1]')
  expect(out?.refNodes).toEqual([
    { backendDOMNodeId: 336, index: 0 },
    { backendDOMNodeId: 339, index: 1 }
  ])
  // сверка шла по индексу ценза → nodeId 101 → backendNodeId узла
  expect(calls.find(c => c.method === 'DOM.describeNode')?.params).toEqual({ nodeId: 101 })
  expect(calls.filter(c => c.method === 'DOM.resolveNode').map(c => c.params?.backendNodeId)).toEqual([336, 339])
  expect(out?.parked).toBe(2)
})

test('buildAxSnapshot: DOM сдвинулся между цензом и сверкой — промоушен честно пропускается', async () => {
  // ценз видел 3 элемента, DOM.querySelectorAll — уже 2: индексам верить нельзя
  const { deps, calls } = censusDeps({ total: 3, cands: [{ d: 1, tag: 'DIV', label: 'Адрес' }] }, { docNodes: [100, 101] })

  const out = await buildAxSnapshot(deps)

  expect(out?.snapshot).toBe(['- banner', '  - link "Корзина" [ref=e1]'].join('\n'))
  expect(calls.some(c => c.method === 'DOM.describeNode')).toBe(false)
})

test('buildAxSnapshot: тег на индексе не совпал — кандидат пропущен, снимок цел', async () => {
  const { deps } = censusDeps({ total: 3, cands: [{ d: 1, tag: 'DIV', label: 'Адрес' }] }, { described: { 101: { backendNodeId: 336, nodeName: 'SPAN' } } })

  const out = await buildAxSnapshot(deps)

  expect(out?.snapshot).not.toContain('ref=e2')
  expect(out?.refNodes).toEqual([{ backendDOMNodeId: 339, index: 0 }])
})

test('buildAxSnapshot: ценз упал (навигация, чужой мир) — снимок строится как прежде', async () => {
  const { deps } = censusDeps({ total: 3, cands: [{ d: 1, tag: 'DIV', label: 'Адрес' }] }, { censusFails: true })

  const out = await buildAxSnapshot(deps)

  expect(out?.snapshot).toBe(['- banner', '  - link "Корзина" [ref=e1]'].join('\n'))
})

test('buildAxSnapshot: кандидатов нет — лишних раунд-трипов DOM-домен не получает', async () => {
  const { deps, calls } = censusDeps({ total: 3, cands: [] })

  await buildAxSnapshot(deps)

  expect(calls.some(c => c.method === 'DOM.getDocument' || c.method === 'DOM.querySelectorAll' || c.method === 'DOM.describeNode')).toBe(false)
})
