import { describe, expect, test } from 'vitest'
import { formatForDateTimeInput, toDeadlineInstant } from '../src/utils/deadlineInput'

describe('assignment deadline fields', () => {
  test('an unchanged deadline is sent back as the stored instant', () => {
    const stored = '2026-12-20T11:59:30.000Z'
    expect(toDeadlineInstant(formatForDateTimeInput(stored), stored)).toBe(stored)
  })

  test('a new deadline is sent as an instant with its zone, not as bare local time', () => {
    const local = '2026-12-21T17:00'
    const sent = toDeadlineInstant(local, '2026-12-20T11:59:30.000Z')
    expect(sent).toMatch(/Z$/)
    expect(new Date(sent).getTime()).toBe(new Date(local).getTime())
  })
})
