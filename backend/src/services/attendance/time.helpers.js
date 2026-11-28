const logger = require('../../utils/logger')

/** @type {import("@prisma/client").DayOfWeek[]} */
const DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY']
const DEFAULT_ATTENDANCE_TIMEZONE = 'Asia/Kathmandu'
const formatterCache = new Map()
let attendanceTimezoneWarningLogged = false

const getAttendanceTimezone = () => {
  const configuredTimezone = process.env.ATTENDANCE_TIMEZONE || process.env.TZ

  if (configuredTimezone) {
    return configuredTimezone
  }

  if (!attendanceTimezoneWarningLogged) {
    logger.warn('ATTENDANCE_TIMEZONE and TZ are not set. Falling back to Asia/Kathmandu; configure ATTENDANCE_TIMEZONE to the institution IANA timezone before production use.')
    attendanceTimezoneWarningLogged = true
  }

  return DEFAULT_ATTENDANCE_TIMEZONE
}

const getFormatter = (/** @type {string} */ cacheKey, /** @type {Intl.DateTimeFormatOptions | undefined} */ options) => {
  if (!formatterCache.has(cacheKey)) {
    formatterCache.set(cacheKey, new Intl.DateTimeFormat('en-US', options))
  }

  return formatterCache.get(cacheKey)
}

const parseDateOnly = (/** @type {unknown} */ value) => {
  if (typeof value !== 'string') {
    return null
  }

  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) {
    return null
  }

  return {
    year: Number.parseInt(match[1], 10),
    month: Number.parseInt(match[2], 10),
    day: Number.parseInt(match[3], 10)
  }
}

const getZonedDateParts = (/** @type {Date | null} */ dateValue, /** @type {string} */ timeZone) => {
  const formatter = getFormatter(`date:${timeZone}`, {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  })
  const parts = formatter.formatToParts(dateValue)

  return {
    year: Number.parseInt(parts.find((/** @type {{ type: string; }} */ part) => part.type === 'year')?.value || '', 10),
    month: Number.parseInt(parts.find((/** @type {{ type: string; }} */ part) => part.type === 'month')?.value || '', 10),
    day: Number.parseInt(parts.find((/** @type {{ type: string; }} */ part) => part.type === 'day')?.value || '', 10)
  }
}

const parseOffsetMinutes = (/** @type {string} */ offsetValue) => {
  if (offsetValue === 'GMT' || offsetValue === 'UTC') {
    return 0
  }

  const match = offsetValue.match(/^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/)
  if (!match) {
    return 0
  }

  const sign = match[1] === '-' ? -1 : 1
  const hours = Number.parseInt(match[2], 10)
  const minutes = Number.parseInt(match[3] || '0', 10)
  return sign * ((hours * 60) + minutes)
}

const getTimeZoneOffsetMs = (/** @type {Date} */ dateValue, /** @type {string} */ timeZone) => {
  const formatter = getFormatter(`offset:${timeZone}`, {
    timeZone,
    timeZoneName: 'shortOffset',
    hour: '2-digit'
  })
  const offsetValue = formatter
    .formatToParts(dateValue)
    .find((/** @type {{ type: string; }} */ part) => part.type === 'timeZoneName')?.value || 'GMT'

  return parseOffsetMinutes(offsetValue) * 60 * 1000
}

const createZonedDate = (/** @type {number} */ year, /** @type {number} */ month, /** @type {number | undefined} */ day, hours = 0, minutes = 0, seconds = 0, milliseconds = 0, timeZone = getAttendanceTimezone()) => {
  const utcGuess = Date.UTC(year, month - 1, day, hours, minutes, seconds, milliseconds)
  const firstOffset = getTimeZoneOffsetMs(new Date(utcGuess), timeZone)
  let zonedDate = new Date(utcGuess - firstOffset)
  const correctedOffset = getTimeZoneOffsetMs(zonedDate, timeZone)

  if (correctedOffset !== firstOffset) {
    zonedDate = new Date(utcGuess - correctedOffset)
  }

  return zonedDate
}

