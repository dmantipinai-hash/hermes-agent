/**
 * Плашка «Ты за рулём» (фаза 4.2) + push-подписка владельца: появляется
 * сразу при takeover, уходит при возврате, клик зовёт setOwner; подписка
 * обновляет атом только для браузерного таба.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  $browserWheelOwner,
  subscribeBrowserWheelOwner
} from './right-rail/browser-guard-mode'
import { WheelTakeoverBanner } from './wheel-takeover-banner'

const desktopWindow = window as unknown as { hermesDesktop?: Window['hermesDesktop'] }

function installBridge() {
  desktopWindow.hermesDesktop = {
    browserHost: {
      getOwner: vi.fn().mockResolvedValue('agent'),
      setOwner: vi.fn().mockResolvedValue({ ok: true })
    }
  } as unknown as Window['hermesDesktop']
}

afterEach(() => {
  cleanup()
  $browserWheelOwner.set(null)
  delete desktopWindow.hermesDesktop
})

describe('WheelTakeoverBanner', () => {
  it('is absent while the agent drives', () => {
    $browserWheelOwner.set('agent')
    render(<WheelTakeoverBanner />)

    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows a prominent hand-back control the moment the user takes the wheel', () => {
    $browserWheelOwner.set('user')
    render(<WheelTakeoverBanner />)

    expect(screen.getByRole('button', { name: 'Hand the wheel back to the agent' })).toBeTruthy()
    expect(screen.getByText(/You hold the wheel/)).toBeTruthy()
    expect(screen.getByText(/45 s of inactivity/)).toBeTruthy()
  })

  it('click hands the wheel back through setOwner', () => {
    installBridge()
    $browserWheelOwner.set('user')
    render(<WheelTakeoverBanner />)

    fireEvent.click(screen.getByRole('button', { name: 'Hand the wheel back to the agent' }))

    expect(desktopWindow.hermesDesktop?.browserHost?.setOwner).toHaveBeenCalledWith({
      owner: 'agent',
      tabId: 'url:browser'
    })
  })
})

describe('subscribeBrowserWheelOwner', () => {
  it('maps owner pushes for the browser tab onto the atom, ignores other tabs, unsubscribes', () => {
    type OwnerPush = (payload: { owner: 'agent' | 'paused' | 'user'; tabId: string }) => void
    const pushes: OwnerPush[] = []
    let offCalls = 0

    desktopWindow.hermesDesktop = {
      browserHost: {
        onOwnerChanged: (cb: OwnerPush) => {
          pushes.push(cb)

          return () => {
            offCalls += 1
          }
        }
      } as unknown as Window['hermesDesktop']['browserHost']
    } as unknown as Window['hermesDesktop']

    const off = subscribeBrowserWheelOwner()
    const fire = (payload: Parameters<OwnerPush>[0]) => {
      for (const cb of pushes) {
        cb(payload)
      }
    }

    fire({ owner: 'user', tabId: 'url:browser' })
    expect($browserWheelOwner.get()).toBe('user')

    // push по чужой вкладке (файловое превью) браузерный атом не трогает
    fire({ owner: 'agent', tabId: 'file:/tmp/x.html' })
    expect($browserWheelOwner.get()).toBe('user')

    fire({ owner: 'agent', tabId: 'url:browser' })
    expect($browserWheelOwner.get()).toBe('agent')

    off()
    // off-функция прокинута в вызывающего
    expect(offCalls).toBe(1)
  })

  it('is a no-op without a bridge (old preload / unit tests)', () => {
    expect(() => subscribeBrowserWheelOwner()()).not.toThrow()
  })
})
