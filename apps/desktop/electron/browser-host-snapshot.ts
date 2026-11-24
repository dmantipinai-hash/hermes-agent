/**
 * BrowserHost AX-снимок — фаза 3 (план v1 «Браузер агента», фаза 3: «снимок
 * на AX-дереве; формат = формат browser_snapshot»).
 *
 * Инвентарь строится из Accessibility-дерева (Accessibility.getFullAXTree) и
 * форматируется в формат headless browser_snapshot (снят живьём с
 * agent-browser CLI 0.26.0 — целевой контракт «один и тот же промпт агента
 * работает и headless, и в панели»):
 *
 *   - heading "Hi" [level=1, ref=e1]
 *   - textbox "Search" [ref=e2]
 *   - combobox [expanded=false, ref=e5]: a
 *     - MenuListPopup
 *       - option "a" [selected, ref=e7]
 *
 * Рефы паркуются в тот же держатель страницы (window.__hermesActHolder),
 * которым пользуется act-in-page: locate по «@eN» находит живой узел, и вся
 * машинерия глаголов (свидетели, landedExact, репар) не меняется. On-screen
 * узлы уходят в holder.field прямо из парковочной функции — держатель
 * остаётся согласованным для оверлея. Один refspace на путь: AX — у CDP,
 * DOM-обход collect() — у legacy-fallback'а.
 *
 * Планировщик (planAxSnapshot) чистый и юнит-тестируем на canned-дереве;
 * драйвер (buildAxSnapshot) — CDP-вызовы на инжектируемом send.
 */

/** Узел Accessibility.getFullAXTree; отсутствующие поля — не наша забота. */
export interface AxNode {
  backendDOMNodeId?: number
  childIds?: string[]
  ignored?: boolean
  name?: { value?: unknown }
  nodeId?: string
  parentId?: string
  properties?: Array<{ name: string; value?: { value?: unknown } }>
  role?: { value?: unknown }
  value?: { value?: unknown }
}

/** Реф, который надо запарковать: 0-based индекс в holder.nodes. */
export interface AxRefPlanEntry {
  backendDOMNodeId: number
  index: number
}

export interface AxSnapshotPlan {
  /** Строки инвентаря для модели (elements-массив совместимого формата). */
  elements: Array<{ label: string; ref: string; role: string; value?: string }>
  /** Узлы под реф — драйвер паркует их в holder. */
  refNodes: AxRefPlanEntry[]
  /** yaml-текст в формате headless browser_snapshot. */
  snapshot: string
  /** Сколько интересных узлов не влезло в cap. */
  truncated: number
}

export interface AxSnapshotResult extends AxSnapshotPlan {
  /** Сколько рефов реально запарковано (узел мог умер между снимком и парковкой). */
  parked: number
  /** Фаза 5.0: маркер челленджа человека, найденный в ИМЕНАХ узлов дерева
   *  (компактный yaml StaticText не печатает — искать по нему нельзя). */
  challenge?: string
}

export interface AxSnapshotDeps {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
}

export const AX_MAX_REFS = 120

/** CDP-роль → ARIA-имя строки снимка; ключи — роли, получающие реф.
 *
 * Первичные ключи — СТРОЧНЫЕ строки, как их реально даёт
 * Accessibility.getFullAXTree (живой зонд на Electron 40.10.2, 15.10:
 * textbox/searchbox/combobox/checkbox/radio/menuitem/spinbutton — все
 * строчными; «radio», не «radioButton»). camelCase-алиасы оставлены:
 * сериализация ролей — деталь Chromium, гейт input-фикстурами этот дрейф
 * не ловит (те печатают по селектору, не по рефу из снимка), а карта —
 * данные, дубль ничего не стоит. Блокер приёмки Локи фазы 3: карта была
 * только camelCase → ВСЕ поля ввода вырезались из снимка. */
