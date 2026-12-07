const { errorInfo } = require('../utils/errorInfo')
const { createServiceResponder } = require('../utils/serviceResult')
const prisma = require('../utils/prisma')
const {
  WORKSHOP_NOTE,
  enqueueRoutineNotification,
  getRoutineInclude
} = require('../utils/routineNotifications')
const ensureCoordinatorDepartmentScope = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {import('../utils/serviceResult').ServiceResponder} */ result, /** @type {string | null | undefined} */ departmentValue, message = 'You can only manage routines in your own department') => {
  if (context.user.role !== 'COORDINATOR') {
    return null
  }

  const coordinatorDepartments = [context.coordinator?.department].filter((entry) => entry !== null)

  if (coordinatorDepartments.length === 0) {
    result.withStatus(403, { message: 'Coordinator department is not configured yet' })
    return null
  }

  // A routine with no department is shared across departments, so it is
  // outside every coordinator's scope and only admins change it.
  if (!departmentValue || !coordinatorDepartments.includes(departmentValue)) {
    result.withStatus(403, { message })
    return null
  }

  return coordinatorDepartments
}

const applySectionScope = (/** @type {string | null} */ studentSection) => (
  studentSection
    ? [{ section: null }, { section: studentSection }]
    : undefined
)

const applyDepartmentScope = (/** @type {string | null} */ studentDepartment) => (
  studentDepartment
    ? [{ department: null }, { department: '' }, { department: studentDepartment }]
    : [{ department: null }, { department: '' }]
)

const normalizeRoutineClassType = (/** @type {string} */ classType) => (
  (classType === 'LECTURE' || classType === 'TUTORIAL' || classType === 'WORKSHOP') ? classType : 'LECTURE'
)

/** @param {{classType: string, note?: string | null}} input */
const buildRoutineNote = ({ classType, note }) => {
  const normalizedNote = String(note || '').trim()
  if (normalizedNote) {
    return normalizedNote
  }

  return normalizeRoutineClassType(classType) === 'WORKSHOP' ? WORKSHOP_NOTE : null
}

