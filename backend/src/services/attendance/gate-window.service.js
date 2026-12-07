const prisma = require('../../utils/prisma')
const {
  getDayRange,
  getCurrentDayName,
  buildDateWithTime
} = require('./time.helpers')

const normalizeSemesterList = (/** @type {(number | string)[]} */ semesters = []) => (
  [...new Set(
    semesters
      .map((value) => parseInt(String(value), 10))
      .filter((value) => Number.isInteger(value) && value >= 1 && value <= 12)
  )].sort((left, right) => left - right)
)

const getDepartmentScope = (/** @type {string | null} */ department) => (
  department
    ? [{ department: null }, { department: '' }, { department }]
    : [{ department: null }, { department: '' }]
)

const hasPrismaDelegateMethod = (/** @type {unknown} */ delegate, /** @type {string} */ methodName) => (
  Boolean(delegate && typeof delegate === 'object' && typeof Reflect.get(delegate, methodName) === 'function')
)

const hasAbsenceTicketDelegate = () => hasPrismaDelegateMethod(prisma.absenceTicket, 'findMany')
const hasAttendanceHolidayDelegate = () => hasPrismaDelegateMethod(prisma.attendanceHoliday, 'findFirst')

const respondAttendanceTicketUnavailable = (/** @type {import('../../utils/serviceResult').ServiceResponder} */ result) => (
  result.withStatus(503, {
    message: 'Attendance tickets are not available yet. Run the latest Prisma generate and migrations for this feature.'
  })
)

const getGateWindowRange = (/** @type {Date} */ baseDate, /** @type {Pick<import('@prisma/client').GateScanWindow, 'startTime' | 'endTime'>} */ gateWindow) => ({
  startsAt: buildDateWithTime(baseDate, gateWindow.startTime),
  endsAt: buildDateWithTime(baseDate, gateWindow.endTime)
})

const rangesOverlap = (/** @type {number | Date} */ leftStart, /** @type {number | Date} */ leftEnd, /** @type {number | Date} */ rightStart, /** @type {number | Date} */ rightEnd) => (
  Number(leftStart) < Number(rightEnd) && Number(leftEnd) > Number(rightStart)
)

const getHolidayForDate = async (referenceDate = new Date()) => {
  if (!hasAttendanceHolidayDelegate()) {
    return null
  }

  const dayRange = getDayRange(referenceDate)
  if (!dayRange) throw new Error("Invalid attendance date")
  return prisma.attendanceHoliday.findFirst({
    where: {
      date: dayRange.start,
      isActive: true
    }
  })
}

/**
 * The windows of one campus day, placed on that date, with those open at
 * `referenceDate`, the next to open and each semester's last closing time.
 * @template {Pick<import('@prisma/client').GateScanWindow, 'startTime' | 'endTime' | 'allowedSemesters'>} W
 * @param {Date} referenceDate
 * @param {{ start: Date, end: Date }} dayRange
 * @param {import("@prisma/client").DayOfWeek} dayOfWeek
 * @param {any} holiday
 * @param {W[]} windows
 */
const buildGateDay = (referenceDate, dayRange, dayOfWeek, holiday, windows) => {
  const enrichedWindows = windows.map((window) => {
    const range = getGateWindowRange(dayRange.start, window)
    return {
      ...window,
      allowedSemesters: normalizeSemesterList(window.allowedSemesters),
      startsAt: range.startsAt,
      endsAt: range.endsAt
    }
  })

  /**
   * @type {typeof enrichedWindows}
   */
  const active = []
  /** @type {(typeof enrichedWindows)[number] | null} */
  let nextWindow = null
  const semesterCutoffMap = new Map()

  for (const window of enrichedWindows) {
    window.allowedSemesters.forEach((semester) => {
      const currentCutoff = semesterCutoffMap.get(semester)
      if (!currentCutoff || window.endsAt > currentCutoff) {
        semesterCutoffMap.set(semester, window.endsAt)
      }
    })

    if (referenceDate >= window.startsAt && referenceDate <= window.endsAt) {
      active.push(window)
      continue
    }

    if (referenceDate < window.startsAt) {
      if (!nextWindow || window.startsAt < nextWindow.startsAt) {
        nextWindow = window
      }
    }
  }

  return {
    dayRange,
    dayOfWeek,
    holiday,
    windows: enrichedWindows,
    active,
    nextWindow,
    semesterCutoffMap
  }
}

