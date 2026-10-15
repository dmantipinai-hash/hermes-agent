/**
 * Plugin-scoped i18n for the browser page — bundles registered under the
 * plugin id via ctx.i18n.register, never touching core en.ts. The bind/t
 * shape mirrors the kanban plugin's (same #67303 contract).
 */

import { type PluginLocaleBundles, type PluginTranslate, usePluginI18n } from '@hermes/plugin-sdk'
import { useMemo } from 'react'

export type BrowserMessages = {
  /** Sidebar row + palette base label. */
  nav: string
  openCommand: string
  openKeybind: string
  newTab: string
  newTabTip: string
  closeTab: (label: string) => string
  emptyTitle: string
  emptyBody: string
  emptyButton: string
}

const en: BrowserMessages = {
  nav: 'Browser',
  openCommand: 'Browser: Open the full-screen browser page',
  openKeybind: 'Open the browser page',
  newTab: 'New tab',
  newTabTip: 'Opens the Browser tab — type an address in its bar',
  closeTab: (label: string) => `Close ${label}`,
  emptyTitle: 'No pages open',
  emptyBody:
    'Open a URL, or ask the agent — pages it opens with open_preview show up here too, and its browser tools act on the page you are both looking at.',
  emptyButton: 'New tab'
}

const ru: BrowserMessages = {
  nav: 'Браузер',
  openCommand: 'Браузер: открыть полноэкранную страницу',
  openKeybind: 'Открыть страницу браузера',
  newTab: 'Новая вкладка',
  newTabTip: 'Открывает вкладку «Браузер» — введите адрес в её строке',
  closeTab: (label: string) => `Закрыть ${label}`,
  emptyTitle: 'Страниц не открыто',
  emptyBody:
    'Откройте URL или попросите агента — страницы, открытые через open_preview, появляются и здесь, а его браузерные инструменты действуют на страницу, которую видите вы.',
  emptyButton: 'Новая вкладка'
}

/** Registered via `ctx.i18n.register` at plugin load (disposer tracked). */
export const BROWSER_LOCALES: PluginLocaleBundles = { en, ru }

type Bound<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => string
    ? (...args: A) => string
    : T[K] extends object
      ? Bound<T[K]>
      : string
}

function bind<T extends object>(t: PluginTranslate, template: T, prefix = ''): Bound<T> {
  const out = {} as Record<string, unknown>

  for (const [key, value] of Object.entries(template)) {
    const path = prefix ? `${prefix}.${key}` : key
    out[key] =
      typeof value === 'function'
        ? (...args: unknown[]) => t(path, ...args)
        : value && typeof value === 'object'
          ? bind(t, value as object, path)
          : t(path)
  }

  return out as Bound<T>
}

export type BrowserText = Bound<BrowserMessages>

/** The browser strings for the active locale — one hook the page reads. */
export function useBrowser(): BrowserText {
  const t = usePluginI18n('browser')

  return useMemo(() => bind(t, en), [t])
}
