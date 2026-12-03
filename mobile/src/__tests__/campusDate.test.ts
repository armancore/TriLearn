import { describe, expect, it } from '@jest/globals';

import { getCampusDate, getCampusMonth } from '@/src/utils/campusDate';

describe('campus date', () => {
  it('uses the Nepal calendar day, not the UTC day', () => {
    // 05:00 in Kathmandu on 4 December is still 3 December in UTC.
    expect(getCampusDate(new Date('2026-12-03T23:15:00.000Z'))).toBe('2026-12-04');
    expect(getCampusMonth(new Date('2026-11-30T19:00:00.000Z'))).toBe('2026-12');
  });
});
