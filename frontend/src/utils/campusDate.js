// "Today" for attendance and timetables means the campus calendar day, not
// the UTC day: Nepal is UTC+05:45, so before 05:45 the UTC date is still
// yesterday.
const CAMPUS_TIME_ZONE = import.meta.env?.VITE_ATTENDANCE_TIMEZONE || 'Asia/Kathmandu'
const FALLBACK_OFFSET_MINUTES = 5 * 60 + 45

export const getCampusDate = (now = new Date()) => {
  try {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: CAMPUS_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(now)
  } catch {
    return new Date(now.getTime() + FALLBACK_OFFSET_MINUTES * 60 * 1000).toISOString().slice(0, 10)
  }
}

export const getCampusMonth = (now = new Date()) => getCampusDate(now).slice(0, 7)

/**
 * A campus calendar day (stored as campus midnight) for display. Shown in the
 * device's own zone, campus midnight in Kathmandu falls on the day before
 * anywhere west of it, so the date is read in the campus zone.
 * @param {string | Date} value
 */
export const formatCampusDay = (value) => {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  try {
    return new Intl.DateTimeFormat(undefined, { timeZone: CAMPUS_TIME_ZONE, year: 'numeric', month: 'short', day: 'numeric' }).format(date)
  } catch {
    return new Date(date.getTime() + FALLBACK_OFFSET_MINUTES * 60 * 1000).toISOString().slice(0, 10)
  }
}