const getDailyGateWindows = async (referenceDate = new Date()) => {
  const dayRange = getDayRange(referenceDate)
  if (!dayRange) throw new Error("Invalid attendance date")
  const dayOfWeek = getCurrentDayName(dayRange.start)
  const holiday = await getHolidayForDate(dayRange.start)

  const windows = await prisma.gateScanWindow.findMany({
    where: {
      dayOfWeek,
      isActive: true
    },
    orderBy: { startTime: 'asc' }
  })

  return buildGateDay(referenceDate, dayRange, dayOfWeek, holiday, windows)
}

/**
 * Versions replaced at or after `asOf`. `asOf` is the next campus midnight,
 * so a change made exactly then is already the next day's: the version it
 * replaced is still the day's own value.
 * @param {Date} asOf
 */
const replacedFrom = (asOf) => ({ replacedAt: { gte: asOf } })

/**
 * Versions of one record in the order they were written: by the time of the
 * edit, then by the sequence every version row takes, for edits made at the
 * same moment.
 * @type {import('@prisma/client').Prisma.StudentCohortVersionOrderByWithRelationInput[]}
 */
const VERSION_ORDER = [{ replacedAt: 'asc' }, { seq: 'asc' }]

/**
 * Runs `work` on one consistent snapshot of the database. The current rows
 * and the versions their triggers write are then read as of the same
 * moment: an edit that commits between two reads is either wholly seen
 * (its new row and the version it wrote) or not at all.
 * @template T
 * @param {(db: import('@prisma/client').Prisma.TransactionClient) => Promise<T>} work
 * @returns {Promise<T>}
 */
const readAsOfSnapshot = (work) => prisma.$transaction(work, {
  isolationLevel: 'RepeatableRead',
  maxWait: 10_000,
  timeout: 60_000
})

/** The first version of each record replaced after the day holds its values on that day. @template {Record<string, any>} T @param {T[]} versions @param {keyof T} key */
const earliestByKey = (versions, key) => {
  /** @type {Map<string, T>} */
  const earliest = new Map()
  for (const version of versions) {
    if (!earliest.has(version[key])) earliest.set(version[key], version)
  }
  return earliest
}

/**
 * The gate windows and holiday of the campus day holding `referenceDate`, as
 * they stood at the end of that day.
 *
 * For today this is the current records. For an earlier day, windows and
 * holidays changed or deleted since then are taken back to their earlier
 * values from the version tables, and those created after the day are left
 * out. So disabling or deleting a window, or adding a holiday, while
 * absences were not being settled does not decide an earlier day.
 * @param {Date} referenceDate
 * @param {import('@prisma/client').Prisma.TransactionClient} [db] the client to read with: pass a snapshot transaction (readAsOfSnapshot)
 */
