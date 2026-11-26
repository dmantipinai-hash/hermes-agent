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
 * Рывок 5.2, часть 2 (А): кликабельные узлы БЕЗ роли (строка адреса Ozon,
 * ячейки календаря Ozon Travel) получают реф тоже. Хром не помечает такие
 * узлы как интерактивные — в AX у них нет ни имени, ни свойств (живой зонд
 * 26.11: generic с курсом-рукой и собственным click-слушателем), поэтому
 * кандидатов находит ценз DOM (clickableCensus), а водитель сверяет их с
 * узлами AX по позиции в документе. Печать: `- generic "Москва…" [ref=e17]`.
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

/** Рывок 5.1.1 (приёмка Локи, прогон 2): рефы документа. Ключ узла —
 *  backendDOMNodeId (стабилен, пока узел жив в документе). Номер, выданный
 *  узлу, не достаётся другому: `next` только растёт, а узел, вытесненный за
 *  лимит, теряет реф навсегда — по нему резолвер отвечает честным «Unknown
 *  element», а не кликает соседа. Сбрасывается при смене документа. */
export interface AxRefLedger {
  byDomId: Map<number, number>
  next: number
}

/** Рывок 5.2, часть 2 (А): кандидат ценза DOM — кликабельный узел без роли. */
export interface ClickableCandidate {
  /** 0-based позиция элемента в document.querySelectorAll('*') — ею
   *  водитель находит тот же элемент в DOM.querySelectorAll. */
  d: number
  /** Тег в верхнем регистре — сверка с nodeName в DOM.describeNode. */
  tag: string
  label: string
}

/** Рывок 5.2, часть 2 (А): сколько НЕ изменившихся промо-рефов выдаётся за
 *  снимок. Первый снимок документа идёт в порядке обхода — без бюджета
 *  шапочные `generic` вытеснили бы кнопки контента из лимита 120. Изменившиеся
 *  (модалка, календарь) — что и показывает дельта — адресуются всегда. */
export const AX_PROMOTED_MAX = 24

export interface AxSnapshotPlan {
  /** Строки инвентаря для модели (elements-массив совместимого формата). */
  elements: Array<{ label: string; ref: string; role: string; value?: string }>
  /** Узлы под реф — драйвер паркует их в holder. ВСЕ кандидаты: парковка
   *  полная даже в дельта-режиме — старые рефы живут, пока живы узлы. */
  refNodes: AxRefPlanEntry[]
  /** Рывок 5.1.1: рефы этого снимка — ledger для следующего. */
  refLedger: AxRefLedger
  /** yaml-текст в формате headless browser_snapshot. */
  snapshot: string
  /** Сколько интересных узлов не влезло в cap. */
  truncated: number
  /** Фаза 5.1 (§2.5): дельта — сколько узлов не изменилось с прошлого
   *  снимка (скрыты из yaml) и что исчезло. Отсутствует → снимок полный.
   *  Рывок 5.1.1: textChanged — изменившиеся текстовые узлы, скрытые в
   *  compact (текст печатает только full). */
  delta?: { unchanged: number; gone: Array<{ name?: string; role?: string }>; textChanged: number }
}

