import { describe, expect, it } from 'vitest'
import { formatCampusDay, getCampusDate, getCampusMonth } from '../src/utils/campusDate'

describe('campus date', () => {
  it('uses the Nepal calendar day, not the UTC day', () => {
    // 05:00 in Kathmandu on 4 December is still 3 December in UTC.
    const earlyMorning = new Date('2026-12-03T23:15:00.000Z')
    expect(getCampusDate(earlyMorning)).toBe('2026-12-04')
    expect(getCampusMonth(new Date('2026-11-30T19:00:00.000Z'))).toBe('2026-12')
  })
})

describe('campus day display', () => {
  it('shows campus midnight as that campus day, whatever the device zone', () => {
    // 7 December 00:00 in Kathmandu is 6 December 18:15 UTC.
    expect(formatCampusDay('2026-12-06T18:15:00.000Z')).toMatch(/7/)
    expect(formatCampusDay('2026-12-06T18:15:00.000Z')).not.toMatch(/\b6\b/)
  })
})