const AX_ROLE_TO_ARIA: Record<string, string> = {
  button: 'button',
  checkbox: 'checkbox',
  combobox: 'combobox',
  comboBox: 'combobox',
  link: 'link',
  menuitem: 'menuitem',
  menuItem: 'menuitem',
  menuitemcheckbox: 'menuitemcheckbox',
  menuItemCheckBox: 'menuitemcheckbox',
  menuitemradio: 'menuitemradio',
  menuItemRadio: 'menuitemradio',
  option: 'option',
  radio: 'radio',
  radioButton: 'radio',
  searchbox: 'searchbox',
  searchBox: 'searchbox',
  slider: 'slider',
  spinbutton: 'spinbutton',
  spinButton: 'spinbutton',
  switch: 'switch',
  tab: 'tab',
  textbox: 'textbox',
  textField: 'textbox',
  treeitem: 'treeitem',
  treeItem: 'treeitem',
  heading: 'heading'
}

/** Роли, чьё значение показывается после двоеточия (как у headless).
 *  Ключи — оба написания (см. комментарий к AX_ROLE_TO_ARIA). */
const VALUE_ROLES = new Set([
  'textField',
  'searchBox',
  'comboBox',
  'spinButton',
  'slider',
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton'
])

/** Корни дерева — сам документ, строку для него headless не печатает.
 *  Реальная роль в Electron 40 — «RootWebArea» с заглавной (живой зонд);
 *  без неё корень печатался как обычный контейнер и терял отступ верхнего
 *  уровня (наблюдение Локи: «список плоский»). */
const ROOT_ROLES = new Set(['RootWebArea', 'rootWebArea', 'WebArea', 'document'])

/** Роли-текст (№3, коденрок-фидбек 20.10): контент страницы, а не контролы.
 *  Живой эталон agent-browser CLI 0.26.0: ПОЛНЫЙ snapshot печатает их
 *  (`- paragraph` → `- StaticText "…"`), компактный `-c` — нет. Оба
 *  написания — см. комментарий к AX_ROLE_TO_ARIA. */
const TEXT_ROLES = new Set(['StaticText', 'staticText'])

/** Структурные роли печатаются строчными, как их даёт headless (`generic`,
 *  `article`, `paragraph` — live-проба 20.10 на agent-browser 0.26.0;
 *  capitalize-эвристика превращала их в «Paragraph»). Ключи — оба написания:
 *  регистр ролей в сыром AX непоследователен (textbox строчными, но
 *  RootWebArea/Banner с заглавной — живой дамп Electron 40, 20.10). */
const STRUCTURAL_ROLE_DISPLAY: Record<string, string> = {
  StaticText: 'StaticText',
  staticText: 'StaticText',
  article: 'article',
  Article: 'article',
  banner: 'banner',
  Banner: 'banner',
  blockquote: 'blockquote',
  Blockquote: 'blockquote',
  complementary: 'complementary',
  Complementary: 'complementary',
  contentinfo: 'contentinfo',
  ContentInfo: 'contentinfo',
  caption: 'caption',
  Caption: 'caption',
  definition: 'definition',
  Definition: 'definition',
  figure: 'figure',
  Figure: 'figure',
  form: 'form',
  Form: 'form',
  generic: 'generic',
  GenericContainer: 'generic',
  group: 'group',
  Group: 'group',
  main: 'main',
  Main: 'main',
  navigation: 'navigation',
  Navigation: 'navigation',
  note: 'note',
  Note: 'note',
  paragraph: 'paragraph',
  Paragraph: 'paragraph',
  region: 'region',
  Region: 'region',
  section: 'section',
  Section: 'section',
  status: 'status',
  Status: 'status',
  table: 'table',
  Table: 'table',
  tabpanel: 'tabpanel',
  TabPanel: 'tabpanel',
  term: 'term',
  Term: 'term'
}

const isTextRole = (role: string | undefined): boolean => Boolean(role) && TEXT_ROLES.has(String(role))

