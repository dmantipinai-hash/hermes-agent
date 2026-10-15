/**
 * Unit tests for the E2E browser-act hook (jsdom — no Electron).
 *
 * What matters at this level: the hook installs with the full verb surface,
 * witness reads fail loudly without a live guest (they must never silently
 * return undefined — a gate that "reads" witnesses off a dead page would
 * green anything), and the pane resize verb is a safe no-op on any state.
 */

import { beforeEach, describe, expect, it } from 'vitest'

import { installBrowserE2EHook } from './browser-e2e-hook'

describe('browser-e2e-hook', () => {
  beforeEach(() => {
    delete window.__hermesE2E
  })

  it('installs the full verb surface (idempotently)', () => {
    installBrowserE2EHook()

    expect(window.__hermesE2E).toBeTruthy()

    const first = window.__hermesE2E
    installBrowserE2EHook()

    expect(window.__hermesE2E).toBe(first)

    for (const verb of ['openUrl', 'browserAct', 'guestEval', 'guestReady', 'setMode', 'humanInput', 'handBack', 'setRailWidth', 'railWidth']) {
      expect(typeof (window.__hermesE2E as unknown as Record<string, unknown>)[verb], verb).toBe('function')
    }
  })

  it('guestEval rejects without a live webview — never a silent undefined', async () => {
    installBrowserE2EHook()

    await expect(window.__hermesE2E!.guestEval('1 + 1')).rejects.toThrow(/no live webview/i)
  })

  it('guestReady times out to false without a guest', async () => {
    installBrowserE2EHook()

    expect(await window.__hermesE2E!.guestReady(50)).toBe(false)
  })

  it('railWidth is 0 and setRailWidth is a safe no-op without a guest', () => {
    installBrowserE2EHook()

    expect(window.__hermesE2E!.railWidth()).toBe(0)
    expect(() => window.__hermesE2E!.setRailWidth(500)).not.toThrow()
    expect(() => window.__hermesE2E!.setRailWidth(null)).not.toThrow()
  })

  it('openUrl does not throw without a mounted rail', () => {
    installBrowserE2EHook()

    expect(() => window.__hermesE2E!.openUrl('http://127.0.0.1:1/grid.html')).not.toThrow()
  })
})
