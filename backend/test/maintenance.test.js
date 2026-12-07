const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')

const resolveFromTest = (...segments) => path.resolve(__dirname, '..', ...segments)

const loadWithMocks = (targetPath, mocks) => {
  const modulePath = path.resolve(targetPath)
  const localRequire = createRequire(modulePath)
  const touched = []

  for (const [request, mockExports] of Object.entries(mocks)) {
    const resolved = localRequire.resolve(request)
    touched.push({
      resolved,
      previous: require.cache[resolved]
    })
    require.cache[resolved] = {
      id: resolved,
      filename: resolved,
      loaded: true,
      exports: mockExports
    }
  }

  delete require.cache[modulePath]

  try {
    return require(modulePath)
  } finally {
    delete require.cache[modulePath]
    touched.forEach(({ resolved, previous }) => {
      if (previous) {
        require.cache[resolved] = previous
      } else {
        delete require.cache[resolved]
      }
    })
  }
}

test('scheduleMaintenance runs closed-routine absence sync on startup', async () => {
  let syncCalls = 0

  const { scheduleMaintenance } = loadWithMocks(resolveFromTest('src', 'utils', 'maintenance.js'), {
    './logger': {
      info: () => {},
      warn: () => {},
      error: () => {}
    },
    '../jobs/cleanupTokens': {
      startTokenCleanupJob: () => ({
        stop: () => {}
      })
    },
    './notifications': {
      createNotifications: async () => {}
    },
    '../controllers/attendance/shared': {
      syncClosedRoutineAbsences: async () => {
        syncCalls += 1
      }
    }
  })

  const maintenance = scheduleMaintenance({
    auditLog: {
      deleteMany: async () => ({ count: 0 })
    },
    assignment: {
      findMany: async () => []
    }
  })

  await new Promise((resolve) => setTimeout(resolve, 0))
  maintenance.stop()

  // Yesterday is settled again first, then today.
  assert.equal(syncCalls, 2)
})

const loadAbsenceCatchUp = () => {
  const references = []
  const { runClosedRoutineAbsenceSync } = loadWithMocks(resolveFromTest('src', 'utils', 'maintenance.js'), {
    './logger': { info: () => {}, warn: () => {}, error: () => {} },
    '../controllers/attendance/shared': {
      syncClosedRoutineAbsences: async (referenceDate) => { references.push(referenceDate) }
    }
  })
  return { runClosedRoutineAbsenceSync, references }
}

test('a campus day missed during an outage is settled when the job runs again', async () => {
  const previousTimezone = process.env.ATTENDANCE_TIMEZONE
  process.env.ATTENDANCE_TIMEZONE = 'Asia/Kathmandu'
  try {
    const { runClosedRoutineAbsenceSync, references } = loadAbsenceCatchUp()
    // 3 December was settled; the job then could not run until 6 December.
    const state = { settledThrough: new Date('2026-12-02T18:15:00.000Z') }

    await runClosedRoutineAbsenceSync(state, new Date('2026-12-06T04:00:00.000Z'))

    const days = references.map((date) => date.toISOString())
    assert.deepEqual(days, [
      '2026-12-04T18:14:59.999Z', // end of 4 December, Kathmandu time
      '2026-12-05T18:14:59.999Z', // end of 5 December
      '2026-12-06T04:00:00.000Z' // today so far
    ])
    assert.equal(state.settledThrough.toISOString(), '2026-12-04T18:15:00.000Z')
  } finally {
    if (previousTimezone === undefined) delete process.env.ATTENDANCE_TIMEZONE
    else process.env.ATTENDANCE_TIMEZONE = previousTimezone
  }
})

test('a failed day stays unsettled and is retried on the next run', async () => {
  const previousTimezone = process.env.ATTENDANCE_TIMEZONE
  process.env.ATTENDANCE_TIMEZONE = 'Asia/Kathmandu'
  try {
    let fail = true
    const { runClosedRoutineAbsenceSync } = loadWithMocks(resolveFromTest('src', 'utils', 'maintenance.js'), {
      './logger': { info: () => {}, warn: () => {}, error: () => {} },
      '../controllers/attendance/shared': {
        syncClosedRoutineAbsences: async () => { if (fail) throw new Error('database unavailable') }
      }
    })
    // 3 December is settled; 4 December is not.
    const state = { settledThrough: new Date('2026-12-02T18:15:00.000Z') }

    await assert.rejects(runClosedRoutineAbsenceSync(state, new Date('2026-12-05T04:00:00.000Z')))
    assert.equal(state.settledThrough.toISOString(), '2026-12-02T18:15:00.000Z')

    fail = false
    await runClosedRoutineAbsenceSync(state, new Date('2026-12-05T04:05:00.000Z'))
    assert.equal(state.settledThrough.toISOString(), '2026-12-03T18:15:00.000Z')
  } finally {
    if (previousTimezone === undefined) delete process.env.ATTENDANCE_TIMEZONE
    else process.env.ATTENDANCE_TIMEZONE = previousTimezone
  }
})

test('a restarted process resumes from the saved absence checkpoint', async () => {
  const previousTimezone = process.env.ATTENDANCE_TIMEZONE
  process.env.ATTENDANCE_TIMEZONE = 'Asia/Kathmandu'
  try {
    const { runClosedRoutineAbsenceSync, references } = loadAbsenceCatchUp()
    const saved = []
    // A new process: nothing in memory, but 3 December was saved as settled.
    const state = {
      settledThrough: null,
      load: async () => new Date('2026-12-02T18:15:00.000Z'),
      save: async (day) => { saved.push(day.toISOString()) }
    }

    await runClosedRoutineAbsenceSync(state, new Date('2026-12-06T04:00:00.000Z'))

    // 4 and 5 December are settled, not just yesterday.
    assert.equal(references.length, 3)
    assert.deepEqual(saved, ['2026-12-03T18:15:00.000Z', '2026-12-04T18:15:00.000Z'])
  } finally {
    if (previousTimezone === undefined) delete process.env.ATTENDANCE_TIMEZONE
    else process.env.ATTENDANCE_TIMEZONE = previousTimezone
  }
})