export interface AxSnapshotResult extends AxSnapshotPlan {
  /** Сколько рефов реально запарковано (узел мог умер между снимком и парковкой). */
  parked: number
  /** Фаза 5.0: маркер челленджа человека, найденный в ИМЕНАХ узлов дерева
   *  (компактный yaml StaticText не печатает — искать по нему нельзя). */
  challenge?: string
  /** Фаза 5.1: fingerprint'ы этого снимка — baseline для следующей дельты. */
  baseline: AxDeltaBaseline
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

/** Фаза 5.1 (§2.5): отпечаток узла для дельты — роль/имя/значение/атрибуты.
 *  Ключ узла — backendDOMNodeId (стабилен, пока узел жив в документе). */
function nodeFingerprint(node: AxNode): string {
  const props = (node.properties ?? [])
    .filter(item => item.name !== 'level' || item.name === 'level')
    .map(item => `${item.name}=${String(item.value?.value ?? '')}`)
    .sort()
    .join(',')

  return [
    String(node.role?.value ?? ''),
    String(node.name?.value ?? ''),
    String(node.value?.value ?? ''),
    props
  ].join('|')
}

/** Baseline дельты: backendDOMNodeId → fingerprint прошлого снимка. */
export type AxDeltaBaseline = Map<number, string>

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

/**
 * Рывок 5.2, часть 2 (А): ценз кликабельных узлов без роли. Исполняется в
 * ОСНОВНОМ мире страницы через .toString() — как actInPage: тело обязано
 * быть самодостаточным, без ссылок на модуль.
 *
 * Правило (сверено живьём на Ozon 26.11, главная / выдача / Travel):
 *  - computed cursor — «рука»;
 *  - родитель без «руки»: унаследованный курсор декора под ссылкой не считается;
 *  - сам элемент не интерактивен и не содержит интерактивных потомков — у тех
 *    реф и так есть;
 *  - есть имя (aria-label / title / текст / alt): безымянный `generic` — это
 *    кнопка, в которую модели кликать вслепую.
 * Черновик «не-верхние контейнеры тоже» дал 150–490 кандидатов на страницу
 * (div и svg под рукой родителя) — шум под лимитом рефов.
 *
 * `cursorOf` — только для юнитов (jsdom не считает стили): прод оставляет
 * вычисленный стиль страницы.
 */
export function clickableCensus(
  root: Document | Element,
  cursorOf?: (element: Element) => string
): { total: number; cands: ClickableCandidate[] } {
  const interactive =
    'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="option"],[role="menuitem"],' +
    '[role="menuitemcheckbox"],[role="menuitemradio"],[role="tab"],[role="checkbox"],[role="radio"],' +
    '[role="switch"],[role="textbox"],[role="searchbox"],[role="combobox"],[role="slider"],' +
    '[role="spinbutton"],[role="treeitem"]'
  const readCursor =
    cursorOf ??
    function (element: Element): string {
      const view = element.ownerDocument.defaultView

      return view ? String(view.getComputedStyle(element).cursor ?? '') : ''
    }
  const labelOf = (element: Element): string => {
    const named = String(element.getAttribute('aria-label') || element.getAttribute('title') || '')
    const text = String(named || (element as HTMLElement).innerText || element.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()

    if (text) {
      return text.length > 60 ? text.slice(0, 59) + '…' : text
    }

    const image = element.querySelector('img[alt]')

    return image ? String(image.getAttribute('alt') || '').slice(0, 60) : ''
  }

  const all = root.querySelectorAll('*')
  const cursorOfElement = new Map<Element, string>()
  const cands: ClickableCandidate[] = []

  for (let i = 0; i < all.length; i += 1) {
    const element = all[i]
    const cursor = readCursor(element)

    cursorOfElement.set(element, cursor)

    if (cursor !== 'pointer') {
      continue
    }

    if (element.parentElement && cursorOfElement.get(element.parentElement) === 'pointer') {
      continue
    }

    if (element.matches(interactive) || element.querySelector(interactive)) {
      continue
    }

    const label = labelOf(element)

    if (label) {
      cands.push({ d: i, tag: element.tagName, label })
    }
  }

  return { total: all.length, cands }
}

interface Rendered {
  element?: AxSnapshotPlan['elements'][number]
  line?: string
  refNode?: AxRefPlanEntry
}

/** Одна строка снимка по правилам headless-формата. `name` — уже одной
 *  строкой (имя AX; у промо-узла без имени — подпись ценза). */
function renderNode(node: AxNode, ref: string | undefined, name: string | undefined): Rendered {
  const rawRole = String(asString(node.role?.value) ?? '')
  // Непросматриваемые роли печатаем с заглавной, как headless (MenuListPopup);
  // это косметика — адресация по рефам, не по структурным ролям.
  const unmapped = rawRole ? rawRole.charAt(0).toUpperCase() + rawRole.slice(1) : 'Generic'
  const displayRole = AX_ROLE_TO_ARIA[rawRole] ?? STRUCTURAL_ROLE_DISPLAY[rawRole] ?? unmapped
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
 * Нумерация первого снимка документа — ПО УРОВНЯМ (BFS), а печать строк —
 * DFS-вложенность: так нумерует agent-browser (живой сэмпл: combobox e5 →
 * checkbox e6 → option e7, хотя option в дереве раньше чекбокса). Дальше
 * номер принадлежит узлу и не меняется (см. AxRefLedger). Номера непрозрачны
 * для модели — совпадение с headless снижает удивление при сравнении
 * бок-о-бок.
 *
 * full (№3): полный снимок держит и текстовые узлы (StaticText/paragraph) —
 * паритет с полным `snapshot` headless; компактный режим (-c) текст не
 * печатает ни headless, ни панель — это контракт, не потеря.
 */
export function planAxSnapshot(
  nodes: AxNode[],
  max = AX_MAX_REFS,
  opts: {
    full?: boolean
    prev?: AxDeltaBaseline | null
    refs?: AxRefLedger | null
    /** Рывок 5.2, часть 2 (А): кликабельные узлы без роли — backendDOMNodeId →
     *  подпись (карта водителя после сверки ценза DOM с деревом). */
    clickable?: Map<number, string> | null
  } = {}
): AxSnapshotPlan {
  const full = opts.full === true
  const byId = new Map<string, AxNode>()

  for (const node of nodes) {
    if (node.nodeId) {
      byId.set(node.nodeId, node)
    }
  }

  const childrenOf = (node: AxNode): AxNode[] =>
    (node.childIds ?? []).map(id => byId.get(id)).filter((child): child is AxNode => Boolean(child))

  // Рывок 5.2, часть 2 (А): промо-узел — кликабельный без роли. Настоящая
  // роль, текст и корни в промоушене не нуждаются; ignored-узел снимок не
  // печатает — его реф был бы без строки.
  const clickable = opts.clickable ?? null

  const promoted = (node: AxNode): boolean => {
    const role = asString(node.role?.value)

    return (
      clickable !== null &&
      !node.ignored &&
      typeof node.backendDOMNodeId === 'number' &&
      Boolean(role) &&
      !isTextRole(role) &&
      !ROOT_ROLES.has(role as string) &&
      !refCandidate(node) &&
      clickable.has(node.backendDOMNodeId)
    )
  }

  const takesRef = (node: AxNode): boolean => refCandidate(node) || promoted(node)

  // ── Фаза 5.1 (§2.5): дельта против baseline прошлого снимка. ──────────
  // changedOrNew — узлы с новым/иным fingerprint; gone — ключи, которых
  // дерево больше не содержит. Печать — только поддеревья с изменениями
  // (+ структурные предки); счётчик unchanged — совпавшие узлы с ключом.
  // full-снимок дельтой не режется: полный — значит полный.
  const prev = opts.full ? null : (opts.prev ?? null)
  const currentFingerprints = new Map<number, string>()
  const changedOrNew = new Set<AxNode>()
  let unchangedCount = 0

  for (const node of nodes) {
    const domId = node.backendDOMNodeId

    if (typeof domId !== 'number') {
      continue
    }

    const fingerprint = nodeFingerprint(node)

    currentFingerprints.set(domId, fingerprint)

    if (prev) {
      if (prev.get(domId) === fingerprint) {
        unchangedCount += 1
      } else {
        changedOrNew.add(node)
      }
    }
  }

  let textChanged = 0

  if (prev) {
    textChanged = [...changedOrNew].filter(node => isTextRole(asString(node.role?.value))).length
  }

  const gone: Array<{ name?: string; role?: string }> = []

  if (prev) {
    const seen = new Set(nodes.map(node => node.backendDOMNodeId).filter((id): id is number => typeof id === 'number'))

    for (const [domId, fingerprint] of prev) {
      if (!seen.has(domId)) {
        gone.push({ role: fingerprint.split('|')[0] || undefined, name: fingerprint.split('|')[1] || undefined })
      }
    }
  }

  /** Дельта-контент поддерева: узел изменился ИЛИ потомок изменился. */
  const deltaCache = new Map<AxNode, boolean>()

  const subtreeChanged = (node: AxNode): boolean => {
    const cached = deltaCache.get(node)

    if (cached !== undefined) {
      return cached
    }

    deltaCache.set(node, true)

    const verdict = changedOrNew.has(node) || childrenOf(node).some(child => keeps(child) && subtreeChanged(child))

    deltaCache.set(node, verdict)

    return verdict
  }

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
      (!node.ignored && (takesRef(node) || (full && isTextRole(asString(node.role?.value))))) ||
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

    const isText = full && isTextRole(asString(node.role?.value))

    const verdict =
      // Фаза 5.1: в дельта-режиме реф — контент только когда он изменился
      // (неизменный скрыт в счётчике unchanged, но жив в holder и работает).
      (refOf.has(node) && (!prev || subtreeChanged(node))) ||
      // Рывок 5.1.1 (приёмка Локи, прогон 2): узел без рефа — контент, лишь
      // когда под ним есть печатаемый реф (или, в full, изменившийся текст).
      // Прежде в дельте контентом считалось ЛЮБОЕ изменение поддерева: после
      // перехода вся страница «new» — компакт отвозил все ссылки за лимитом
      // без рефов и пустые структурные строки (331 ссылка на 120 рефов).
      (isText && (!prev || subtreeChanged(node))) ||
      childrenOf(node).some(child => keeps(child) && subtreeHasContent(child))

    liveCache.set(node, verdict)

    return verdict
  }

  // Проход 1 (BFS): очередь узлов с живым поддеревом — порядок обхода.
  const queue: AxNode[] = roots.filter(keeps)

  for (let cursor = 0; cursor < queue.length; cursor++) {
    for (const child of childrenOf(queue[cursor])) {
      if (keeps(child)) {
        queue.push(child)
      }
    }
  }

  // Рывок 5.1.1 (приёмка Локи, прогон 2): стабильные рефы. Прежде номер был
  // ПОЗИЦИЕЙ в обходе — любой вставленный до цели узел (подсказки поиска,
  // модалка) сдвигал номера: @e111 без всякой навигации превращался из поля
  // поиска в соседнюю ссылку, и клик уходил в чужой узел с честным «done».
  // Теперь узел держит номер, пока жив (ключ — backendDOMNodeId), а новые
  // получают свежие сверху счётчика. При лимите место в первую очередь
  // изменившимся — то, что показывает дельта, обязано быть адресуемым.
  const saved = opts.refs ?? null
  const ledger: AxRefLedger = { byDomId: new Map(), next: saved?.next ?? 0 }
  const refOf = new Map<AxNode, string>()
  let truncated = 0
  const lanes: AxNode[][] = [[], [], [], []]

  for (const node of queue) {
    if (node.ignored || !takesRef(node)) {
      continue
    }

    const keptBefore = saved !== null && saved.byDomId.has(node.backendDOMNodeId as number)
    const changed = prev !== null && changedOrNew.has(node)

    lanes[keptBefore ? (changed ? 0 : 2) : changed ? 1 : 3].push(node)
  }

  // Рывок 5.2, часть 2 (А): бюджет промо-рефов. Новый НЕ изменившийся
  // промо-узел (первый снимок документа) идёт, пока выдано меньше
  // AX_PROMOTED_MAX; изменившийся — всегда (его показывает дельта); выданный
  // реф узел не теряет, пока жив узел — как у настоящих ролей. Полный снимок
  // (лимит 1000, «дай всё») бюджета не знает.
  let promotedHeld = 0

  for (const node of lanes.flat()) {
    if (ledger.byDomId.size >= max) {
      truncated += 1

      continue
    }

    const domId = node.backendDOMNodeId as number
    const keptBefore = saved !== null && saved.byDomId.has(domId)
    const isPromoted = promoted(node)
    const budgetBound = isPromoted && !full && !keptBefore && !(prev !== null && changedOrNew.has(node))

    if (budgetBound && promotedHeld >= AX_PROMOTED_MAX) {
      truncated += 1

      continue
    }

    const number = saved?.byDomId.get(domId) ?? ++ledger.next

    if (isPromoted) {
      promotedHeld += 1
    }

    refOf.set(node, `e${number}`)
    ledger.byDomId.set(domId, number)
  }

  // Проход 2 (DFS): напечатать строки вложенно.
  const lines: string[] = []
  const elements: AxSnapshotPlan['elements'] = []
  // Парковка полная: ВСЕ ref-кандидаты дерева, не только напечатанные —
  // в дельта-режиме скрытые неизменные рефы продолжают резолвиться, пока
  // живы их узлы (снимок-дельта не убивает адресацию).
  const refNodes: AxRefPlanEntry[] = [...refOf.entries()]
    .filter(([node]) => typeof node.backendDOMNodeId === 'number')
    .map(([node, ref]) => ({ backendDOMNodeId: node.backendDOMNodeId as number, index: Number(ref.slice(1)) - 1 }))
    .sort((a, b) => a.index - b.index)

  /** Подпись узла одной строкой: имя AX; у промо-узла без имени — подпись
   *  ценза (его текст: в compact StaticText-потомок не печатается, строка
   *  была бы безымянной). Та же подпись глотает текст-дубль в full. */
  const nameOf = (node: AxNode): string => {
    const own = asString(node.name?.value) ? oneLine(String(node.name!.value), NAME_CAP) : ''

    if (own) {
      return own
    }

    return promoted(node) ? oneLine(String(clickable?.get(node.backendDOMNodeId as number) ?? ''), NAME_CAP) : ''
  }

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
    // Фаза 5.1: в дельта-режиме ref-узел печатается только при изменении
    // (неизменный — в unchanged-счётчике, но его реф жив в holder).
    const refVisible = !prev || subtreeChanged(node)
    const printed =
      !duplicatesParentName &&
      (isRoot
        ? false
        : (Boolean(ref) && refVisible) || (!node.ignored && parentPrinted && subtreeHasContent(node)))

    if (printed) {
      const rendered = renderNode(node, ref, nameOf(node) || undefined)

      lines.push(`${'  '.repeat(depth)}${rendered.line}`)

      if (ref && rendered.element && rendered.refNode) {
        elements.push(rendered.element)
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
    // Рывок 5.1.1: параметра max в схеме browser_snapshot нет — прежний
    // хинт «pass max» советовал модели несуществующий вызов. Лимит (120
    // против 1000) и текст страницы поднимает full=true.
    lines.push(`- … (+${truncated} more; full=true raises the ref limit and adds page text)`)
  }

  if (prev) {
    const goneLabels = gone.slice(0, 10).map(item => `${item.role ?? '?'}${item.name ? ` "${oneLine(item.name, 60)}"` : ''}`)
    const textNote = textChanged > 0 ? `; ${textChanged} text node${textChanged === 1 ? '' : 's'} changed` : ''

    lines.push(
      `- … (delta: ${unchangedCount} unchanged hidden; ${gone.length} gone${goneLabels.length ? `: ${goneLabels.join(', ')}` : ''}${textNote}; full=true for the complete snapshot)`
    )
  }

  return {
    elements,
    refNodes,
    refLedger: ledger,
    snapshot: lines.join('\n'),
    truncated,
    ...(prev ? { delta: { gone, unchanged: unchangedCount, textChanged } } : {})
  }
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

/** Ценз кликабельных узлов в основном мире страницы (один evaluate). */
const CLICKABLE_CENSUS = `(function () { return JSON.stringify((${clickableCensus.toString()})(document)) })()`

/**
 * Рывок 5.2, часть 2 (А): ценз DOM и сверка кандидатов с узлами AX. Карта
 * «backendDOMNodeId → подпись». Ценз идёт по document.querySelectorAll('*'),
 * элемент с тем же индексом — в DOM.querySelectorAll('*', root): его водитель
 * и описывает. Любой сбой (навигация, чужой мир, расхождение счётчиков или
 * тега) — честный пропуск: промоушен — надстройка, снимок обязан состояться.
 */
async function readClickable(send: AxSnapshotDeps['send']): Promise<Map<number, string>> {
  const clickable = new Map<number, string>()

  try {
    const answer = (await send('Runtime.evaluate', { expression: CLICKABLE_CENSUS, returnByValue: true })) as
      | { result?: { value?: unknown } }
      | undefined
    const census = JSON.parse(String(answer?.result?.value ?? '')) as { total?: unknown; cands?: unknown }
    const cands = Array.isArray(census?.cands) ? (census.cands as ClickableCandidate[]) : []

    if (typeof census?.total !== 'number' || cands.length === 0) {
      return clickable
    }

    const doc = (await send('DOM.getDocument', { depth: 0 })) as { root?: { nodeId?: number } } | undefined
    const all = (await send('DOM.querySelectorAll', { nodeId: doc?.root?.nodeId, selector: '*' })) as
      | { nodeIds?: number[] }
      | undefined

    // Живая страница меняется между двумя вызовами: другое число элементов —
    // индексам ценза верить нельзя.
    if (!Array.isArray(all?.nodeIds) || all.nodeIds.length !== census.total) {
      return clickable
    }

    for (const cand of cands) {
      if (typeof cand?.d !== 'number') {
        continue
      }

      const described = (await send('DOM.describeNode', { nodeId: all.nodeIds[cand.d] })) as
        | { node?: { backendNodeId?: number; nodeName?: string } }
        | undefined

      // Тег на индексе — тот же, что видел ценз; иначе на месте уже другой узел.
      if (described?.node?.backendNodeId !== undefined && described.node.nodeName === cand.tag) {
        clickable.set(described.node.backendNodeId, String(cand.label ?? ''))
      }
    }
  } catch {
    // Контекст уничтожен / страница молчит — снимок без промоушена.
  }

  return clickable
}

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
  opts: { full?: boolean; max?: number; prev?: AxDeltaBaseline | null; refs?: AxRefLedger | null } = {}
): Promise<AxSnapshotResult | undefined> {
  const tree = (await deps.send('Accessibility.getFullAXTree')) as { nodes?: AxNode[] } | undefined
  const nodes = Array.isArray(tree?.nodes) ? (tree as { nodes: AxNode[] }).nodes : []

  if (nodes.length === 0) {
    return undefined
  }

  await deps.send('Runtime.evaluate', { expression: RESET_HOLDER, returnByValue: true })

  // Рывок 5.2, часть 2 (А): кликабельные узлы без роли — ценз DOM и сверка.
  const clickable = await readClickable(deps.send)
  const plan = planAxSnapshot(
    nodes,
    opts.max ?? AX_MAX_REFS,
    opts.full
      ? { full: true, refs: opts.refs ?? null, clickable }
      : { prev: opts.prev ?? null, refs: opts.refs ?? null, clickable }
  )
  // Фаза 5.0 (инцидент Ozon 24.11): антибот-челлендж живёт в StaticText-именах
  // — компактный yaml их не печатает, сканируем само дерево (+ yaml full).
  const challengeMarker =
    detectChallenge(nodes.map(node => String(node.name?.value ?? '')).join('\n')) ??
    detectChallenge(plan.snapshot)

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

  const baseline: AxDeltaBaseline = new Map(
    nodes
      .filter(node => typeof node.backendDOMNodeId === 'number')
      .map(node => [node.backendDOMNodeId as number, nodeFingerprint(node)])
  )

  return challengeMarker
    ? { ...plan, challenge: challengeMarker, baseline, parked }
    : { ...plan, baseline, parked }
}
