/**
 * Фаза 4.0 (ТЗ Астерикса «коррекция курса», §2.6/§1-G2): журнал действий
 * браузера — каждая запись о settle'd действии, не только guarded. Из него
 * растут и аудит (§5.7 старой спеки), и недельная сводка качества (доля
 * done/failed по глаголам и доменам — шаг 6). jsonl с ротацией по размеру.
 *
 * Фаза 4.1-D (предложение Дмитрия): журнал ДВУСТОРОННИЙ — помимо действий
 * агента пишутся действия человека (перехват руля, смена режима), системы
 * (смена владельца) и страницы (навигации, попапы, диалоги, сбои) на той
 * же шкале времени. Разбор инцидента «агент против человека» читается как
 * хроника: не всегда агент виноват — для продуктовых решений о интерфейсе
 * нужно видеть обе стороны. Файл: ~/.hermes/logs/browser-actions.jsonl.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type BrowserJournalActor = 'agent' | 'user' | 'system' | 'page'

/** События не-агентных записей (фаза 4.1-D): кто двигал браузер помимо
 *  агента — человек (руль/режим/перехват), система, сама страница. */
export type BrowserJournalEvent =
  | 'takeover'
  | 'owner'
  | 'mode'
  | 'nav'
  | 'popup'
  | 'dialog_open'
  | 'dialog_close'
  | 'crash'
  | 'detach'

export interface BrowserActionLogEntry {
  at: number
  tabId: string
  /** Кто действовал. Одна шкала времени для агента и человека — чтобы
   *  разбор «кто виноват» читался как хроника, а не сопоставление двух
   *  логов (фаза 4.1-D, предложение Дмитрия). */
  actor: BrowserJournalActor
  // ── действия агента (actor === 'agent') ──
  actionId?: string
  kind?: string
  verdict?: string
  path?: string
  reason?: string
  url?: string
  error?: string
  // ── события остальных актёров ──
  event?: BrowserJournalEvent
  /** owner: from → to. dialog: текст. */
  from?: string
  to?: string
  mode?: string
  scope?: string
  host?: string
  /** takeover: тип ввода человека (mouseDown/keyDown…). */
  input?: string
  message?: string
}

/** Зеркалит resolveHermesHome из main.ts (env → ~/.hermes): журнал лежит
 *  рядом с agent.log. Отдельно, чтобы не тянуть main.ts в цикл импортов. */
export function hermesHomeForBrowserLog(): string {
  return process.env.HERMES_HOME || join(homedir(), '.hermes')
}

export function browserActionLogPath(home = hermesHomeForBrowserLog()): string {
  return join(home, 'logs', 'browser-actions.jsonl')
}

const ROTATE_BYTES = 5 * 1024 * 1024

/** Одна строка jsonl; при превышении лимита файл ротируется в .1 (старый .1
 *  уходит). Сбои диска — наверх: вызывающий глотает (журнал не ломает действие). */
export function appendBrowserActionEntry(
  entry: BrowserActionLogEntry,
  opts: { file?: string; rotateBytes?: number } = {}
): void {
  const file = opts.file ?? browserActionLogPath()

  mkdirSync(join(file, '..'), { recursive: true })

  try {
    if (statSync(file).size > (opts.rotateBytes ?? ROTATE_BYTES)) {
      renameSync(file, file + '.1')
    }
  } catch {
    // Файла ещё нет — нечего ротировать.
  }

  appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8')
}
