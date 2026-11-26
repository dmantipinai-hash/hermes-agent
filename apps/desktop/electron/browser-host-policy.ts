/**
 * BrowserHost policy (план «BrowserHost на CDP», §2.1/§5): the one place that
 * decides which guests the host may register and which CDP methods raw passes
 * may use. Transport-free on purpose — browser-host.ts imports the checks,
 * unit tests fake the inputs.
 */

/** Only guests on the app's preview partition may register (§5.2). */
export const BROWSER_GUEST_PARTITION = 'persist:hermes-preview'

/** What a registration is checked against — injectable for tests. */
export interface GuestShape {
  type: string
  destroyed: boolean
  /** Same-object comparison against session.fromPartition(BROWSER_GUEST_PARTITION). */
  session: unknown
  /** The window whose document hosts the <webview> element. */
  hostWebContentsId: number | undefined
}

/**
 * Why this guest may NOT register, or null when it may. Registered guests get
 * main-driven input and CDP attach — the checks keep a stray webContents (or
 * a compromised renderer trying to register the app window itself) out of the
 * host by code, not by convention.
 */
export function guestRegistrationError(guest: GuestShape, senderWebContentsId: number): null | string {
  if (guest.destroyed) {
    return 'webContents is destroyed'
  }

  if (guest.type !== 'webview') {
    return 'not a webview guest'
  }

  if (guest.hostWebContentsId !== senderWebContentsId) {
    return 'guest is embedded in another window'
  }

  return null
}

/** Session identity against the fixed preview partition (injectable). */
export function isPreviewPartitionSession(candidate: unknown, referencePartitionSession: unknown): boolean {
  return candidate === referencePartitionSession
}

/**
 * CDP methods the host itself sends while attaching (§2.3). The raw
 * `browser.cdp` pass-through arrives with phase 2 and gets its own whitelist
 * here — shared with tools/browser_cdp_tool.py via a single source (§5.3).
 *
 * Фаза 3: `Accessibility.enable` предписан планом §2.3 («включаем сразу —
 * дёшево», в 1b не долетел) — AX-дерево для снимка; `DOM.enable` нужен
 * `DOM.resolveNode` при парковке рефов снимка в держатель страницы.
 */
export const BROWSER_HOST_CDP_ATTACH = [
  'Runtime.enable',
  'Page.enable',
  'Page.setLifecycleEventsEnabled',
  'DOM.enable',
  'Accessibility.enable',
  // Рывок 5.2, часть 2 (Б): события старта/завершения запросов — база
  // тишины после действия (модалка Ozon приходит после API, не мгновенно).
  'Network.enable'
] as const

/** Фаза 4.0 (G2', ТЗ Астерикса): reason необратимого действия для verdict
 *  handoff. Список доменов сознательно не ведём — критичность видна по
 *  самой кнопке/полю на любом сайте и языке. */
export type BrowserRiskReason = 'credentials' | 'irreversible' | 'official submission' | 'payment'

/** Словарь намерений уровня 2 (пол): фразы в label кнопки/формы. Расширяется
 *  без кода — добавить фразу в список. */
const INTENT_PHRASES: Array<{ phrases: string[]; reason: BrowserRiskReason }> = [
  {
    reason: 'payment',
    phrases: [
      'оплатить',
      'оплата',
      'pay now',
      'pay ',
      'payment',
      '支付',
      'төлеу',
      'төлем',
      'place order',
      'checkout',
      'оформить заказ',
      'перевести',
      'transfer',
      'send money'
    ]
  },
  {
    reason: 'official submission',
    phrases: ['подать заявление', 'отправить заявление', 'подача заявления', 'submit application', 'подать в']
  },
  {
    reason: 'irreversible',
    phrases: ['удалить аккаунт', 'delete account', 'подписать', 'sign now', 'sign the document']
  }
]

/** Вход/регистрация — не намерение уровня 2 (вход закрывает G1 по полям):
 *  «sign in» не должен матчиться как «подписать». */
const NOT_INTENT = [/sign[- ]?in/i, /log[- ]?in/i, /login/i, /sign[- ]?up/i, /войти/i, /вход\b/i, /зарегистр/i]

/** Уровень 2 по label кнопки/формы (мультиязычно), или undefined. Чистая —
 *  юнит-тестируется; сомнение в сторону уровня 2 остаётся за вызывающим. */
export function matchIntent(label: string): BrowserRiskReason | undefined {
  const text = label.trim()

  if (!text || NOT_INTENT.some(rx => rx.test(text))) {
    return undefined
  }

  const flat = ' ' + text.toLowerCase().replace(/\s+/g, ' ') + ' '

  for (const rule of INTENT_PHRASES) {
    if (rule.phrases.some(phrase => flat.includes(phrase))) {
      return rule.reason
    }
  }

  return undefined
}
