const crypto = require('crypto')
/** @typedef {import('@prisma/client').Routine & {subject?: {name: string, code: string}}} RoutineSnapshot */
/** @typedef {{userId: string, role: string}} RoutineRecipient */
/** @typedef {{event: string, routineId?: string, routine?: RoutineSnapshot, revision?: string, recipients?: RoutineRecipient[]}} RoutineJob */
const prisma = require('./prisma')
const { createNotifications } = require('./notifications')
const { inferRoutineLink } = require('./notificationLinks')
const {
  ROUTINE_NOTIFICATION_JOB,
  notificationQueue
} = require('../jobs/notificationQueue')

const WORKSHOP_NOTE = 'Laptop is compulsory for workshop.'

const getRoutineInclude = () => ({
  subject: {
    select: {
      id: true,
      name: true,
      code: true,
      semester: true,
      department: true
    }
  },
  instructor: {
    include: {
      user: {
        select: { name: true }
      }
    }
  }
})

/** @param {{department: string | null, semester: number, section: string | null, instructorId: string}} options */
const getRoutineNotificationRecipients = async ({ department, semester, section, instructorId }) => {
  const [students, instructor, coordinators] = await Promise.all([
    prisma.student?.findMany
      ? prisma.student.findMany({
          where: {
            semester,
            ...(department ? { department } : {}),
            ...(section ? { section } : {}),
            user: {
              isActive: true
            }
          },
          select: {
            userId: true
          }
        })
      : Promise.resolve([]),
    prisma.instructor?.findUnique
      ? prisma.instructor.findUnique({
          where: { id: instructorId },
          select: { userId: true }
        })
      : Promise.resolve(null),
    department && prisma.coordinator?.findMany
      ? prisma.coordinator.findMany({
          where: {
            department,
            user: {
              isActive: true
            }
          },
          select: { userId: true }
        })
      : Promise.resolve([])
  ])

  return [
    ...students.map((student) => ({ userId: student.userId, role: 'STUDENT' })),
    ...coordinators.map((coordinator) => ({ userId: coordinator.userId, role: 'COORDINATOR' })),
    instructor?.userId ? { userId: instructor.userId, role: 'INSTRUCTOR' } : null
  ].filter((recipient) => recipient !== null)
}

/** @param {{department: string | null, semester: number, section: string | null}} scope */
const getRoutineAudienceLabel = ({ department, semester, section }) => {
  const scope = section ? `Section ${section}` : 'All Sections'
  return `${department || 'General'} • Semester ${semester} • ${scope}`
}

/** @param {{recipients: {userId: string, role: string}[], routine: RoutineSnapshot, event: string, title: string, message: string, dedupeKeyFactory: (userId: string) => string}} options */
const notifyRoutineRecipients = async ({ recipients, routine, event, title, message, dedupeKeyFactory }) => {
  if (!recipients.length) {
    return { count: 0 }
  }

  const recipientsByLink = recipients.reduce((acc, recipient) => {
    const link = inferRoutineLink(recipient.role)
    if (!acc.has(link)) {
      acc.set(link, [])
    }
    acc.get(link).push(recipient.userId)
    return acc
  }, new Map())

  const results = await Promise.all([...recipientsByLink.entries()].map(([link, userIds]) => createNotifications({
    userIds,
    type: 'ROUTINE_UPDATED',
    title,
    message,
    link,
    metadata: {
      event,
      routineId: routine.id,
      subjectId: routine.subjectId,
      department: routine.department || null,
      semester: routine.semester,
      section: routine.section || null,
      dayOfWeek: routine.dayOfWeek,
      startTime: routine.startTime,
      endTime: routine.endTime,
      classType: routine.classType || 'LECTURE',
      // A removal does not repeat the class's note.
      note: event === 'ROUTINE_DELETED' ? null : routine.note || null
    },
    dedupeKeyFactory
  })))

  return {
    count: results.reduce((total, item) => total + (item?.count || 0), 0),
    results
  }
}

const notifyRoutineCreated = async (/** @type {RoutineSnapshot} */ routine, /** @type {string} */ revision) => {
  const recipients = await getRoutineNotificationRecipients({
    department: routine.department,
    semester: routine.semester,
    section: routine.section,
    instructorId: routine.instructorId
  })

  return notifyRoutineRecipients({
    recipients,
    routine,
    event: 'ROUTINE_CREATED',
    title: 'Subject added to routine',
    message: `${routine.subject?.name || 'A subject'} (${routine.subject?.code || 'N/A'}) ${routine.classType === 'WORKSHOP' ? 'workshop' : 'class'} was added on ${routine.dayOfWeek} ${routine.startTime}-${routine.endTime} for ${getRoutineAudienceLabel(routine)}.${routine.note ? ` ${routine.note}` : ''}`,
    dedupeKeyFactory: (/** @type {string} */ userId) => `routine-created:${routine.combinedGroupId || routine.id}:${revision}:${userId}`
  })
}

