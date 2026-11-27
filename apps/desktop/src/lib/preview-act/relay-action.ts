/**
 * Маппинг gateway-payload → действие BrowserHost для preview.act.request
 * (renderer-реле, use-message-stream/gateway-event.ts). Выделен в чистую
 * функцию: белый список полей — контракт моста, и его надо тестировать как
 * поведение, а не regex'ом по исходнику хука.
 *
 * Коденрок-фидбек 20.10 добавил в контракт `full` (elements/screenshot —
 * полный снимок/кадр) и `clear` (console — очистка буфера чтением);
 * `text` уже нёс выражение eval.
 */

import type { GatewayEventPayload } from '@/lib/chat-messages'
import type { PreviewActAction } from '@/lib/preview-act/act-in-page'

/** Действие, которое реле отдаёт в main (или, без моста, в движок окна). */
export type RelayPreviewActAction = Omit<PreviewActAction, 'kind'> & {
  clear: boolean
  confirmed: boolean
  full: boolean
  kind: string
  /** Фаза 5.0: wait_for — подстрока URL и бюджет ожидания (мс). */
  timeout?: number
  url?: string
  /** Фаза 5.1: browser_type append (дописать в конец) / caret (позиция). */
  append?: boolean
  caret?: number
  /** Рывок 5.1.1: пробное чтение elements (navigate) — без сдвига базы дельты. */
  probe: boolean
}

/** Поля, которые реле пускает в main; всё прочее из payload — нет. */
export function previewActActionFromPayload(payload: GatewayEventPayload | undefined): RelayPreviewActAction {
  const p = payload ?? ({} as GatewayEventPayload)

  return {
    amount: p.amount,
    append: p.append === true,
    caret: typeof p.caret === 'number' ? p.caret : undefined,
    clear: p.clear === true,
    confirmed: p.confirmed === true,
    full: p.full === true,
    key: p.key,
    kind: p.action ?? '',
    max: p.max,
    probe: p.probe === true,
    ref: p.ref,
    selector: p.selector,
    submit: p.submit,
    text: p.text,
    timeout: p.timeout,
    to: p.to as RelayPreviewActAction['to'],
    url: p.url
  }
}

/**
 * Фаза 5.2-3 (вкладки): цель действия по умолчанию — АКТИВНАЯ браузерная
 * вкладка панели (то, что видит человек), а не «первый url:-гость в Map'е
 * main» (при нескольких вкладках это непредсказуемо). Явный tabId из payload
 * сильнее; активная панель не браузерная (файл/артефакт) — не подставляем
 * ничего, main отвечает прежним фолбэком.
 */
export function resolveRelayTabId(
  payloadTabId: unknown,
  activeTabId: string | null | undefined
): string | undefined {
  if (typeof payloadTabId === 'string' && payloadTabId) {
    return payloadTabId
  }

  return activeTabId && activeTabId.startsWith('url:') ? activeTabId : undefined
}
