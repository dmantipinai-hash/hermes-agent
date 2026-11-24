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
      '- … (+2 more; pass max to raise the cap)'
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