const notifyRoutineDeleted = async (/** @type {RoutineSnapshot} */ routine, /** @type {string} */ revision, /** @type {RoutineRecipient[] | undefined} */ savedRecipients) => {
  // Those who had the class when it was removed, saved with the job: someone
  // who joined that cohort later never had it and is not told about it.
  const recipients = savedRecipients || await getRoutineNotificationRecipients({
    department: routine.department,
    semester: routine.semester,
    section: routine.section,
    instructorId: routine.instructorId
  })

  return notifyRoutineRecipients({
    recipients,
    routine,
    event: 'ROUTINE_DELETED',
    title: 'Subject removed from routine',
    message: `${routine.subject?.name || 'A subject'} (${routine.subject?.code || 'N/A'}) was removed from ${routine.dayOfWeek} ${routine.startTime}-${routine.endTime} for ${getRoutineAudienceLabel(routine)}.`,
    dedupeKeyFactory: (/** @type {string} */ userId) => `routine-deleted:${routine.id}:${revision}:${userId}`
  })
}

const notifyRoutineUpdated = async (/** @type {RoutineSnapshot} */ routine, /** @type {string} */ revision) => {
  const recipients = await getRoutineNotificationRecipients({
    department: routine.department,
    semester: routine.semester,
    section: routine.section,
    instructorId: routine.instructorId
  })

  return notifyRoutineRecipients({
    recipients,
    routine,
    event: 'ROUTINE_UPDATED',
    title: 'Routine updated',
    message: `${routine.subject?.name || 'A subject'} (${routine.subject?.code || 'N/A'}) is now scheduled as ${String(routine.classType || 'LECTURE').toLowerCase()} on ${routine.dayOfWeek} ${routine.startTime}-${routine.endTime} for ${getRoutineAudienceLabel(routine)}.${routine.note ? ` ${routine.note}` : ''}`,
    dedupeKeyFactory: (/** @type {string} */ userId) => `routine-updated:${routine.id}:${revision}:${userId}`
  })
}

const loadCurrentRoutine = async (/** @type {string | undefined} */ routineId) => {
  if (!routineId || !prisma.routine?.findUnique) {
    return null
  }

  return prisma.routine.findUnique({
    where: { id: routineId },
    include: getRoutineInclude()
  })
}

// What an announcement tells its recipients, and who they are.
const ANNOUNCED_FIELDS = /** @type {const} */ (['subjectId', 'instructorId', 'department', 'semester', 'section', 'dayOfWeek', 'startTime', 'endTime', 'classType', 'note'])

/** Whether the class is still as the change being announced left it. @param {Record<string, any>} snapshot @param {Record<string, any>} current */
const isStillAsAnnounced = (snapshot, current) => ANNOUNCED_FIELDS.every((field) => (snapshot[field] ?? null) === (current[field] ?? null))

/** @param {RoutineJob} options */
const processRoutineNotificationJob = async ({ event, routineId, routine, revision, recipients }) => {
  // Jobs queued before revisions existed carry none; give them a fixed one.
  const changeRevision = revision || 'initial'

  if (event === 'deleted') {
    const removed = routine || await loadCurrentRoutine(routineId)
    return removed ? notifyRoutineDeleted(removed, changeRevision, recipients) : { count: 0 }
  }

  if (event !== 'created' && event !== 'updated') {
    throw new Error(`Unknown routine notification event: ${event}`)
  }

  // An addition or change is announced from the class as it is now, and
  // only while it is still as that change left it. A class moved or removed
  // after the job was queued has a newer job of its own; delivering this one
  // would tell today's cohort about a class or note that no longer applies.
  const current = await loadCurrentRoutine(routineId || routine?.id)
  if (!current || (routine && !isStillAsAnnounced(routine, current))) {
    return { count: 0 }
  }

  return event === 'created'
    ? notifyRoutineCreated(current, changeRevision)
    : notifyRoutineUpdated(current, changeRevision)
}

/** @param {RoutineJob} options */
const enqueueRoutineNotification = async ({ event, routineId, routine, revision = crypto.randomUUID() }) => {
  // A removal goes to those who had the class when it was removed, so they
  // are found now rather than when the job runs.
  const recipients = event === 'deleted' && routine
    ? await getRoutineNotificationRecipients({
      department: routine.department,
      semester: routine.semester,
      section: routine.section,
      instructorId: routine.instructorId
    })
    : undefined
  // Each change gets its own revision, carried in the job so a retry keeps
  // it. The job ID and every recipient's dedupe key include it, so moving a
  // routine again (or back) is announced again instead of being taken for
  // an earlier change, while a retried job still cannot notify twice.
  const job = await notificationQueue.add(ROUTINE_NOTIFICATION_JOB, {
    event,
    routineId,
    routine,
    revision,
    recipients
  }, {
    jobId: routineId ? `routine-${event}-${routineId}-${revision}` : undefined
  })

  if (job) {
    return {
      queued: true,
      jobId: job.id
    }
  }

  const result = await processRoutineNotificationJob({ event, routineId, routine, revision, recipients })
  return {
    queued: false,
    jobId: null,
    ...result
  }
}

module.exports = {
  WORKSHOP_NOTE,
  enqueueRoutineNotification,
  getRoutineInclude,
  processRoutineNotificationJob
}
