/**
 * Browser — the Р12 full-screen browser page as a plugin (Р10 modularity:
 * off = hidden, never removed). One route, one sidebar row, one palette entry,
 * one keybind; the page itself renders the app's preview tab list full-screen,
 * sharing every webview and agent bridge with the chat's preview tiles.
 *
 * Ships ON by default: the browser is a primary surface of this fork's
 * desktop, not a demo (kanban is the off-by-default reference consumer).
 */

import {
  type HermesPlugin,
  host,
  type KeybindContribution,
  KEYBINDS_AREA,
  PALETTE_AREA,
  type PaletteContribution,
  type RouteContribution,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  type SidebarNavContribution
} from '@hermes/plugin-sdk'

import { BrowserPage } from './browser-page'
import { BROWSER_LOCALES } from './i18n'

const open = () => host.navigate('/browser')

const plugin: HermesPlugin = {
  id: 'browser',
  name: 'Browser',
  description:
    'Full-screen browser page — the same preview tabs and agent bridges as the chat pane, at page size.',
  defaultEnabled: true,
  register(ctx) {
    ctx.i18n.register(BROWSER_LOCALES)

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: '/browser' } satisfies RouteContribution,
        render: () => <BrowserPage />
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 45,
        data: { codicon: 'globe', label: ctx.i18n.t('nav'), path: '/browser' } satisfies SidebarNavContribution
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'browser.open',
          label: ctx.i18n.t('openCommand'),
          keywords: ['browser', 'web', 'preview', 'браузер'],
          run: open
        } satisfies PaletteContribution
      },
      {
        id: 'open-keybind',
        area: KEYBINDS_AREA,
        data: {
          id: 'browser.open',
          category: 'view',
          // ⌘⌥B / Ctrl+Alt+B: the mod+alt+<letter> namespace plugins use
          // (kanban took ⌘⌥N); core's view.showBrowser (chat-side pane) keeps
          // its own binding — this one fronts the full page.
          defaults: ['mod+alt+b'],
          label: ctx.i18n.t('openKeybind'),
          run: open
        } satisfies KeybindContribution
      }
    ])
  }
}

export default plugin
