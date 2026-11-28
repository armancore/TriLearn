const test = require('node:test')
const assert = require('node:assert/strict')

process.env.ATTENDANCE_TIMEZONE = 'Asia/Kathmandu'
const { getCampusDateKey, isTodayOrYesterdayOnCampus } = require('../src/services/attendance/time.helpers')

// 00:15 on 4 December in Kathmandu is still 3 December in UTC.
const justAfterCampusMidnight = new Date('2026-12-03T18:30:00Z')

test('the campus day follows Kathmandu, not UTC', () => {
  assert.equal(getCampusDateKey(justAfterCampusMidnight), '2026-12-04')
})

test('a QR date sent just after campus midnight is today, not a future date', () => {
  assert.equal(isTodayOrYesterdayOnCampus('2026-12-04', justAfterCampusMidnight), true)
  assert.equal(isTodayOrYesterdayOnCampus('2026-12-03', justAfterCampusMidnight), true)
})

test('QR dates outside today and yesterday on campus are refused', () => {
  assert.equal(isTodayOrYesterdayOnCampus('2026-12-02', justAfterCampusMidnight), false)
  assert.equal(isTodayOrYesterdayOnCampus('2026-12-05', justAfterCampusMidnight), false)
  assert.equal(isTodayOrYesterdayOnCampus('2026-02-30', justAfterCampusMidnight), false)
  assert.equal(isTodayOrYesterdayOnCampus('not-a-date', justAfterCampusMidnight), false)
  assert.equal(isTodayOrYesterdayOnCampus(undefined, justAfterCampusMidnight), false)
})
