const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')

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

test('enrollStudentInMatchingSubjects targets shared and department subjects', async () => {
  const calls = []
  const modulePath = path.resolve(__dirname, '../src/utils/enrollment.js')
  const prismaMock = {
    subject: {
      findMany: async (payload) => {
        calls.push(payload)
        return [{ id: 'subject-1' }, { id: 'subject-2' }]
      }
    },
    subjectEnrollment: {
      createMany: async () => ({ count: 2 })
    },
    $executeRaw: async () => 1,
    $transaction: async (work) => work(prismaMock)
  }
  const { enrollStudentInMatchingSubjects } = loadWithMocks(modulePath, { './prisma': prismaMock })

  const result = await enrollStudentInMatchingSubjects({
    studentId: 'student-1',
    semester: 3,
    department: 'BCA'
  })

  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].where, {
    semester: 3,
    OR: [
      { department: null },
      { department: '' },
      { department: 'BCA' }
    ]
  })
  assert.deepEqual(result, {
    enrolledCount: 2,
    subjectIds: ['subject-1', 'subject-2']
  })
})

test('syncMatchingStudentsForSubject removes every enrollment when no students match', async () => {
  const transactions = []
  const deleteCalls = []
  const modulePath = path.resolve(__dirname, '../src/utils/enrollment.js')
  const mocks = {
    './prisma': {
      student: {
        findMany: async () => []
      },
      subjectEnrollment: {
        deleteMany: (payload) => {
          deleteCalls.push(payload)
          return ({ action: 'deleteMany', payload })
        },
        createMany: (payload) => ({ action: 'createMany', payload })
      },
      $executeRaw: async () => 1,
      $transaction: async (work) => {
        transactions.push(work)
        return work(prismaMock)
      }
    }
  }
  const prismaMock = mocks['./prisma']
  const { syncMatchingStudentsForSubject } = loadWithMocks(modulePath, mocks)

  const result = await syncMatchingStudentsForSubject({
    subjectId: 'subject-77',
    semester: 5,
    department: 'BIM'
  })

  // One transaction holding the enrollment lock; graduates keep their records.
  assert.equal(transactions.length, 1)
  assert.deepEqual(deleteCalls, [{ where: { subjectId: 'subject-77', student: { isGraduated: false } } }])
  assert.deepEqual(result, {
    enrolledCount: 0,
    studentIds: []
  })
})

test('syncStudentEnrollmentForSemester removes obsolete enrollments and adds matching semester subjects', async () => {
  const transactions = []
  const deleteCalls = []
  const createCalls = []
  const modulePath = path.resolve(__dirname, '../src/utils/enrollment.js')
  const mocks = {
    './prisma': {
      subject: {
        findMany: async () => [{ id: 'subject-4a' }, { id: 'subject-4b' }]
      },
      subjectEnrollment: {
        findMany: async () => ([
          { subjectId: 'subject-3a', subject: { semester: 3, department: 'BCA' } },
          { subjectId: 'subject-4a', subject: { semester: 4, department: 'BCA' } }
        ]),
        deleteMany: (payload) => {
          deleteCalls.push(payload)
          return { action: 'deleteMany', payload }
        },
        createMany: (payload) => {
          createCalls.push(payload)
          return { action: 'createMany', payload }
        }
      },
      $executeRaw: async () => 1,
      $transaction: async (work) => {
        transactions.push(work)
        return work(prismaMock)
      }
    }
  }
  const prismaMock = mocks['./prisma']
  const { syncStudentEnrollmentForSemester } = loadWithMocks(modulePath, mocks)

  const result = await syncStudentEnrollmentForSemester({
    studentId: 'student-1',
    semester: 4,
    department: 'BCA'
  })

  assert.equal(transactions.length, 1)
  assert.deepEqual(deleteCalls[0], {
    where: {
      studentId: 'student-1',
      subjectId: { in: ['subject-3a'] }
    }
  })
  assert.deepEqual(createCalls[0], {
    data: [
      { subjectId: 'subject-4a', studentId: 'student-1' },
      { subjectId: 'subject-4b', studentId: 'student-1' }
    ],
    skipDuplicates: true
  })
  assert.deepEqual(result, {
    enrolledCount: 2,
    subjectIds: ['subject-4a', 'subject-4b'],
    removedCount: 1,
    removedSubjectIds: ['subject-3a']
  })
})

test('reconciliation never re-enrolls a student staff removed from the roster', async () => {
  const created = []
  const modulePath = path.resolve(__dirname, '../src/utils/enrollment.js')
  const prismaMock = {
    student: { findMany: async () => [{ id: 'kept' }, { id: 'removed-by-staff' }] },
    subjectEnrollment: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async ({ data }) => { created.push(...data); return { count: data.length } }
    },
    subjectEnrollmentExclusion: { findMany: async () => [{ studentId: 'removed-by-staff' }] },
    $executeRaw: async () => 1,
    $transaction: async (work) => work(prismaMock)
  }
  const { syncMatchingStudentsForSubject } = loadWithMocks(modulePath, { './prisma': prismaMock })

  const result = await syncMatchingStudentsForSubject({ subjectId: 'subject-1', semester: 2, department: 'BCA' })

  assert.deepEqual(created, [{ subjectId: 'subject-1', studentId: 'kept' }])
  assert.deepEqual(result.studentIds, ['kept'])
})

test('a student edit that keeps the cohort leaves the roster alone', async () => {
  let locked = 0
  const modulePath = path.resolve(__dirname, '../src/utils/enrollment.js')
  const prismaMock = {
    $executeRaw: async () => { locked += 1; return 1 },
    $transaction: async (work) => work(prismaMock)
  }
  const { reconcileStudentCohort } = loadWithMocks(modulePath, { './prisma': prismaMock })

  const result = await reconcileStudentCohort({
    studentId: 'student-1',
    before: { semester: 3, department: 'BCA', isGraduated: false },
    after: { semester: 3, department: 'BCA', isGraduated: false }
  })

  assert.equal(result, null)
  assert.equal(locked, 0)
})
