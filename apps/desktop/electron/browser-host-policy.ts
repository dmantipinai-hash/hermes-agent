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
  'Accessibility.enable'
] as const