const getGateDayAsOf = async (referenceDate, db = prisma) => {
  const dayRange = getDayRange(referenceDate)
  if (!dayRange) throw new Error("Invalid attendance date")
  const dayOfWeek = getCurrentDayName(dayRange.start)
  const asOf = dayRange.end
  const replacedAfter = replacedFrom(asOf)
  const withHolidays = hasPrismaDelegateMethod(db.attendanceHoliday, 'findMany')

  const [windowVersions, holidayVersions] = await Promise.all([
    db.gateScanWindowVersion.findMany({ where: replacedAfter, orderBy: VERSION_ORDER }),
    withHolidays ? db.attendanceHolidayVersion.findMany({ where: replacedAfter, orderBy: VERSION_ORDER }) : []
  ])
  const windowAt = earliestByKey(windowVersions, 'windowId')
  const holidayAt = earliestByKey(holidayVersions, 'holidayId')

  const [currentWindows, currentHolidays] = await Promise.all([
    db.gateScanWindow.findMany({
      where: { OR: [{ dayOfWeek, createdAt: { lt: asOf } }, { id: { in: [...windowAt.keys()] } }] }
    }),
    withHolidays
      ? db.attendanceHoliday.findMany({
        where: { OR: [{ date: dayRange.start }, { id: { in: [...holidayAt.keys()] } }] }
      })
      : []
  ])

  /** @param {any[]} current @param {Map<string, any>} versions */
  const stateAsOf = (current, versions) => {
    const states = new Map(current.map((record) => [record.id, record]))
    // A record deleted since the day still counts for it.
    for (const [id, version] of versions) states.set(id, { ...states.get(id), ...version, id })
    return [...states.values()].filter((record) => record.createdAt < asOf && record.isActive)
  }

  const windows = stateAsOf(currentWindows, windowAt)
    .filter((window) => window.dayOfWeek === dayOfWeek)
    .sort((a, b) => a.startTime.localeCompare(b.startTime))
  const holiday = stateAsOf(currentHolidays, holidayAt)
    .find((record) => new Date(record.date).getTime() === dayRange.start.getTime()) || null

  return buildGateDay(referenceDate, dayRange, dayOfWeek, holiday, windows)
}

/** @template {{subjectId: string}} T @param {T[]} routines */
const dedupeRoutinesBySubject = (routines) => {
  const routineMap = new Map(/** @type {[string, T][]} */ ([]))

  routines.forEach((routine) => {
    if (!routineMap.has(routine.subjectId)) {
      routineMap.set(routine.subjectId, routine)
    }
  })

  return [...routineMap.values()]
}

/** @param {{studentId: string, dayOfWeek: import("@prisma/client").DayOfWeek}} options */
const getStudentScheduledRoutinesForDay = async ({ studentId, dayOfWeek }) => {
  const student = await prisma.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      semester: true,
      section: true,
      department: true,
      isGraduated: true
    }
  })

  // Graduates keep their enrollments as a record, but attend nothing new.
  if (!student || student.isGraduated) {
    return []
  }

  const routines = await prisma.routine.findMany({
    where: {
      dayOfWeek,
      semester: student.semester,
      AND: [
        { OR: getDepartmentScope(student.department) },
        {
          OR: student.section
            ? [{ section: null }, { section: student.section }]
            : [{ section: null }, { section: '' }]
        }
      ],
      subject: {
        enrollments: {
          some: {
            studentId
          }
        }
      }
    },
    include: {
      subject: {
        select: {
          id: true,
          name: true,
          code: true,
          semester: true,
          department: true
        }
      }
    },
    orderBy: { startTime: 'asc' }
  })

  return dedupeRoutinesBySubject(routines)
}

/** @template {import("@prisma/client").Routine} T @param {{routines: T[], baseDate: Date, semester: number, windows: {allowedSemesters: number[], startsAt: Date, endsAt: Date}[]}} options */
const filterRoutinesForSemesterWindows = ({ routines, baseDate, semester, windows }) => {
  if (!windows.length) {
    return []
  }

  return routines.filter((routine) => {
    const routineStart = buildDateWithTime(baseDate, routine.startTime)
    const routineEnd = buildDateWithTime(baseDate, routine.endTime)

    return windows.some((window) => (
      window.allowedSemesters.includes(semester) &&
      rangesOverlap(routineStart, routineEnd, window.startsAt, window.endsAt)
    ))
  })
}

const getEligibleGateAttendanceForStudent = async (/** @type {Pick<import("@prisma/client").Student, "id" | "semester">} */ student, referenceDate = new Date()) => {
  const gateDay = await getDailyGateWindows(referenceDate)

  if (gateDay.holiday) {
    return { error: { status: 400, message: `Today is marked as a holiday: ${gateDay.holiday.title}` } }
  }

  const eligibleWindows = gateDay.active.filter((window) => window.allowedSemesters.includes(student.semester))

  if (!eligibleWindows.length) {
    return { error: { status: 400, message: 'There is no active Student QR time slot for this student right now.' } }
  }

  const studentDayRoutines = await getStudentScheduledRoutinesForDay({
    studentId: student.id,
    dayOfWeek: gateDay.dayOfWeek
  })

  if (!studentDayRoutines.length) {
    return { error: { status: 400, message: 'This student has no scheduled subject today.' } }
  }

  return { gateDay, eligibleWindows, routines: studentDayRoutines }
}

