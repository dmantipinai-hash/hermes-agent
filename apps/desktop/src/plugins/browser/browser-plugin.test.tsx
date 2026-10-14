import type * as Sdk from '@hermes/plugin-sdk'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The page test is about CHROME (tab strip, new-tab, empty state, close).
// The pane body is lazy-loaded (and mounts a real <webview>, which jsdom
// cannot host) — stub the loader and assert which tab id it was handed.
vi.mock('@hermes/plugin-sdk', async importOriginal => {
  const actual = await importOriginal<typeof Sdk>()
  const PaneStub = ({ tabId }: { tabId: string }) => <div data-tab={tabId} data-testid="tile-pane" />

  return {
    ...actual,
    loadPreviewTilePane: async () => PaneStub
  }
})

// The lint wall (no-restricted-imports) holds for tests too: plugins —
// including their tests — reach the app only through the SDK.
import { $previewTabs, $rightRailActiveTabId, type PreviewTab, registerPluginLocales } from '@hermes/plugin-sdk'

import { BrowserPage } from './browser-page'
import { BROWSER_LOCALES } from './i18n'
import plugin from './plugin'

registerPluginLocales('browser', BROWSER_LOCALES)

const urlTab: PreviewTab = {
  id: 'url:browser',
  target: { kind: 'url', label: 'Browser', source: 'manual', url: 'https://example.com/docs' }
}

const fileTab: PreviewTab = {
  id: 'file:///reports/summary.md',
  target: { kind: 'file', label: 'summary.md', path: '/reports/summary.md', source: 'manual', url: '/reports/summary.md' }
}

function renderPage() {
  return render(<BrowserPage />)
}

beforeEach(() => {
  $previewTabs.set([])
  $rightRailActiveTabId.set(null)
})

afterEach(cleanup)

describe('browser plugin registration', () => {
  it('contributes the route, sidebar row, palette entry, and keybind', () => {
    const contributions: Array<Record<string, unknown>> = []
    const bundles: unknown[] = []

    plugin.register({
      i18n: { register: (bundle: unknown) => bundles.push(bundle), t: (key: string) => key },
      registerMany: (items: Array<Record<string, unknown>>) => contributions.push(...items)
    } as never)

    expect(bundles).toContain(BROWSER_LOCALES)

    const byArea = (area: string) => contributions.filter(c => c.area === area)
    const route = byArea('routes')[0]
    const nav = byArea('sidebar.nav')[0]

    expect((route?.data as { path?: string })?.path).toBe('/browser')
    expect(typeof route?.render).toBe('function')
    expect((nav?.data as { path?: string })?.path).toBe('/browser')

    expect(byArea('palette')).toHaveLength(1)
    expect(byArea('keybinds')[0]).toMatchObject({ data: { defaults: ['mod+alt+b'] } })
  })
})

describe('browser page chrome', () => {
  it('shows the empty state when no tabs are open, and new-tab opens the Browser tab', () => {
    renderPage()

    expect(screen.getByText('No pages open')).toBeDefined()

    // Two affordances carry this name on the empty page (strip "+" and the
    // empty-state button); either one opens the Browser tab.
    fireEvent.click(screen.getAllByRole('button', { name: 'New tab' })[0])

    expect($previewTabs.get().some(tab => tab.id === 'url:browser')).toBe(true)
    expect($rightRailActiveTabId.get()).toBe('url:browser')
  })

  it('renders a chip per tab (hostname for URLs, filename for files) and the active pane', async () => {
    $previewTabs.set([urlTab, fileTab])
    $rightRailActiveTabId.set(urlTab.id)

    renderPage()

    expect(screen.getByText('example.com')).toBeDefined()
    expect(screen.getByText('summary.md')).toBeDefined()
    // The pane body is React.lazy — findBy waits out the loader microtask.
    expect((await screen.findByTestId('tile-pane')).dataset.tab).toBe(urlTab.id)
  })

  it('switches the pane when a chip is clicked', async () => {
    $previewTabs.set([urlTab, fileTab])
    $rightRailActiveTabId.set(urlTab.id)

    renderPage()

    fireEvent.click(screen.getByText('summary.md'))

    expect($rightRailActiveTabId.get()).toBe(fileTab.id)
    expect((await screen.findByTestId('tile-pane')).dataset.tab).toBe(fileTab.id)
  })

  it('closes a tab from its chip and re-points selection', () => {
    $previewTabs.set([urlTab, fileTab])
    $rightRailActiveTabId.set(urlTab.id)

    renderPage()

    fireEvent.click(screen.getByRole('button', { name: 'Close example.com' }))

    expect($previewTabs.get().map(tab => tab.id)).toEqual([fileTab.id])
    // The store's close picks the remaining neighbor, never a dangling id.
    expect($rightRailActiveTabId.get()).toBe(fileTab.id)
  })
})
