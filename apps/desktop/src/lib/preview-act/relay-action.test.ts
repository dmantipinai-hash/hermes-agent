/**
 * Контракт renderer-реле preview.act.request: какие поля gateway-payload
 * доходят до BrowserHost. Коденрок-фидбек 20.10: full/clear/text обязаны
 * доезжать (полный снимок, очистка консоли, выражение eval) — их когда-то
 * терял белый список, и глаголы молча работали не в той странице.
 */

import { expect, test } from 'vitest'

import type { GatewayEventPayload } from '@/lib/chat-messages'
import { previewActActionFromPayload } from '@/lib/preview-act/relay-action'

test('контракт реле: verb-поля, confirmed, full/clear/text доезжают', () => {
  const action = previewActActionFromPayload({
    action: 'eval',
    confirmed: true,
    clear: true,
    full: true,
    key: 'Enter',
    max: 1000,
    probe: true,
    ref: '@e3',
    selector: '#q',
    submit: true,
    text: 'document.body.innerText.length',
    to: 'bottom',
    amount: 500
  } as GatewayEventPayload)

  expect(action).toEqual({
    amount: 500,
    append: false,
    caret: undefined,
    clear: true,
    confirmed: true,
    full: true,
    key: 'Enter',
    kind: 'eval',
    max: 1000,
    probe: true,
    ref: '@e3',
    selector: '#q',
    submit: true,
    text: 'document.body.innerText.length',
    timeout: undefined,
    to: 'bottom',
    url: undefined
  })
})

test('контракт реле: отсутствующие поля — undefined, мусор не проходит', () => {
  const action = previewActActionFromPayload({
    action: 'elements',
    evil: 'inject-me',
    engine: 'legacy'
  } as unknown as GatewayEventPayload)

  expect(action.kind).toBe('elements')
  expect((action as unknown as Record<string, unknown>).evil).toBeUndefined()
  expect(action.full).toBe(false)
  expect(action.clear).toBe(false)
  expect(action.confirmed).toBe(false)
  // рывок 5.1.1: probe — только явный true (пробное чтение navigate)
  expect(action.probe).toBe(false)
})