/** Фаза 5.0 (инцидент Ozon 24.11): маркеры челленджа человека — антибот
 *  Ozon перерисовал страницу, рефы умерли, агент штурмовал eval-ом и ушёл в
 *  computer-use. Правильный флоу — handoff: «Дима, подтверди мышью». Список —
 *  фразы-подстроки (lowercase), чистая функция, расширяется без кода. */
const CHALLENGE_MARKERS = [
  'подтвердите, что вы не робот',
  'подтвердите, что вы человек',
  'вы не робот',
  'вы человек',
  'проверка безопасности',
  'проверить, что вы',
  'нажмите и удерживайте',
  'запросы отправляли вы',
  'доступ ограничен',
  'verify you are human',
  'are you human',
  'not a robot',
  'human verification',
  'press & hold',
  'press and hold to continue',
  'checking your browser',
  'just a moment'
]

/** Какой маркер челленджа виден в тексте снимка (или undefined). Чистая. */
export function detectChallenge(snapshotText: string): string | undefined {
  const flat = snapshotText.toLowerCase()

  return CHALLENGE_MARKERS.find(marker => flat.includes(marker))
}

const NAME_CAP = 200
const VALUE_CAP = 80

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

const oneLine = (text: string, cap: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()

  return flat.length > cap ? flat.slice(0, cap - 1) + '…' : flat
}

function propOf(node: AxNode, name: string): unknown {
  const found = node.properties?.find(item => item.name === name)

  return found?.value?.value
}

/** Кандидат на реф: не игнорирован, за реальным DOM-узлом, роль интересная. */
function refCandidate(node: AxNode): boolean {
  const role = asString(node.role?.value)

  return (
    !node.ignored &&
    typeof node.backendDOMNodeId === 'number' &&
    Boolean(role) &&
    Object.prototype.hasOwnProperty.call(AX_ROLE_TO_ARIA, String(role))
  )
}

interface Rendered {
  element?: AxSnapshotPlan['elements'][number]
  line?: string
  refNode?: AxRefPlanEntry
}

/** Одна строка снимка по правилам headless-формата. */
function renderNode(node: AxNode, ref: string | undefined): Rendered {
  const rawRole = String(asString(node.role?.value) ?? '')
  // Непросматриваемые роли печатаем с заглавной, как headless (MenuListPopup);
  // это косметика — адресация по рефам, не по структурным ролям.
  const unmapped = rawRole ? rawRole.charAt(0).toUpperCase() + rawRole.slice(1) : 'Generic'
  const displayRole = AX_ROLE_TO_ARIA[rawRole] ?? STRUCTURAL_ROLE_DISPLAY[rawRole] ?? unmapped
  const name = asString(node.name?.value) ? oneLine(String(node.name!.value), NAME_CAP) : undefined
  const attrs: string[] = []

  const level = propOf(node, 'level')

  if (typeof level === 'number') {
    attrs.push(`level=${level}`)
  }

  const expanded = propOf(node, 'expanded')

  if (typeof expanded === 'boolean') {
    attrs.push(`expanded=${expanded}`)
  }

  const checked = propOf(node, 'checked')

  if (checked === true || checked === false || checked === 'mixed') {
    attrs.push(`checked=${checked}`)
  }

  if (propOf(node, 'required') === true) {
    attrs.push('required')
  }

  if (propOf(node, 'selected') === true) {
    attrs.push('selected')
  }

  if (propOf(node, 'disabled') === true) {
    attrs.push('disabled')
  }

  if (ref) {
    attrs.push(`ref=${ref}`)
  }

  const valueText =
    VALUE_ROLES.has(rawRole) && asString(node.value?.value)
      ? oneLine(String(node.value!.value), VALUE_CAP)
      : undefined

  const line =
    `- ${displayRole}${name ? ` "${name}"` : ''}` +
    `${attrs.length ? ` [${attrs.join(', ')}]` : ''}` +
    `${valueText ? `: ${valueText}` : ''}`

  const rendered: Rendered = { line }

  if (ref) {
    rendered.element = {
      label: name ?? '',
      ref: `@${ref}`,
      role: displayRole,
      ...(valueText !== undefined ? { value: valueText } : {})
    }
    // holder.nodes[N-1] — 0-based индекс резолвера act-in-page (@eN → N-1).
    rendered.refNode = { backendDOMNodeId: node.backendDOMNodeId as number, index: Number(ref.slice(1)) - 1 }
  }

  return rendered
}

