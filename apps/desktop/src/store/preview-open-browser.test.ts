import { beforeEach, describe, expect, it } from 'vitest'

import { $browserActiveTabId, $browserTabs, $previewTabs, closeRightRail, openBrowserPane, openPreview } from './preview'

beforeEach(() => {
  closeRightRail()
  $browserTabs.set([])
  $browserActiveTabId.set(null)
})

describe('openBrowserPane', () => {
  it('opens a blank browser when there is no browser tab yet', () => {
    openBrowserPane()

    const tabs = $previewTabs.get()

    expect(tabs).toHaveLength(1)
    // about:blank, so the pane lands on its empty state inviting an address
    // rather than a white void.
    expect(tabs[0]?.target.url).toBe('about:blank')
  })

  // The hotkey is "show me the browser", not "reset the browser" — pressing it
  // while a page is loaded must not throw that page away.
  it('re-fronts the existing page instead of blanking it', () => {
    openPreview({ kind: 'url', label: 'Example', source: 'https://example.com', url: 'https://example.com' })
    openBrowserPane()

    const tabs = $previewTabs.get()

    expect(tabs).toHaveLength(1)
    expect(tabs[0]?.target.url).toBe('https://example.com')
  })

  it('reuses the one Browser tab rather than stacking duplicates', () => {
    openBrowserPane()
    openBrowserPane()
    openBrowserPane()

    expect($previewTabs.get()).toHaveLength(1)
  })

  // A file tab is keyed by identity; only the web surface is a singleton.
  it('leaves other preview tabs alone', () => {
    openPreview({ kind: 'file', label: 'notes.md', source: '/work/notes.md', url: 'file:///work/notes.md' })
    openBrowserPane()

    const tabs = $previewTabs.get()

    expect(tabs).toHaveLength(2)
    expect(tabs.map(tab => tab.target.url)).toContain('file:///work/notes.md')
  })
})
