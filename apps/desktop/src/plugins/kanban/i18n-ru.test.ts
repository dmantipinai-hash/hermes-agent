/**
 * Locale completeness contract: the ru bundle must cover every message the en
 * bundle defines (same key tree, leaf by leaf). A missing key silently falls
 * back to English in the UI — this test is what makes that visible before
 * ship. Invariant over snapshot: adding a NEW key to en requires adding it to
 * ru in the same change, which is exactly the rule we want to enforce.
 */

import { describe, expect, it } from 'vitest'

import { en, ru } from './i18n'

type Tree = Record<string, unknown>

function flatten(tree: Tree, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key

    return typeof value === 'object' && value !== null ? flatten(value as Tree, path) : [path]
  })
}

describe('kanban ru locale completeness', () => {
  it('covers every en message key', () => {
    const missing = flatten(en as Tree).filter(path => {
      const resolved = path.split('.').reduce<unknown>((node, key) => (node as Tree | undefined)?.[key], ru)

      return resolved === undefined
    })

    expect(missing).toEqual([])
  })

  it('does not invent keys absent from en', () => {
    const extra = flatten(ru as Tree).filter(path => {
      const resolved = path.split('.').reduce<unknown>((node, key) => (node as Tree | undefined)?.[key], en)

      return resolved === undefined
    })

    expect(extra).toEqual([])
  })
})
