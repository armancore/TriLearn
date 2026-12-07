const { createServiceResponder } = require('../utils/serviceResult')
const prisma = require('../utils/prisma')
const { getPagination } = require('../utils/pagination')
const { stillManagesSubject } = require('../utils/subjectLock')

const SUBJECT_CHANGED_MESSAGE = 'This subject was changed while your request was being handled. Reload it and try again.'

/**
 * Locks the subject's row for a change, inside the transaction that makes
 * it, and checks the subject is still the one the request was authorised
 * against: same department, semester and instructor, and, for a
 * coordinator, still in their current department. A transfer that commits
 * first is then refused rather than overwritten or deleted, and one that
 * comes later waits for this change.
 * @param {any} tx
 * @param {any} context
 * @param {{ id: string, department: string | null, semester: number, instructorId: string | null }} subject as read before the transaction
 * @returns {Promise<{ status: number, message: string } | null>} a refusal, or null to go ahead
 */
const lockSubjectForChange = async (tx, context, subject) => {
  const rows = /** @type {{ department: string | null, semester: number, instructorId: string | null }[]} */ (
    await tx.$queryRaw`SELECT "department", "semester", "instructorId" FROM "Subject" WHERE "id" = ${subject.id} FOR UPDATE`
  )
  const locked = rows[0]
  if (!locked) return { status: 404, message: 'Subject not found' }
  if ((locked.department || null) !== (subject.department || null)
    || locked.semester !== subject.semester
    || (locked.instructorId || null) !== (subject.instructorId || null)) {
    return { status: 409, message: SUBJECT_CHANGED_MESSAGE }
  }
  if (context.user.role === 'COORDINATOR' && !(await stillManagesSubject(tx, context, subject.id))) {
    return { status: 403, message: 'You can only manage subjects in your department' }
  }
  return null
}
const { ensureDepartmentExists } = require('./department.service')
const {
  enrollMatchingStudentsInSubject,
  syncMatchingStudentsForSubject,
  withEnrollmentLock
} = require('../utils/enrollment')

const activeStudentEnrollmentWhere = {
  student: {
    user: {
      isActive: true,
      deletedAt: null
    }
  }
}

const activeEnrollmentCountSelect = {
  where: activeStudentEnrollmentWhere
}

const ensureCoordinatorDepartmentScope = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {import('../utils/serviceResult').ServiceResponder} */ result, /** @type {string | null | undefined} */ departmentValue, message = 'You can only manage subjects in your own department') => {
  if (context.user.role !== 'COORDINATOR') {
    return null
  }

  const coordinatorDepartments = [context.coordinator?.department].filter(Boolean)

  if (coordinatorDepartments.length === 0) {
    result.withStatus(403, { message: 'Coordinator department is not configured yet' })
    return null
  }

  // A subject with no department is institution-wide, so it is outside every
  // coordinator's scope.
  if (!departmentValue || !coordinatorDepartments.includes(departmentValue)) {
    result.withStatus(403, { message })
    return null
  }

  return coordinatorDepartments
}

const ensureCoordinatorInstructorScope = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {import('../utils/serviceResult').ServiceResponder} */ result, /** @type {string} */ instructorId) => {
  if (!instructorId) {
    return true
  }

  const instructor = await prisma.instructor.findUnique({ where: { id: instructorId } })

  if (!instructor) {
    result.withStatus(404, { message: 'Instructor not found' })
    return false
  }

  return true
}

const buildSubjectVisibilityFilter = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, filters = {}) => {
  const { user } = context

  if (user.role === 'INSTRUCTOR') {
    return {
      AND: [
        filters,
        {
          instructor: {
            is: {
              userId: user.id
            }
          }
        }
      ]
    }
  }

  if (user.role === 'STUDENT') {
    const student = await prisma.student.findUnique({
      where: { userId: user.id }
    })

    return {
      ...filters,
      enrollments: {
        some: {
          studentId: student?.id || '__no_student__'
        }
      }
    }
  }

  if (user.role === 'COORDINATOR') {
    const coordinatorDepartments = [context.coordinator?.department].filter(Boolean)

    if (coordinatorDepartments.length === 0) {
      return { id: '__no_subjects__' }
    }

    return {
      AND: [
        filters,
        {
          department: {
            in: coordinatorDepartments
          }
        }
      ]
    }
  }

  return filters
}

