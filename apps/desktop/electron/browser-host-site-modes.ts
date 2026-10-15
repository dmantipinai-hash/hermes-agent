/**
 * Фаза 4.0 (ТЗ «подтверждения и точка доступа», §3): постоянные режимы
 * сайтов «всегда автономно» — ~/.hermes/browser-site-modes.json. Файл
 * пишет ТОЛЬКО main-процесс Джарвиса по клику человека в UI; агентпросьбы
 * (в т.ч. из Telegram) сюда не доходят — «всегда для сайта» доступно
 * только за компьютером (решение Димы, §7).
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type SiteMode = 'auto' | 'confirm'

export function browserSiteModesPath(): string {
  const home = process.env.HERMES_HOME || join(homedir(), '.hermes')

  return join(home, 'browser-site-modes.json')
}

/** Хост → 'auto'. Битый/отсутствующий файл = пустая карта (по умолчанию
 *  везде «с подтверждением»). */
export function loadSiteModes(file = browserSiteModesPath()): Record<string, SiteMode> {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const out: Record<string, SiteMode> = {}

    for (const [host, mode] of Object.entries(raw)) {
      if (mode === 'auto' || mode === 'confirm') {
        out[host] = mode
      }
    }

    return out
  } catch {
    return {}
  }
}

/** Пишет карту целиком (main-only, по клику в UI). */
export function saveSiteModes(modes: Record<string, SiteMode>, file = browserSiteModesPath()): void {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(modes, null, 2) + '\n', 'utf8')
}