const getDayRange = (/** @type {unknown} */ dateValue = undefined) => {
  if (dateValue != null && typeof dateValue !== "string" && typeof dateValue !== "number" && !(dateValue instanceof Date)) return null
  const timeZone = getAttendanceTimezone()
  const parsedDateOnly = parseDateOnly(dateValue)
  const baseDate = dateValue ? new Date(dateValue) : new Date()

  if (!parsedDateOnly && Number.isNaN(baseDate.getTime())) {
    return null
  }

  const { year, month, day } = parsedDateOnly || getZonedDateParts(baseDate, timeZone)
  const start = createZonedDate(year, month, day, 0, 0, 0, 0, timeZone)
  const nextUtcDate = new Date(Date.UTC(year, month - 1, day + 1))
  const end = createZonedDate(
    nextUtcDate.getUTCFullYear(),
    nextUtcDate.getUTCMonth() + 1,
    nextUtcDate.getUTCDate(),
    0,
    0,
    0,
    0,
    timeZone
  )

  return { start, end }
}

const getMonthRange = (/** @type {unknown} */ monthValue) => {
  if (typeof monthValue !== "string" || !monthValue || !/^\d{4}-\d{2}$/.test(monthValue)) {
    return null
  }

  const [year, month] = monthValue.split('-').map((/** @type {string} */ value) => parseInt(value, 10))
  const timeZone = getAttendanceTimezone()
  const start = createZonedDate(year, month, 1, 0, 0, 0, 0, timeZone)

  if (Number.isNaN(start.getTime())) {
    return null
  }

  const end = month === 12
    ? createZonedDate(year + 1, 1, 1, 0, 0, 0, 0, timeZone)
    : createZonedDate(year, month + 1, 1, 0, 0, 0, 0, timeZone)

  return { start, end }
}

const getCurrentDayName = (date = new Date()) => {
  const timezone = getAttendanceTimezone()
  const formatter = getFormatter(`weekday:${timezone}`, {
    timeZone: timezone,
    weekday: 'long'
  })
  const weekday = formatter.format(date).toUpperCase()
  return DAYS.find(day => day === weekday) || DAYS[date.getUTCDay()]
}

const buildDateWithTime = (/** @type {Date} */ baseDate, /** @type {string} */ timeValue) => {
  const [hours, minutes] = timeValue.split(':').map((/** @type {string} */ value) => parseInt(value, 10))
  const timezone = getAttendanceTimezone()
  const { year, month, day } = getZonedDateParts(baseDate, timezone)
  return createZonedDate(year, month, day, hours, minutes, 0, 0, timezone)
}

const formatDisplayDate = (/** @type {string | number | Date} */ dateValue) => {
  const timezone = getAttendanceTimezone()
  const formatter = getFormatter(`display:${timezone}`, {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  })

  return formatter.format(new Date(dateValue))
}

const formatMonthLabel = (/** @type {unknown} */ monthValue) => {
  const range = getMonthRange(monthValue)
  if (!range) return typeof monthValue === "string" ? monthValue : ""
  return range.start.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: getAttendanceTimezone() })
}

// The campus calendar day (YYYY-MM-DD) that an instant falls on.
const getCampusDateKey = (date = new Date(), timeZone = getAttendanceTimezone()) => {
  const { year, month, day } = getZonedDateParts(date, timeZone)
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

// True when value names today or yesterday on the campus calendar. Dates are
// compared as calendar days, never as UTC instants, so a date sent just after
// campus midnight is not mistaken for a future one.
const isTodayOrYesterdayOnCampus = (/** @type {unknown} */ value, now = new Date()) => {
  if (typeof value !== 'string') return false
  const parts = parseDateOnly(value.slice(0, 10))
  if (!parts) return false
  const check = new Date(Date.UTC(parts.year, parts.month - 1, parts.day))
  if (check.getUTCFullYear() !== parts.year || check.getUTCMonth() !== parts.month - 1 || check.getUTCDate() !== parts.day) return false
  const dateKey = value.slice(0, 10)
  const today = getCampusDateKey(now)
  const [year, month, day] = today.split('-').map(Number)
  const yesterday = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10)
  return dateKey === today || dateKey === yesterday
}

module.exports = {
  getCampusDateKey,
  isTodayOrYesterdayOnCampus,
  getAttendanceTimezone,
  getDayRange,
  getMonthRange,
  getCurrentDayName,
  buildDateWithTime,
  createZonedDate,
  formatDisplayDate,
  formatMonthLabel
}
