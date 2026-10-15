/**
 * Unit tests for the AX snapshot planner/driver (фаза 3) on canned trees and
 * a fake CDP `send`: формат = живой сэмпл headless browser_snapshot
 * (agent-browser CLI 0.26.0), BFS-нумерация рефов, обрезка пустых поддеревьев,
 * парковка рефов в держатель страницы.
 */

import { expect, test } from 'vitest'

import {
  buildAxSnapshot,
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
    { backendDOMNodeId: 106, index: 6 },
    { backendDOMNodeId: 107, index: 5 }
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
  expect(parks.map(p => (p.params?.arguments as Array<{ value: number }>)[0]?.value)).toEqual([0, 1, 2, 3, 4, 6, 5])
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
