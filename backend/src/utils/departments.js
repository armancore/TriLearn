// Department names are matched exactly. Two departments may differ only in
// case, so a case-insensitive match could grant one department's rights over
// the other's records.
const normalizeDepartment = (/** @type {unknown} */ department) => String(department || '').trim()

const departmentsMatch = (/** @type {unknown} */ left, /** @type {unknown} */ right) => {
  const normalizedLeft = normalizeDepartment(left)
  const normalizedRight = normalizeDepartment(right)

  return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight)
}

module.exports = {
  normalizeDepartment,
  departmentsMatch
}