/**
 * The students, timetable and enrollments as they stood at `asOf`, the end of
 * the campus day being settled.
 *
 * For today this is simply the current records. For an earlier day, records
 * changed or removed since then are taken back to their earlier values, which
 * database triggers keep in the version tables: a student's cohort and
 * account status, a class's time, subject, instructor and audience, and
 * enrollments that have since been removed. Records created after the day
 * are left out. So a later transfer, timetable edit or roster change neither
 * adds nor loses an absence for a day that was already over.
 * @param {Date} asOf
 * @param {import("@prisma/client").DayOfWeek} dayOfWeek
 * @param {import('@prisma/client').Prisma.TransactionClient} [db] the client to read with: pass a snapshot transaction (readAsOfSnapshot)
 */
const loadAbsenceInputsAsOf = async (asOf, dayOfWeek, db = prisma) => {
  const replacedAfter = replacedFrom(asOf)
  const [cohortVersions, statusVersions, routineVersions] = await Promise.all([
    db.studentCohortVersion.findMany({ where: replacedAfter, orderBy: VERSION_ORDER }),
    db.userStatusVersion.findMany({ where: replacedAfter, orderBy: VERSION_ORDER }),
    db.routineVersion.findMany({ where: replacedAfter, orderBy: VERSION_ORDER })
  ])
  // The first version replaced after the day holds the values of that day.
  const cohortAt = earliestByKey(cohortVersions, 'studentId')
  const statusAt = earliestByKey(statusVersions, 'userId')
  const routineAt = earliestByKey(routineVersions, 'routineId')

  const currentStudents = await db.student.findMany({
    where: {
      OR: [
        { isGraduated: false, user: { isActive: true, deletedAt: null } },
        { id: { in: [...cohortAt.keys()] } },
        { userId: { in: [...statusAt.keys()] } }
      ]
    },
    select: {
      id: true,
      userId: true,
      semester: true,
      department: true,
      section: true,
      isGraduated: true,
      user: { select: { isActive: true, deletedAt: true } }
    }
  })
  // Graduates are no longer on any timetable, so they collect no absences.
  const students = currentStudents
    .map((student) => {
      const cohort = cohortAt.get(student.id) || student
      const status = statusAt.get(student.userId) || student.user
      return {
        id: student.id,
        semester: cohort.semester,
        department: cohort.department,
        section: cohort.section,
        included: !cohort.isGraduated && status.isActive && !status.deletedAt
      }
    })
    .filter((student) => student.included)

  const currentRoutines = await db.routine.findMany({
    where: {
      OR: [
        { dayOfWeek, createdAt: { lt: asOf } },
        { id: { in: [...routineAt.keys()] } }
      ]
    },
    select: {
      id: true, subjectId: true, instructorId: true, department: true, semester: true,
      section: true, dayOfWeek: true, startTime: true, createdAt: true
    }
  })
  const routineStates = new Map(currentRoutines.map((routine) => [routine.id, routine]))
  for (const [routineId, version] of routineAt) {
    // A class deleted since the day still counts for it.
    routineStates.set(routineId, { ...version, id: routineId })
  }
  const candidateRoutines = [...routineStates.values()]
    .filter((routine) => routine.dayOfWeek === dayOfWeek && routine.createdAt < asOf)

  // A class whose subject or instructor has since been deleted cannot hold
  // an attendance record any more.
  const [liveSubjects, liveInstructors] = await Promise.all([
    db.subject.findMany({ where: { id: { in: [...new Set(candidateRoutines.map((routine) => routine.subjectId))] } }, select: { id: true } }),
    db.instructor.findMany({ where: { id: { in: [...new Set(candidateRoutines.map((routine) => routine.instructorId))] } }, select: { id: true } })
  ])
  const liveSubjectIds = new Set(liveSubjects.map((subject) => subject.id))
  const liveInstructorIds = new Set(liveInstructors.map((instructor) => instructor.id))
  const routines = candidateRoutines
    .filter((routine) => liveSubjectIds.has(routine.subjectId) && liveInstructorIds.has(routine.instructorId))
    .sort((a, b) => a.startTime.localeCompare(b.startTime))

  const subjectIds = [...new Set(routines.map((routine) => routine.subjectId))]
  const [enrollments, removals] = await Promise.all([
    db.subjectEnrollment.findMany({
      where: { subjectId: { in: subjectIds }, createdAt: { lt: asOf } },
      select: { subjectId: true, studentId: true }
    }),
    db.subjectEnrollmentRemoval.findMany({
      where: { subjectId: { in: subjectIds }, createdAt: { lt: asOf }, removedAt: { gte: asOf } },
      select: { subjectId: true, studentId: true }
    })
  ])
  /** @type {Map<string, Set<string>>} */
  const enrollmentsBySubject = new Map()
  for (const { subjectId, studentId } of [...enrollments, ...removals]) {
    if (!enrollmentsBySubject.has(subjectId)) enrollmentsBySubject.set(subjectId, new Set())
    enrollmentsBySubject.get(subjectId)?.add(studentId)
  }

  return { students, routines, enrollmentsBySubject }
}