/**
 * AX-дерево → план снимка: yaml-текст (формат headless browser_snapshot),
 * elements-строки и узлы под реф. Поддерево без интересных узлов вырезается;
 * структурные контейнеры остаются как вложенность без рефа.
 *
 * Нумерация рефов — ПО УРОВНЯМ (BFS), а печать строк — DFS-вложенность:
 * так нумерует agent-browser (живой сэмпл: combobox e5 → checkbox e6 →
 * option e7, хотя option в дереве раньше чекбокса). Номера рефов
 * непрозрачны для модели — совпадение с headless снижает удивление при
 * сравнении бок-о-бок.
 *
 * full (№3): полный снимок держит и текстовые узлы (StaticText/paragraph) —
 * паритет с полным `snapshot` headless; компактный режим (-c) текст не
 * печатает ни headless, ни панель — это контракт, не потеря.
 */
export function planAxSnapshot(nodes: AxNode[], max = AX_MAX_REFS, opts: { full?: boolean } = {}): AxSnapshotPlan {
  const full = opts.full === true
  const byId = new Map<string, AxNode>()

  for (const node of nodes) {
    if (node.nodeId) {
      byId.set(node.nodeId, node)
    }
  }

  const childrenOf = (node: AxNode): AxNode[] =>
    (node.childIds ?? []).map(id => byId.get(id)).filter((child): child is AxNode => Boolean(child))

  // Оставлять ли поддерево: сам интересен (контрол — или, в full, текст) или
  // интересен потомок. Монотонно вверх: интересный потомок держит всех
  // предков, дети невырезанного поддерева вырезаны тоже.
  const keepCache = new Map<AxNode, boolean>()

  const keeps = (node: AxNode): boolean => {
    const cached = keepCache.get(node)

    if (cached !== undefined) {
      return cached
    }

    // Зацикливание childIds теоретически возможно — считаем «да» и не идём кругом.
    keepCache.set(node, true)

    const verdict =
      (!node.ignored && (refCandidate(node) || (full && isTextRole(asString(node.role?.value))))) ||
      childrenOf(node).some(child => keeps(child))

    keepCache.set(node, verdict)

    return verdict
  }

  const roots = nodes.filter(node => !node.parentId || !byId.has(node.parentId))

  // Поддерево несёт запечатлённый контент? В compact это реф (структурный
  // узел без таких потомков не печатается — за капом хвост combobox отваливается
  // целиком); в full контентом считается и текст узла.
  const liveCache = new Map<AxNode, boolean>()

  const subtreeHasContent = (node: AxNode): boolean => {
    const cached = liveCache.get(node)

    if (cached !== undefined) {
      return cached
    }

    liveCache.set(node, true)

    const verdict =
      refOf.has(node) ||
      (full && isTextRole(asString(node.role?.value))) ||
      childrenOf(node).some(child => keeps(child) && subtreeHasContent(child))

    liveCache.set(node, verdict)

    return verdict
  }

  // Проход 1 (BFS): раздать рефы интересным узлам по уровням.
  const refOf = new Map<AxNode, string>()
  let truncated = 0
  let nextRef = 0
  const queue: AxNode[] = roots.filter(keeps)

  for (let cursor = 0; cursor < queue.length; cursor++) {
    const node = queue[cursor]

    if (!node.ignored && refCandidate(node)) {
      if (nextRef < max) {
        nextRef += 1
        refOf.set(node, `e${nextRef}`)
      } else {
        truncated += 1
      }
    }

    for (const child of childrenOf(node)) {
      if (keeps(child)) {
        queue.push(child)
      }
    }
  }

  // Проход 2 (DFS): напечатать строки вложенно.
  const lines: string[] = []
  const elements: AxSnapshotPlan['elements'] = []
  const refNodes: AxRefPlanEntry[] = []

  /** Имя узла одной строкой (для дедупа текста-в-имя на кнопках). */
  const nameOf = (node: AxNode): string =>
    asString(node.name?.value) ? oneLine(String(node.name!.value), NAME_CAP) : ''

  const walk = (node: AxNode, depth: number, parentPrinted: boolean, parentName = ''): void => {
    const role = String(asString(node.role?.value) ?? '')
    const isRoot = ROOT_ROLES.has(role)
    const ref = refOf.get(node)

    // Сырое AX-дерево дублирует доступное имя элемента его StaticText-детьми
    // (button "Далее" → StaticText "Далее"). Headless (Playwright ariaSnapshot)
    // этот текст НЕ печатает — имя уже съедено элементом. Ровно тот же текст
    // ребёнка глотаем; отличный (aria-label ≠ контент) — честно печатаем.
    const duplicatesParentName = isTextRole(role) && parentName !== '' && nameOf(node) === parentName

    // Интересный узел за капом (без рефа) не печатается вовсе — он в «+N
    // more»; структурная строка — только под напечатанным родителем и с
    // живым контентом в поддереве (реф; в full — и текст), иначе вложенность
    // осиротеет.
    const printed =
      !duplicatesParentName &&
      (isRoot
        ? false
        : Boolean(ref) || (!node.ignored && parentPrinted && subtreeHasContent(node)))

    if (printed) {
      const rendered = renderNode(node, ref)

      lines.push(`${'  '.repeat(depth)}${rendered.line}`)

      if (ref && rendered.element && rendered.refNode) {
        elements.push(rendered.element)
        refNodes.push(rendered.refNode)
      }
    }

    for (const child of childrenOf(node)) {
      if (keeps(child)) {
        // Отступ растёт только через НАПЕЧАТАННЫХ предков: непечатанный
        // контейнер вложенности не добавляет. НО живой дамп 20.10 показал:
        // html/body в сыром дереве — «none [ignored]»-обёртки, и цепочка
        // parentPrinted рвалась на них — banner/main/article/paragraph не
        // печатались ВООБЩЕ (только рефы верхнего уровня, «список плоский»).
        // Игнорированная обёртка ПРОЗРАЧНА для цепочки: контент под ней —
        // контент её напечатанного предка.
        const childParentPrinted = printed || isRoot || (node.ignored && parentPrinted)

        walk(child, isRoot ? depth : printed ? depth + 1 : depth, childParentPrinted, printed ? nameOf(node) : parentName)
      }
    }
  }

  for (const root of roots) {
    if (keeps(root)) {
      walk(root, 0, false)
    }
  }

  if (truncated > 0) {
    lines.push(`- … (+${truncated} more; pass max to raise the cap)`)
  }

  return { elements, refNodes, snapshot: lines.join('\n'), truncated }
}