const subjectListInclude = {
  instructor: {
    include: {
      user: { select: { name: true, email: true } }
    }
  },
  _count: {
    select: {
      assignments: true,
      materials: true,
      attendances: true,
      enrollments: activeEnrollmentCountSelect
    }
  }
}

const buildContainsSearch = (/** @type {string} */ search) => ({
  contains: search,
  mode: 'insensitive'
})

const getEnrollmentTargetStudents = async (/** @type {{ instructor: ({ user: { name: string; email: string; }; } & { id: string; department: string | null; userId: string; }) | null; enrollments: ({ student: { user: { name: string; email: string; }; } & { id: string; department: string | null; semester: number; userId: string; section: string | null; rollNumber: string; isGraduated: boolean; graduationYear: number | null; graduatedAt: Date | null; fatherName: string | null; motherName: string | null; fatherPhone: string | null; motherPhone: string | null; bloodGroup: string | null; localGuardianName: string | null; localGuardianAddress: string | null; localGuardianPhone: string | null; permanentAddress: string | null; temporaryAddress: string | null; dateOfBirth: Date | null; enrolledAt: Date; }; } & { id: string; createdAt: Date; subjectId: string; studentId: string; })[]; } & { description: string | null; code: string; id: string; name: string; createdAt: Date; department: string | null; semester: number; instructorId: string | null; }} */ subject) => prisma.student.findMany({
  where: {
    user: { isActive: true, deletedAt: null },
    semester: subject.semester,
    ...(subject.department ? { department: subject.department } : {})
  },
  include: {
    user: {
      select: {
        name: true,
        email: true
      }
    }
  },
  orderBy: [
    { semester: 'asc' },
    { rollNumber: 'asc' }
  ]
})

