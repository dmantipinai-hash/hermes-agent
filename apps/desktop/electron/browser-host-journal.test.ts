/**
 * Фаза 4.1-D: двусторонний журнал — формат записи на диске. Агент, человек,
 * система и страница пишутся в один jsonl с общей шкалой времени; файл и
 * ротация — прежние (5 МБ → .1).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { test } from 'vitest'

import { appendBrowserActionEntry, browserActionLogPath } from './browser-host-journal'

function assertEq(actual: unknown, expected: unknown, message = ''): void {
  if (actual !== expected) {
    throw new Error(`${message || 'assertEq'}: ${String(actual)} !== ${String(expected)}`)
  }
}

test('jsonl на диске: запись агента и запись человека живут в одном файле', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-browser-journal-'))
  const file = join(dir, 'browser-actions.jsonl')

  try {
    appendBrowserActionEntry(
      {
        at: 1,
        actor: 'agent',
        tabId: 'url:browser',
        actionId: 'a_1',
        kind: 'click',
        verdict: 'handoff',
        path: 'cdp',
        reason: 'payment'
      },
      { file }
    )
    appendBrowserActionEntry(
      {
        at: 2,
        actor: 'user',
        tabId: 'url:browser',
        event: 'takeover',
        input: 'mouseDown',
        url: 'https://shop.test/cart'
      },
      { file }
    )

    const lines = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))

    assertEq(lines.length, 2)
    assertEq(lines[0].actor, 'agent')
    assertEq(lines[0].reason, 'payment')
    assertEq(lines[1].actor, 'user')
    assertEq(lines[1].event, 'takeover')
    assertEq(lines[1].input, 'mouseDown')
    // одноцветная шкала: обе записи сортируются по at
    assertEq(lines[0].at < lines[1].at, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ротация: за размером файл уезжает в .1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-browser-journal-'))
  const file = join(dir, 'browser-actions.jsonl')

  try {
    writeFileSync(file, 'x'.repeat(100))
    appendBrowserActionEntry({ actor: 'system', event: 'owner', tabId: 't', at: 3 }, { file, rotateBytes: 50 })

    const rotated = readFileSync(file + '.1', 'utf8')

    assertEq(rotated.length, 100, 'старое содержимое ротировано')
    assertEq(JSON.parse(readFileSync(file, 'utf8')).event, 'owner')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('путь по умолчанию — рядом с agent.log в HERMES_HOME', () => {
  assertEq(browserActionLogPath('/tmp/h').endsWith('logs/browser-actions.jsonl'), true)
})
