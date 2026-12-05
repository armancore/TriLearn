/**
 * The student fields staff need in teaching lists (attendance, absence
 * tickets, marks). Profile details such as birth date, blood group, home
 * addresses and guardian contacts belong to the student profile, which has
 * its own access rules, and are never part of these lists.
 */
const teachingStudentSelect = Object.freeze({
  id: true,
  userId: true,
  rollNumber: true,
  semester: true,
  section: true,
  department: true,
  isGraduated: true,
  graduationYear: true,
  user: { select: { name: true, email: true } }
})

module.exports = { teachingStudentSelect }