/** Сброс держателя под НОВЫЙ refspace (AX) до парковки. */
const RESET_HOLDER = `(function () {
  var h = window.__hermesActHolder || (window.__hermesActHolder = {});
  h.nodes = [];
  h.field = [];
  h.url = location.href;
  return true;
})()`

/** Парковка одного узла: nodes[index] = this; on-screen — в field (оверлей). */
const PARK_REF = `function (index) {
  var w = window;
  var h = w.__hermesActHolder || (w.__hermesActHolder = {});
  var nodes = h.nodes || (h.nodes = []);
  nodes[index] = this;
  var box = null;
  try { box = this.getBoundingClientRect() } catch (err) {}
  if (box && box.width >= 3 && box.height >= 3 && box.right > 0 && box.bottom > 0 &&
      box.left < (w.innerWidth || 0) && box.top < (w.innerHeight || 0)) {
    var field = h.field || (h.field = []);
    if (field.indexOf(this) === -1) { field.push(this) }
  }
  h.url = location.href;
  return true;
}`

/** Сколько живых узлов реально стоит в держателе ОСНОВНОГО мира. */
const COUNT_PARKED = `(function () {
  var n = (window.__hermesActHolder || {}).nodes;
  var c = 0;
  for (var i = 0; n && i < n.length; i++) { if (n[i]) { c += 1 } }
  return c;
})()`