const buildRoutineFilters = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context) => {
  const { dayOfWeek, semester, department, section } = context.query
  /** @type {import("@prisma/client").Prisma.RoutineWhereInput} */
  const filters = {}

  if (typeof dayOfWeek === "string" && dayOfWeek) filters.dayOfWeek = Object.values(require("@prisma/client").DayOfWeek).find(day => day === dayOfWeek)
  if (semester) filters.semester = parseInt(String(semester), 10)
  if (typeof department === "string" && department) filters.department = department
  if (typeof section === "string" && section) filters.section = section

  if (context.user.role === 'INSTRUCTOR') {
    const instructor = await prisma.instructor.findUnique({
      where: { userId: context.user.id }
    })

    filters.instructorId = instructor?.id || '__no_routines__'
  }

  if (context.user.role === 'STUDENT') {
    const student = await prisma.student.findUnique({
      where: { userId: context.user.id }
    })

    if (!student) {
      return { id: '__no_routines__' }
    }

    const studentFilters = { ...filters }
    delete studentFilters.department
    delete studentFilters.semester
    delete studentFilters.section

    return {
      AND: [
        studentFilters,
        { semester: student.semester },
        { OR: applyDepartmentScope(student.department) },
        ...(applySectionScope(student.section) ? [{ OR: applySectionScope(student.section) }] : [])
      ]
    }
  }

  if (context.user.role === 'COORDINATOR') {
    const coordinatorDepartments = [context.coordinator?.department].filter(Boolean)

    if (coordinatorDepartments.length === 0) {
      return { id: '__no_routines__' }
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

/** @param {{subjectId: string, instructorId: string, department?: string | null, semester: number, context: ReturnType<typeof import("../utils/controllerAdapter").buildServiceContext>}} input */
const validateRoutineAcademicScope = async ({ subjectId, instructorId, department, semester, context }) => {
  const subject = await prisma.subject.findUnique({ where: { id: subjectId } })
  if (!subject) return { error: { status: 404, message: 'Subject not found' } }

  const instructor = await prisma.instructor.findUnique({
    where: { id: instructorId },
    select: {
      id: true,
      department: true,
      departmentMemberships: {
        include: {
          department: {
            select: { name: true }
          }
        },
        orderBy: { createdAt: 'asc' }
      }
    }
  })
  if (!instructor) return { error: { status: 404, message: 'Instructor not found' } }

  if (subject.semester !== semester) {
    return { error: { status: 400, message: 'Routine semester must match the selected subject semester.' } }
  }

  const normalizedDepartment = department || null
  const normalizedSubjectDepartment = subject.department || null

  if (context?.user?.role === 'COORDINATOR') {
    const coordinatorDepartments = [context.coordinator?.department].filter(Boolean)

    if (coordinatorDepartments.length === 0) {
      return { error: { status: 403, message: 'Coordinator department is not configured yet' } }
    }

    if (
      !normalizedDepartment ||
      !coordinatorDepartments.includes(normalizedDepartment) ||
      (normalizedSubjectDepartment && !coordinatorDepartments.includes(normalizedSubjectDepartment))
    ) {
      return { error: { status: 403, message: 'You can only manage routines in your own department' } }
    }
  }

  if (normalizedDepartment !== normalizedSubjectDepartment) {
    return { error: { status: 400, message: 'Routine department must match the selected subject department.' } }
  }

  return { subject, instructor }
}

/** @param {{dayOfWeek: import("@prisma/client").DayOfWeek, startTime: string, endTime: string, section?: string | null, room?: string | null, department?: string | null, semester: number, instructorId: string, combinedGroupId?: string | null, excludeId?: string}} input */
const getOverlapFilter = ({ dayOfWeek, startTime, endTime, section, room, department, semester, instructorId, combinedGroupId, excludeId }) => {
  const overlapConditions = [
    { startTime: { lte: startTime }, endTime: { gt: startTime } },
    { startTime: { lt: endTime }, endTime: { gte: endTime } },
    { startTime: { gte: startTime }, endTime: { lte: endTime } }
  ]

  // Entries of the same combined class share a room and an instructor by
  // design, so they are not conflicts. "Not in this group" must include
  // ordinary classes, whose group is NULL: `<>` alone never matches NULL.
  const outsideCombinedGroup = combinedGroupId
    ? [{ OR: [{ combinedGroupId: null }, { combinedGroupId: { not: combinedGroupId } }] }]
    : []

  return {
    dayOfWeek,
    id: excludeId ? { not: excludeId } : undefined,
    OR: [
      room
        ? {
            room,
            AND: [{ OR: overlapConditions }, ...outsideCombinedGroup]
          }
        : null,
      // A class with no section is for every section, so it clashes with any
      // section's class, and a section's class clashes with an all-section one.
      {
        department: department || null,
        semester,
        AND: [
          { OR: overlapConditions },
          ...(section ? [{ OR: [{ section }, { section: null }] }] : [])
        ]
      },
      {
        instructorId,
        AND: [{ OR: overlapConditions }, ...outsideCombinedGroup]
      }
    ].filter(entry => entry !== null)
  }
}

/** @param {{result: import("../utils/serviceResult").ServiceResponder, conflict: import("@prisma/client").Routine, room?: string | null, instructorId: string}} input */
const respondToRoutineConflict = ({ result, conflict, room, instructorId }) => {
  if (room && conflict.room === room) {
    return result.withStatus(400, { message: `Room ${room} is already booked at this time.` })
  }

  if (conflict.instructorId === instructorId) {
    return result.withStatus(400, { message: 'This instructor already has a class at this time.' })
  }

  return result.withStatus(400, { message: 'This time slot is already taken for this semester and section.' })
}

/**
 * Handles create routine business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const createRoutine = async (context, result = createServiceResponder()) => {
  try {
    const { subjectId, instructorId, department, semester, section, dayOfWeek, startTime, endTime, room, combinedGroupId, classType, note } = context.body
    const normalizedClassType = normalizeRoutineClassType(classType)

    const scope = await validateRoutineAcademicScope({ context, subjectId, instructorId, department, semester })
    if (scope.error) {
      return result.withStatus(scope.error.status, { message: scope.error.message })
    }

    const conflict = await prisma.routine.findFirst({
      where: getOverlapFilter({ dayOfWeek, startTime, endTime, section, room, department, semester, instructorId, combinedGroupId })
    })

    if (conflict) {
      return respondToRoutineConflict({ result, conflict, room, instructorId })
    }

    const routine = await prisma.routine.create({
      data: {
        subjectId,
        instructorId,
        department: department || null,
        semester,
        section: section || null,
        dayOfWeek,
        startTime,
        endTime,
        classType: normalizedClassType,
        note: buildRoutineNote({ classType: normalizedClassType, note }),
        room: room || null,
        combinedGroupId: combinedGroupId || null
      },
      include: getRoutineInclude()
    })

    await enqueueRoutineNotification({
      event: 'created',
      routineId: routine.id,
      routine
    })

    result.withStatus(201, { message: 'Routine created successfully!', routine })
  } catch (error) {
    if (errorInfo(error).code === 'P2002') {
      return result.withStatus(400, { message: 'This instructor already has a class at this time.' })
    }

    throw error
  }
}

/**
 * Handles get all routines business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getAllRoutines = async (context, result = createServiceResponder()) => {
    const filters = await buildRoutineFilters(context)

  const routines = await prisma.routine.findMany({
    where: filters,
    include: getRoutineInclude(),
    orderBy: [
      { dayOfWeek: 'asc' },
      { startTime: 'asc' }
    ]
  })

  result.ok({ total: routines.length, routines })
}

/**
 * Handles get routine by id business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getRoutineById = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  // The same visibility as the timetable list: students see their own
  // semester, department and section, instructors their own classes and
  // coordinators their department.
  const routine = await prisma.routine.findFirst({
    where: { AND: [{ id }, await buildRoutineFilters({ ...context, query: {} })] },
    include: getRoutineInclude()
  })
  if (!routine) return result.withStatus(404, { message: 'Routine not found' })

  result.ok({ routine })
}

/**
 * Handles update routine business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const updateRoutine = async (context, result = createServiceResponder()) => {
  try {
    const { id } = context.params
    const { subjectId, instructorId, department, semester, section, dayOfWeek, startTime, endTime, room, combinedGroupId, classType, note } = context.body
    const normalizedClassType = normalizeRoutineClassType(classType)

    const routine = await prisma.routine.findUnique({
      where: { id },
      include: getRoutineInclude()
    })
    if (!routine) return result.withStatus(404, { message: 'Routine not found' })

    const departmentAllowed = await ensureCoordinatorDepartmentScope(context, result, routine.department)
    if (context.user.role === 'COORDINATOR' && !departmentAllowed) {
      return
    }

    const scope = await validateRoutineAcademicScope({ context, subjectId, instructorId, department, semester })
    if (scope.error) {
      return result.withStatus(scope.error.status, { message: scope.error.message })
    }

    const conflict = await prisma.routine.findFirst({
      where: getOverlapFilter({ dayOfWeek, startTime, endTime, section, room, department, semester, instructorId, combinedGroupId, excludeId: id })
    })

    if (conflict) {
      return respondToRoutineConflict({ result, conflict, room, instructorId })
    }

    const updated = await prisma.routine.update({
      where: { id },
      data: {
        subjectId,
        instructorId,
        department: department || null,
        semester,
        section: section || null,
        dayOfWeek,
        startTime,
        endTime,
        classType: normalizedClassType,
        note: buildRoutineNote({ classType: normalizedClassType, note }),
        room: room || null,
        combinedGroupId: combinedGroupId || null
      },
      include: getRoutineInclude()
    })

    if (routine.subjectId !== updated.subjectId) {
      await Promise.all([
        enqueueRoutineNotification({
          event: 'deleted',
          routineId: routine.id,
          routine
        }),
        enqueueRoutineNotification({
          event: 'created',
          routineId: updated.id,
          routine: updated
        })
      ])
    } else {
      await enqueueRoutineNotification({
        event: 'updated',
        routineId: updated.id,
        routine: updated
      })
    }

    result.ok({ message: 'Routine updated successfully!', routine: updated })
  } catch (error) {
    if (errorInfo(error).code === 'P2002') {
      return result.withStatus(400, { message: 'This instructor already has a class at this time.' })
    }

    throw error
  }
}

/**
 * Handles delete routine business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const deleteRoutine = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const routine = await prisma.routine.findUnique({
    where: { id },
    include: getRoutineInclude()
  })
  if (!routine) return result.withStatus(404, { message: 'Routine not found' })

  const departmentAllowed = await ensureCoordinatorDepartmentScope(context, result, routine.department)
  if (context.user.role === 'COORDINATOR' && !departmentAllowed) {
    return
  }

  await prisma.routine.delete({ where: { id } })

  await enqueueRoutineNotification({
    event: 'deleted',
    routineId: routine.id,
    routine
  })

  result.ok({ message: 'Routine deleted successfully!' })
}

module.exports = { createRoutine, getAllRoutines, getRoutineById, updateRoutine, deleteRoutine, getOverlapFilter }
