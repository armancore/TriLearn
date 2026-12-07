/** A stored instant as the value of a date-time field, in the browser's local time. */
export const formatForDateTimeInput = (value) => {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const offsetDate = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  return offsetDate.toISOString().slice(0, 16)
}

/**
 * The instant a date-time field names, to send to the server. The field
 * holds local time with no zone, which the server would read in its own
 * zone; an ISO instant is read the same everywhere. A field still showing
 * the value it was loaded with sends that stored instant back unchanged, so
 * editing only the title never moves the deadline.
 * @param {string} localValue
 * @param {string | null} [original] the stored instant the field was loaded from
 */
export const toDeadlineInstant = (localValue, original) => {
  if (!localValue) return ''
  if (original && formatForDateTimeInput(original) === localValue) return new Date(original).toISOString()
  const date = new Date(localValue)
  return Number.isNaN(date.getTime()) ? localValue : date.toISOString()
}