/**
 * Снять AX-дерево, отформатировать и запарковать рефы в держатель страницы.
 * undefined — дерево не пришло (страница молчит): вызывающий честно падает
 * к DOM-обходу движка.
 *
 * Живой баг гейта фазы 3: у Runtime.callFunctionOn обязательный параметр
 * называется functionDeclaration — с «function» CDP отвечает Invalid
 * parameters, парковка молча падала в catch каждого рефа, а клик по @eN
 * умирал на «Unknown element». Зонд на живом Electron 40 подтвердил и
 * обратное: DOM.resolveNode без явного контекста биндит хэндл в основной
 * мир (Runtime.evaluate читает его же) — трекинг executionContextId не
 * нужен.
 *
 * Сеть безопасности под конец: считаем держатель тем же каналом, что и
 * locate (Runtime.evaluate основного мира). callFunctionOn может «удачно»
 * положить узлы не туда — расхождение честно понижает parked, и ответ
 * получает note о непаркованных рефах вместо молча мёртвых ссылок.
 */
export async function buildAxSnapshot(
  deps: AxSnapshotDeps,
  opts: { full?: boolean; max?: number } = {}
): Promise<AxSnapshotResult | undefined> {
  const tree = (await deps.send('Accessibility.getFullAXTree')) as { nodes?: AxNode[] } | undefined
  const nodes = Array.isArray(tree?.nodes) ? (tree as { nodes: AxNode[] }).nodes : []

  if (nodes.length === 0) {
    return undefined
  }

  const plan = planAxSnapshot(nodes, opts.max ?? AX_MAX_REFS, opts.full ? { full: true } : {})
  // Фаза 5.0 (инцидент Ozon 24.11): антибот-челлендж живёт в StaticText-именах
  // — компактный yaml их не печатает, сканируем само дерево (+ yaml full).
  const challengeMarker =
    detectChallenge(nodes.map(node => String(node.name?.value ?? '')).join('\n')) ??
    detectChallenge(plan.snapshot)

  await deps.send('Runtime.evaluate', { expression: RESET_HOLDER, returnByValue: true })

  let parked = 0

  for (const entry of plan.refNodes) {
    try {
      const resolved = (await deps.send('DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId })) as
        | { object?: { objectId?: string } }
        | undefined

      const objectId = resolved?.object?.objectId

      if (!objectId) {
        continue
      }

      await deps.send('Runtime.callFunctionOn', {
        arguments: [{ value: entry.index }],
        functionDeclaration: PARK_REF,
        objectId,
        returnByValue: true
      })
      parked += 1
    } catch {
      // Узел умер между снимком и парковкой — его реф честно не резолвится
      // («Unknown element»), соседние паркуются.
    }
  }

  const counted = (await deps.send('Runtime.evaluate', { expression: COUNT_PARKED, returnByValue: true })) as
    | { result?: { value?: unknown } }
    | undefined

  if (typeof counted?.result?.value === 'number' && counted.result.value < parked) {
    parked = counted.result.value
  }

  return challengeMarker ? { ...plan, challenge: challengeMarker, parked } : { ...plan, parked }
}
