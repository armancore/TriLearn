const test = require('node:test')
const assert = require('node:assert/strict')
const { getNoticeRecipientWhere } = require('../src/utils/noticeNotifications')

test('untargeted ALL notices go to every active user except gatekeepers', () => {
  assert.deepEqual(getNoticeRecipientWhere({ audience: 'ALL', targetDepartment: null, targetSemester: null }), { isActive: true, role: { not: 'GATEKEEPER' } })
})

test('department-targeted ALL notices only reach that department and notice staff', () => {
  const where = getNoticeRecipientWhere({ audience: 'ALL', targetDepartment: 'CS', targetSemester: 3 })

  assert.equal(where.isActive, true)
  const [students, instructors, staff] = where.OR
  assert.deepEqual(students, { role: 'STUDENT', student: { is: { department: 'CS', semester: 3 } } })
  assert.equal(instructors.role, 'INSTRUCTOR')
  assert.deepEqual(instructors.instructor.is.OR[0], { department: 'CS' })
  assert.deepEqual(staff, { role: { in: ['ADMIN', 'COORDINATOR'] } })
})