// ================================
// CREATE SUBJECT
// ================================
/**
 * Handles create subject business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const createSubject = async (context, result = createServiceResponder()) => {
    const { name, code, description, semester, department, instructorId } = context.body
  // Coordinators create subjects in their own department when none is given.
  const normalizedDepartment = department?.trim() ||
    (context.user?.role === 'COORDINATOR' ? context.coordinator?.department || null : null)

  const existingSubject = await prisma.subject.findUnique({
    where: { code }
  })

  if (existingSubject) {
    return result.withStatus(400, { message: 'Subject code already exists' })
  }

  if (normalizedDepartment) {
    const validDepartment = await ensureDepartmentExists(normalizedDepartment)
    if (!validDepartment) {
      return result.withStatus(400, { message: 'Please select a valid department' })
    }
  }

  const departmentAliases = await ensureCoordinatorDepartmentScope(context, result, normalizedDepartment)
  if (context.user.role === 'COORDINATOR' && !departmentAliases) {
    return
  }

  const instructorAllowed = await ensureCoordinatorInstructorScope(context, result, instructorId)
  if (!instructorAllowed) {
    return
  }

  // The subject and its first roster commit together, with the cohort read
  // under the enrollment lock that transfers take.
  const subject = await prisma.$transaction(async (tx) => {
    const created = await tx.subject.create({
      data: {
        name,
        code,
        description,
        semester,
        department: normalizedDepartment,
        instructorId
      },
      include: subjectListInclude
    })
    await enrollMatchingStudentsInSubject({
      subjectId: created.id,
      semester,
      department: normalizedDepartment
    }, tx)
    return created
  })

  result.withStatus(201, {
    message: 'Subject created successfully!',
    subject
  })

}

// ================================
// GET ALL SUBJECTS
// ================================
/**
 * Handles get all subjects business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getAllSubjects = async (context, result = createServiceResponder()) => {
    const { semester, department, search } = context.query
  const { page, limit, skip } = getPagination(context.query)

  const filters = {}
  if (semester) filters.semester = Number.parseInt(semester, 10)
  if (department) filters.department = department
  if (search) {
    filters.OR = [
      { name: buildContainsSearch(search) },
      { code: buildContainsSearch(search) },
      { description: buildContainsSearch(search) },
      { department: buildContainsSearch(search) },
      { instructor: { is: { user: { is: { name: buildContainsSearch(search) } } } } }
    ]
  }

  const visibleFilters = await buildSubjectVisibilityFilter(context, filters)

  const [subjects, total] = await Promise.all([
    prisma.subject.findMany({
      where: visibleFilters,
      skip,
      take: limit,
      include: subjectListInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
    }),
    prisma.subject.count({ where: visibleFilters })
  ])

  result.ok({ total, page, limit, subjects })

}

// ================================
// GET SUBJECT BY ID
// ================================
/**
 * Handles get subject by id business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getSubjectById = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const visibleFilters = await buildSubjectVisibilityFilter(context, { id })

  const subject = await prisma.subject.findFirst({
    where: visibleFilters,
    include: {
      instructor: {
        include: {
          user: { select: { name: true, email: true, phone: true } }
        }
      },
      // Only teaching fields: student records also hold guardian contacts,
      // addresses and health details that the class list never shows.
      enrollments: context.user.role === 'STUDENT' ? false : {
        where: activeStudentEnrollmentWhere,
        include: {
          student: {
            select: {
              id: true,
              rollNumber: true,
              semester: true,
              section: true,
              department: true,
              user: {
                select: {
                  name: true,
                  email: true
                }
              }
            }
          }
        },
        orderBy: {
          student: { rollNumber: 'asc' }
        }
      },
      _count: {
        select: {
          assignments: true,
          materials: true,
          attendances: true,
          marks: true,
          enrollments: activeEnrollmentCountSelect
        }
      }
    }
  })

  if (!subject) {
    return result.withStatus(404, { message: 'Subject not found' })
  }

  result.ok({ subject })

}

// ================================
// UPDATE SUBJECT
// ================================
/**
 * Handles update subject business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const updateSubject = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { name, description, semester, department, instructorId } = context.body

  const subject = await prisma.subject.findUnique({ where: { id } })
  if (!subject) {
    return result.withStatus(404, { message: 'Subject not found' })
  }

  // A partial update that omits the department keeps the current one.
  const normalizedDepartment = department === undefined
    ? subject.department
    : department?.trim() || null

  const departmentAliases = await ensureCoordinatorDepartmentScope(context, result, subject.department)
  if (context.user.role === 'COORDINATOR' && !departmentAliases) {
    return
  }

  if (normalizedDepartment) {
    const validDepartment = await ensureDepartmentExists(normalizedDepartment)
    if (!validDepartment) {
      return result.withStatus(400, { message: 'Please select a valid department' })
    }
  }

  if (context.user.role === 'COORDINATOR') {
    const nextDepartmentAliases = await ensureCoordinatorDepartmentScope(context, result, normalizedDepartment)
    if (!nextDepartmentAliases) {
      return
    }

    const instructorAllowed = await ensureCoordinatorInstructorScope(context, result, instructorId)
    if (!instructorAllowed) {
      return
    }
  }

  // The cohort change and the roster it implies commit together: students no
  // longer in the cohort cannot keep access because reconciliation failed.
  // Only a change of cohort rebuilds the roster; an edit to the name or
  // description leaves staff's roster choices alone.
  const outcome = await prisma.$transaction(async (tx) => {
    const refusal = await lockSubjectForChange(tx, context, subject)
    if (refusal) return { refusal }
    const saved = await tx.subject.update({
      where: { id },
      data: { name, description, semester, department: normalizedDepartment, instructorId },
      include: subjectListInclude
    })
    if (saved.semester !== subject.semester || (saved.department || null) !== (subject.department || null)) {
      // A new cohort starts from a clean roster: earlier exclusions were
      // decisions about the old one.
      await tx.subjectEnrollmentExclusion.deleteMany({ where: { subjectId: saved.id } })
      await syncMatchingStudentsForSubject({
        subjectId: saved.id,
        semester: saved.semester,
        department: saved.department
      }, tx)
    }
    return { saved }
  })
  if (outcome.refusal) {
    return result.withStatus(outcome.refusal.status, { message: outcome.refusal.message })
  }

  result.ok({
    message: 'Subject updated successfully!',
    subject: outcome.saved
  })

}

// ================================
// DELETE SUBJECT
// ================================
/**
 * Handles delete subject business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const deleteSubject = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const subject = await prisma.subject.findUnique({ where: { id } })
  if (!subject) {
    return result.withStatus(404, { message: 'Subject not found' })
  }

  const departmentAllowed = await ensureCoordinatorDepartmentScope(context, result, subject.department)
  if (context.user.role === 'COORDINATOR' && !departmentAllowed) {
    return
  }

  // Everything is deleted under the subject's lock, after checking it is
  // still in the department the request was allowed for: a subject handed
  // to another department meanwhile keeps its records.
  const refusal = await prisma.$transaction(async (tx) => {
    const lockRefusal = await lockSubjectForChange(tx, context, subject)
    if (lockRefusal) return lockRefusal

    const assignments = await tx.assignment.findMany({
      where: { subjectId: id },
      select: { id: true }
    })
    const assignmentIds = assignments.map((assignment) => assignment.id)

    await tx.submission.deleteMany({ where: { assignmentId: { in: assignmentIds } } })
    await tx.assignment.deleteMany({ where: { subjectId: id } })
    await tx.attendance.deleteMany({ where: { subjectId: id } })
    await tx.mark.deleteMany({ where: { subjectId: id } })
    await tx.studyMaterial.deleteMany({ where: { subjectId: id } })
    await tx.routine.deleteMany({ where: { subjectId: id } })
    await tx.subjectEnrollment.deleteMany({ where: { subjectId: id } })
    await tx.subject.delete({ where: { id } })
    return null
  })
  if (refusal) {
    return result.withStatus(refusal.status, { message: refusal.message })
  }

  result.ok({ message: 'Subject deleted successfully!' })

}

// ================================
// ASSIGN INSTRUCTOR TO SUBJECT
// ================================
/**
 * Handles assign instructor business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const assignInstructor = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { instructorId } = context.body

  const subject = await prisma.subject.findUnique({ where: { id } })
  if (!subject) {
    return result.withStatus(404, { message: 'Subject not found' })
  }

  const departmentAliases = await ensureCoordinatorDepartmentScope(context, result, subject.department)
  if (context.user.role === 'COORDINATOR' && !departmentAliases) {
    return
  }

  const instructorAllowed = await ensureCoordinatorInstructorScope(context, result, instructorId)
  if (!instructorAllowed) {
    return
  }

  const instructor = await prisma.instructor.findUnique({
    where: { id: instructorId }
  })
  if (!instructor) {
    return result.withStatus(404, { message: 'Instructor not found' })
  }

  const outcome = await prisma.$transaction(async (tx) => {
    const refusal = await lockSubjectForChange(tx, context, subject)
    if (refusal) return { refusal }
    const saved = await tx.subject.update({
      where: { id },
      data: { instructorId },
      include: subjectListInclude
    })
    return { saved }
  })
  if (outcome.refusal) {
    return result.withStatus(outcome.refusal.status, { message: outcome.refusal.message })
  }

  result.ok({
    message: 'Instructor assigned successfully!',
    subject: outcome.saved
  })

}

// ================================
// GET SUBJECT ENROLLMENTS
// ================================
/**
 * Handles get subject enrollments business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getSubjectEnrollments = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  if (context.user.role === 'INSTRUCTOR') {
    const allowedSubject = await prisma.subject.findFirst({
      where: {
        id,
        instructor: {
          is: {
            userId: context.user.id
          }
        }
      }
    })

    if (!allowedSubject) {
      return result.withStatus(403, { message: 'You can only view enrollments for your assigned subjects' })
    }
  }

  const subject = await prisma.subject.findUnique({
    where: { id },
    include: {
      instructor: {
        include: {
          user: { select: { name: true, email: true } }
        }
      },
      enrollments: {
        where: activeStudentEnrollmentWhere,
        include: {
          student: {
            include: {
              user: {
                select: {
                  name: true,
                  email: true
                }
              }
            }
          }
        },
        orderBy: {
          student: { rollNumber: 'asc' }
        }
      }
    }
  })

  if (!subject) {
    return result.withStatus(404, { message: 'Subject not found' })
  }

  const departmentAllowed = await ensureCoordinatorDepartmentScope(context, result, subject.department)
  if (context.user.role === 'COORDINATOR' && !departmentAllowed) {
    return
  }

  // Instructors only see who is already in their class; the candidate list
  // of every student in the semester is for those who manage enrollments.
  const students = context.user.role === 'INSTRUCTOR'
    ? subject.enrollments.map((entry) => entry.student)
    : await getEnrollmentTargetStudents(subject)
  const enrollmentSet = new Set(subject.enrollments.map((entry) => entry.studentId))

  const studentOptions = students.map((student) => {
    const matchesSemester = student.semester === subject.semester
    const matchesDepartment = !subject.department || !student.department || student.department === subject.department

    return {
      id: student.id,
      name: student.user.name,
      email: student.user.email,
      rollNumber: student.rollNumber,
      semester: student.semester,
      section: student.section,
      department: student.department,
      enrolled: enrollmentSet.has(student.id),
      suggested: matchesSemester && matchesDepartment
    }
  })

  // Only the fields the roster screen needs: the raw student records also hold
  // guardian contacts, addresses and health details.
  const { instructor } = subject
  result.ok({
    subject: {
      id: subject.id,
      name: subject.name,
      code: subject.code,
      description: subject.description,
      semester: subject.semester,
      department: subject.department,
      instructorId: subject.instructorId,
      instructor: instructor
        ? { id: instructor.id, department: instructor.department, user: { name: instructor.user.name, email: instructor.user.email } }
        : null
    },
    enrollments: subject.enrollments.map((entry) => ({
      id: entry.id,
      studentId: entry.studentId,
      student: {
        id: entry.student.id,
        name: entry.student.user.name,
        email: entry.student.user.email,
        rollNumber: entry.student.rollNumber,
        semester: entry.student.semester,
        section: entry.student.section,
        department: entry.student.department
      }
    })),
    students: studentOptions
  })
}

// ================================
// UPDATE SUBJECT ENROLLMENTS
// ================================
/**
 * Handles update subject enrollments business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const updateSubjectEnrollments = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { studentIds } = context.body

  if (!Array.isArray(studentIds)) {
    return result.withStatus(400, { message: 'studentIds must be an array' })
  }

  const subject = await prisma.subject.findUnique({ where: { id } })
  if (!subject) {
    return result.withStatus(404, { message: 'Subject not found' })
  }

  const departmentAllowed = await ensureCoordinatorDepartmentScope(context, result, subject.department)
  if (context.user.role === 'COORDINATOR' && !departmentAllowed) {
    return
  }

  const uniqueStudentIds = [...new Set(studentIds)]

  // The roster staff set is final for this cohort: a student left off it is
  // recorded as excluded, so later reconciliation does not enroll them again.
  // Who may set it, and which students qualify, are checked inside the same
  // lock that transfers take: a transfer or a change of scope that commits
  // first is seen here, and one that comes later runs after this roster and
  // reconciles it.
  const refusal = await withEnrollmentLock(prisma, async (tx) => {
    const selected = new Set(uniqueStudentIds)
    const current = await tx.subject.findUnique({ where: { id }, select: { semester: true, department: true } })
    if (!current) return { status: 404, message: 'Subject not found' }
    if (context.user.role === 'COORDINATOR' && !(await stillManagesSubject(tx, context, id))) {
      return { status: 403, message: 'You can only manage subjects in your own department' }
    }

    const students = await tx.student.findMany({
      where: {
        id: { in: uniqueStudentIds },
        user: { isActive: true, deletedAt: null },
        // A coordinator may only enroll students from the subject's department.
        ...(context.user.role === 'COORDINATOR' ? { department: current.department } : {})
      },
      select: { id: true }
    })
    if (students.length !== uniqueStudentIds.length) {
      return { status: 400, message: 'One or more selected students were not found in the department of this subject' }
    }

    const previous = await tx.subjectEnrollment.findMany({ where: { subjectId: id }, select: { studentId: true } })
    const cohort = current
      ? await tx.student.findMany({
        where: {
          semester: current.semester,
          isGraduated: false,
          user: { isActive: true, deletedAt: null },
          ...(current.department ? { department: current.department } : {})
        },
        select: { id: true }
      })
      : []
    const excludedIds = [...new Set([
      ...previous.map((entry) => entry.studentId),
      ...cohort.map((student) => student.id)
    ])].filter((studentId) => !selected.has(studentId))

    await tx.subjectEnrollmentExclusion.deleteMany({ where: { subjectId: id } })
    if (excludedIds.length > 0) {
      await tx.subjectEnrollmentExclusion.createMany({
        data: excludedIds.map((studentId) => ({ subjectId: id, studentId })),
        skipDuplicates: true
      })
    }
    await tx.subjectEnrollment.deleteMany({ where: { subjectId: id } })
    await tx.subjectEnrollment.createMany({
      data: uniqueStudentIds.map((studentId) => ({ subjectId: id, studentId })),
      skipDuplicates: true
    })
    return null
  })
  if (refusal) {
    return result.withStatus(refusal.status, { message: refusal.message })
  }

  const enrollmentCount = await prisma.subjectEnrollment.count({
    where: {
      subjectId: id,
      ...activeStudentEnrollmentWhere
    }
  })

  result.ok({
    message: 'Subject enrollments updated successfully!',
    total: enrollmentCount
  })
}

module.exports = {
  createSubject,
  getAllSubjects,
  getSubjectById,
  updateSubject,
  deleteSubject,
  assignInstructor,
  getSubjectEnrollments,
  updateSubjectEnrollments
}