const syncClosedRoutineAbsences = async (referenceDate = new Date()) => {
  // The day's windows, holiday and roster as they stood then, all read from
  // one snapshot.
  const { gateDay, inputs } = await readAsOfSnapshot(async (db) => {
    const day = await getGateDayAsOf(referenceDate, db)
    if (day.holiday || !day.windows.length) return { gateDay: day, inputs: null }
    return { gateDay: day, inputs: await loadAbsenceInputsAsOf(day.dayRange.end, day.dayOfWeek, db) }
  })

  if (!inputs) {
    return
  }

  const { students, routines, enrollmentsBySubject } = inputs
  if (!students.length || !routines.length) {
    return
  }

  const subjectIds = [...new Set(routines.map((routine) => routine.subjectId))]
  const existingAttendance = await prisma.attendance.findMany({
    where: {
      subjectId: { in: subjectIds },
      date: { gte: gateDay.dayRange.start, lt: gateDay.dayRange.end }
    },
    select: {
      studentId: true,
      subjectId: true
    }
  })

  const existingKeys = new Set(existingAttendance.map((record) => `${record.studentId}:${record.subjectId}`))
  /** @type {import("@prisma/client").Prisma.AttendanceCreateManyInput[]} */
  const absencesToCreate = []

  students.forEach((student) => {
    // A scan in any of the day's windows marks the student present, so absence
    // is only certain once the last window for their semester has closed.
    const finalCutoff = gateDay.semesterCutoffMap.get(student.semester)
    if (!finalCutoff || referenceDate <= finalCutoff) {
      return
    }

    const semesterRoutines = routines.filter((routine) => (
      enrollmentsBySubject.get(routine.subjectId)?.has(student.id) &&
      routine.semester === student.semester &&
      (!routine.department || routine.department === student.department) &&
      (!routine.section || routine.section === student.section)
    ))

    semesterRoutines.forEach((routine) => {
      const key = `${student.id}:${routine.subjectId}`
      if (existingKeys.has(key)) {
        return
      }

      existingKeys.add(key)
      absencesToCreate.push({
        studentId: student.id,
        subjectId: routine.subjectId,
        instructorId: routine.instructorId,
        status: 'ABSENT',
        date: gateDay.dayRange.start
      })
    })
  })

  if (absencesToCreate.length > 0) {
    await prisma.attendance.createMany({
      data: absencesToCreate,
      skipDuplicates: true
    })
  }
}

module.exports = {
  normalizeSemesterList,
  hasAbsenceTicketDelegate,
  respondAttendanceTicketUnavailable,
  getDailyGateWindows,
  getGateDayAsOf,
  getStudentScheduledRoutinesForDay,
  filterRoutinesForSemesterWindows,
  getEligibleGateAttendanceForStudent,
  syncClosedRoutineAbsences
}
