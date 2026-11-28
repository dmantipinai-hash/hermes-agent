/**
 * workingGroups — the pure grouping behind the header "who is working" pill
 * (Dmitry's 28.11 prototype). Behavior contract, not a snapshot: groups the
 * running column by assignee, counts multi-task profiles, never drops an
 * unassigned running card, ignores other columns.
 */

import { describe, expect, it } from 'vitest'

import { workingGroups } from './ui'
import type { KanbanBoard, KanbanTask } from './types'

function task(id: string, assignee: null | string, status = 'running'): KanbanTask {
  return {
    id,
    title: `task ${id}`,
    status,
    assignee,
    priority: 0,
    created_at: 100
  } as KanbanTask
}

function board(tasks: KanbanTask[]): KanbanBoard {
  return {
    columns: [
      { name: 'running', tasks: tasks.filter(t => t.status === 'running') },
      { name: 'todo', tasks: tasks.filter(t => t.status === 'todo') }
    ]
  } as KanbanBoard
}

describe('workingGroups', () => {
  it('groups running tasks by assignee with stable profile order', () => {
    const groups = workingGroups(board([task('t_a', 'tor'), task('t_b', 'forseti'), task('t_c', 'tor')]))

    expect(groups.map(g => g.profile)).toEqual(['forseti', 'tor'])
    expect(groups.find(g => g.profile === 'tor')?.tasks.map(t => t.id)).toEqual(['t_a', 't_c'])
    expect(groups.find(g => g.profile === 'forseti')?.tasks.map(t => t.id)).toEqual(['t_b'])
  })

  it('keeps an unassigned running card under an empty profile instead of dropping it', () => {
    const groups = workingGroups(board([task('t_x', null), task('t_y', 'tor')]))

    expect(groups.map(g => g.profile)).toEqual(['', 'tor'])
    expect(groups[0].tasks.map(t => t.id)).toEqual(['t_x'])
  })

  it('ignores non-running columns and returns [] for a board without running work', () => {
    expect(workingGroups(board([task('t_t', 'tor', 'todo')]))).toEqual([])
    expect(
      workingGroups({
        columns: [
          { name: 'running', tasks: [] },
          { name: 'done', tasks: [task('t_d', 'tor', 'done')] }
        ]
      } as KanbanBoard)
    ).toEqual([])
  })

  it('returns [] for a missing board', () => {
    expect(workingGroups(null)).toEqual([])
    expect(workingGroups(undefined)).toEqual([])
  })
})
