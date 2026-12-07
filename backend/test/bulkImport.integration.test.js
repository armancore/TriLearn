const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const resolveFromTest = (...segments) => path.resolve(__dirname, '..', ...segments)
const testUploadPath = resolveFromTest('test', '.tmp-bulk-import-uploads')

test.after(async () => {
  await fs.promises.rm(testUploadPath, { recursive: true, force: true })
})

const loadWithMocks = (targetPath, mocks) => {
  const modulePath = path.resolve(targetPath)
  const localRequire = createRequire(modulePath)
  const sourceRoot = resolveFromTest('src')
  const previousCacheKeys = new Set(Object.keys(require.cache))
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
    for (const cachedPath of Object.keys(require.cache)) {
      if (!previousCacheKeys.has(cachedPath) && cachedPath.startsWith(sourceRoot)) {
        delete require.cache[cachedPath]
      }
    }

    touched.forEach(({ resolved, previous }) => {
      if (previous) {
        require.cache[resolved] = previous
      } else {
        delete require.cache[resolved]
      }
    })
  }
}

const createResponse = () => ({
  statusCode: 200,
  body: undefined,
  headers: {},
  status(code) {
    this.statusCode = code
    return this
  },
  json(payload) {
    this.body = payload
    return this
  },
  setHeader(name, value) {
    this.headers[name] = value
    return this
  },
  internalError(error) {
    throw error
  }
})

const makeCsv = (rows) => [
  'name,email,rollNumber,department,semester,section',
  ...rows.map((row) => [
    row.name,
    row.email,
    row.rollNumber,
    row.department,
    row.semester,
    row.section
  ].join(','))
].join('\n')

const writeTempCsv = async (name, content) => {
  await fs.promises.mkdir(testUploadPath, { recursive: true })
  const filePath = path.join(testUploadPath, name)
  await fs.promises.writeFile(filePath, content)
  return filePath
}

const DEFAULT_IMPORT_ACCOUNTS = {
  'admin-1': { id: 'admin-1', role: 'ADMIN', isActive: true, coordinator: null },
  'coordinator-1': { id: 'coordinator-1', role: 'COORDINATOR', isActive: true, coordinator: { id: 'coordinator-profile-1', department: 'Computer Science' } }
}

const createPrismaMock = ({ existingUsers = [], existingStudents = [], accounts = DEFAULT_IMPORT_ACCOUNTS } = {}) => {
  const createdUsers = []
  const createdStudents = []
  const enrollments = []
  const tx = {
    $executeRaw: async () => 1,
    user: {
      findMany: async (payload) => {
        if (payload?.where?.deletedAt) {
          return []
        }
        return existingUsers
      },
      deleteMany: async () => ({ count: 0 }),
      createMany: async (payload) => {
        createdUsers.push(...payload.data)
        return { count: payload.data.length }
      }
    },
    student: {
      findMany: async () => existingStudents,
      createMany: async (payload) => {
        createdStudents.push(...payload.data)
        return { count: payload.data.length }
      }
    },
    subject: {
      findMany: async () => ([{ id: 'subject-1' }, { id: 'subject-2' }])
    },
    subjectEnrollment: {
      createMany: async (payload) => {
        enrollments.push(...payload.data)
        return { count: payload.data.length }
      }
    }
  }

  return {
    createdUsers,
    createdStudents,
    enrollments,
    prisma: {
      department: {
        findMany: async () => ([
          { name: 'Computer Science', code: 'CS' },
          { name: 'Business Administration', code: 'BBA' }
        ])
      },
      departmentSection: {
        findMany: async () => ([
          { semester: 1, section: 'A', department: { name: 'Computer Science' } },
          { semester: 2, section: 'B', department: { name: 'Business Administration' } }
        ])
      },
      uploadedFile: {
        upsert: async () => ({})
      },
      user: {
        // The queued import job loads the account that queued it again.
        findUnique: async ({ where }) => accounts[where.id] || null
      },
      $transaction: async (callback) => callback(tx)
    }
  }
}

const createNotificationQueueMock = () => {
  const jobs = new Map()

  return {
    jobs,
    queueModule: {
      BULK_STUDENT_IMPORT_JOB: 'bulk-student-import',
      notificationQueue: {
        add: async (_jobName, payload) => {
          const id = String(jobs.size + 1)
          const job = {
            id,
            name: _jobName,
            data: payload,
            payload,
            progress: 100,
            failedReason: null,
            returnvalue: null,
            getState: async () => 'completed'
          }
          jobs.set(id, job)
          return job
        },
        getJob: async (jobId) => jobs.get(String(jobId)) || null
      }
    }
  }
}

const createServiceMocks = (prismaMock, queueModule) => ({
  '../utils/fileStorage': {
    getFileBuffer: async () => null,
    isS3Configured: () => false
  },
  '../utils/prisma': prismaMock,
  '../jobs/notificationQueue': queueModule,
  '../utils/logger': {
    error: () => {},
    warn: () => {}
  },
  '../utils/audit': {
    recordAuditLog: async () => {}
  },
  '../utils/mailer': {
    sendMail: async () => {}
  },
  '../utils/emailTemplates': {
    welcomeTemplate: ({ name }) => ({
      subject: `Welcome ${name}`,
      html: '<p>Welcome</p>',
      text: 'Welcome'
    })
  },
  '../utils/emailVerification': {
    buildEmailVerificationUrl: (token) => `https://trilearn.test/verify/${token}`,
    createEmailVerificationToken: () => ({
      token: 'plain-token',
      tokenHash: 'hashed-token',
      expiresAt: new Date('2030-01-01T00:00:00.000Z')
    })
  },
  '../utils/security': {
    hashPassword: async (password) => `hashed-${password}`,
    generateTemporaryPassword: () => 'TempPassword123!'
  },
  '../utils/statsCache': {
    clearStatsCache: () => {}
  },
  '../utils/redis': {
    isRedisConfigured: () => false,
    getReadyRedisClient: async () => null
  }
})

const createUploadMocks = ({ detectedType = null, uploadCalls = [] } = {}) => ({
  '../utils/prisma': {
    uploadedFile: {
      upsert: async () => ({})
    }
  },
  '../utils/logger': {
    error: () => {},
    warn: () => {}
  },
  '../utils/fileStorage': {
    uploadPath: testUploadPath,
    isS3Configured: () => false,
    uploadFile: async (buffer, fileName, mimeType) => {
      await fs.promises.mkdir(testUploadPath, { recursive: true })
      const filePath = path.join(testUploadPath, fileName)
      await fs.promises.writeFile(filePath, buffer)
      uploadCalls.push({ fileName, mimeType, size: buffer.length, path: filePath })
      return { path: filePath, url: filePath }
    },
    deleteFile: async (filePath) => {
      await fs.promises.unlink(filePath).catch(() => {})
    }
  },
  'file-type': {
    fileTypeFromBuffer: async () => detectedType
  },
  sharp: () => ({
    rotate() {
      return this
    },
    toBuffer: async () => Buffer.from('image'),
    toFile: async () => {}
  })
})

test('valid CSV upload queues a job, tracks status, and creates students when processed', async () => {
  const { prisma, createdUsers, createdStudents, enrollments } = createPrismaMock()
  const { jobs, queueModule } = createNotificationQueueMock()
  const uploadCalls = []

  const { validateUploadedSpreadsheet } = loadWithMocks(resolveFromTest('src', 'middleware', 'upload.middleware.js'), {
    ...createUploadMocks({ uploadCalls })
  })
  const { importStudents, getStudentImportJob } = loadWithMocks(resolveFromTest('src', 'controllers', 'bulkImport.controller.js'), {
    ...createServiceMocks(prisma, queueModule)
  })
  const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), {
    ...createServiceMocks(prisma, queueModule)
  })

  const req = {
    file: {
      buffer: Buffer.from(makeCsv([
        {
          name: 'Asha Sharma',
          email: 'asha@example.edu',
          rollNumber: 'cs-001',
          department: 'CS',
          semester: '1',
          section: 'A'
        },
        {
          name: 'Bimal Thapa',
          email: 'bimal@example.edu',
          rollNumber: 'cs-002',
          department: 'Computer Science',
          semester: '1',
          section: 'A'
        }
      ])),
      originalname: 'students.csv',
      mimetype: 'text/csv',
      size: 256
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const validationRes = createResponse()
  let nextCalled = false

  await validateUploadedSpreadsheet(req, validationRes, () => {
    nextCalled = true
  })

  assert.equal(nextCalled, true)
  assert.equal(uploadCalls.length, 1)
  assert.ok(req.file.path.endsWith('.csv'))

  const uploadRes = createResponse()
  await importStudents(req, uploadRes)

  assert.equal(uploadRes.statusCode, 202)
  assert.equal(uploadRes.body.message, 'Student import queued.')
  assert.equal(uploadRes.body.jobId, '1')
  assert.equal(uploadRes.body.statusUrl, '/api/v1/admin/users/student-import/1')
  assert.equal(jobs.get('1').payload.file.path, req.file.path)
  assert.equal(jobs.get('1').payload.user.role, 'ADMIN')

  const result = await processStudentImportJob(jobs.get('1').payload)
  jobs.get('1').returnvalue = result

  assert.equal(result.summary.processed, 2)
  assert.equal(result.summary.created, 2)
  assert.equal(result.summary.failed, 0)
  assert.equal(createdUsers.length, 2)
  assert.equal(createdUsers[0].email, 'asha@example.edu')
  assert.equal(createdStudents.length, 2)
  assert.equal(createdStudents[0].rollNumber, 'CS-001')
  assert.equal(enrollments.length, 4)

  const statusRes = createResponse()
  await getStudentImportJob({ params: { jobId: '1' }, user: req.user }, statusRes)

  assert.equal(statusRes.statusCode, 200)
  assert.equal(statusRes.body.id, '1')
  assert.equal(statusRes.body.state, 'completed')
  assert.equal(statusRes.body.result.summary.created, 2)
})

test('student import neutralizes formula-like string fields before storing', async () => {
  const { prisma, createdUsers, createdStudents } = createPrismaMock()
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), {
    ...createServiceMocks(prisma, queueModule)
  })
  const csv = [
    'name,email,rollNumber,phone,address,department,semester,section',
    'Asha Sharma,asha-formula@example.edu,"=HYPERLINK(""http://evil.test"",""click"")",=1+1,+SUM(1+1),CS,1,A'
  ].join('\n')
  const filePath = await writeTempCsv('formula-fields.csv', csv)

  const result = await processStudentImportJob({
    file: {
      path: filePath,
      originalname: 'formula-fields.csv',
      filename: 'formula-fields.csv',
      mimetype: 'text/csv',
      size: csv.length
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  })

  assert.equal(result.summary.created, 1)
  assert.equal(createdStudents[0].rollNumber, '\'=HYPERLINK("HTTP://EVIL.TEST","CLICK")')
  assert.equal(createdUsers[0].phone, "'=1+1")
  assert.equal(createdUsers[0].address, "'+SUM(1+1)")
})

test('malformed spreadsheet upload is rejected before processing', async () => {
  const uploadCalls = []
  const { validateUploadedSpreadsheet } = loadWithMocks(resolveFromTest('src', 'middleware', 'upload.middleware.js'), {
    ...createUploadMocks({
      detectedType: { ext: 'pdf', mime: 'application/pdf' },
      uploadCalls
    })
  })

  const req = {
    file: {
      buffer: Buffer.from('%PDF-1.7 spoofed spreadsheet'),
      originalname: 'students.xlsx',
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()
  let nextCalled = false

  await validateUploadedSpreadsheet(req, res, () => {
    nextCalled = true
  })

  assert.equal(res.statusCode, 400)
  assert.equal(res.body.message, 'Invalid file: content does not match a valid spreadsheet format')
  assert.equal(nextCalled, false)
  assert.equal(uploadCalls.length, 0)
  assert.equal(req.file.path, undefined)
})

test('duplicate rollNumber in import returns partial success with row errors', async () => {
  const { prisma, createdUsers, createdStudents } = createPrismaMock()
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), {
    ...createServiceMocks(prisma, queueModule)
  })
  const filePath = await writeTempCsv('duplicates.csv', makeCsv([
    {
      name: 'Asha Sharma',
      email: 'asha@example.edu',
      rollNumber: 'cs-001',
      department: 'CS',
      semester: '1',
      section: 'A'
    },
    {
      name: 'Bimal Thapa',
      email: 'bimal@example.edu',
      rollNumber: 'CS-001',
      department: 'CS',
      semester: '1',
      section: 'A'
    }
  ]))

  const result = await processStudentImportJob({
    file: {
      path: filePath,
      originalname: 'duplicates.csv',
      filename: 'duplicates.csv',
      mimetype: 'text/csv',
      size: 128
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  })

  assert.equal(result.summary.processed, 2)
  assert.equal(result.summary.created, 1)
  assert.equal(result.summary.failed, 1)
  assert.equal(createdUsers.length, 1)
  assert.equal(createdStudents.length, 1)
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].rowNumber, 3)
  assert.equal(result.failures[0].message, 'This student ID is duplicated in the import file')
})

test('missing required student fields returns validation errors per row', async () => {
  const { prisma, createdUsers } = createPrismaMock()
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportFile } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), {
    ...createServiceMocks(prisma, queueModule)
  })
  const filePath = await writeTempCsv('missing-fields.csv', makeCsv([
    {
      name: '',
      email: 'missing-name@example.edu',
      rollNumber: 'cs-003',
      department: 'CS',
      semester: '1',
      section: 'A'
    },
    {
      name: 'Missing Email',
      email: '',
      rollNumber: 'cs-004',
      department: 'CS',
      semester: '1',
      section: 'A'
    },
    {
      name: 'Missing Semester',
      email: 'missing-semester@example.edu',
      rollNumber: 'cs-005',
      department: 'CS',
      semester: '',
      section: 'A'
    }
  ]))
  const responder = {
    serviceResult: null,
    withStatus(statusCode, body) {
      this.serviceResult = { statusCode, body }
      return this.serviceResult
    }
  }

  await processStudentImportFile({
    file: {
      path: filePath,
      originalname: 'missing-fields.csv'
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }, responder)

  assert.equal(responder.serviceResult.statusCode, 400)
  assert.equal(responder.serviceResult.body.summary.processed, 3)
  assert.equal(responder.serviceResult.body.summary.created, 0)
  assert.equal(responder.serviceResult.body.summary.failed, 3)
  assert.equal(createdUsers.length, 0)
  assert.deepEqual(
    responder.serviceResult.body.failures.map((failure) => [failure.rowNumber, failure.message]),
    [
      [2, 'Name must be at least 2 characters long'],
      [3, 'Email must be a valid email address'],
      [4, 'Semester must be a number between 1 and 8']
    ]
  )
})

test('student import route rejects unauthorized roles before upload handling', async () => {
  const { allowRoles } = loadWithMocks(resolveFromTest('src', 'middleware', 'auth.middleware.js'), {
    '../utils/prisma': {},
    '../utils/logger': {
      error: () => {}
    },
    '../utils/instructorDepartments': {
      getInstructorDepartments: () => []
    },
    '../utils/redis': {
      getReadyRedisClient: async () => null
    },
    '../constants/auth': {
      REVOKED_JTI_PREFIX: 'revoked:'
    }
  })
  const req = {
    user: { id: 'student-user-1', role: 'STUDENT' }
  }
  const res = createResponse()
  let nextCalled = false

  allowRoles('ADMIN', 'COORDINATOR')(req, res, () => {
    nextCalled = true
  })

  assert.equal(res.statusCode, 403)
  assert.equal(res.body.message, 'Access denied. Only ADMIN, COORDINATOR can do this.')
  assert.equal(nextCalled, false)
})

test('empty student import file returns 400', async () => {
  const { prisma } = createPrismaMock()
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportFile } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), {
    ...createServiceMocks(prisma, queueModule)
  })
  const filePath = await writeTempCsv('empty.csv', makeCsv([]))
  const responder = {
    serviceResult: null,
    withStatus(statusCode, body) {
      this.serviceResult = { statusCode, body }
      return this.serviceResult
    }
  }

  await processStudentImportFile({
    file: {
      path: filePath,
      originalname: 'empty.csv'
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }, responder)

  assert.equal(responder.serviceResult.statusCode, 400)
  assert.equal(responder.serviceResult.body.message, 'The uploaded file does not contain any student rows')
})

test('S3 CSV and XLSX imports read stored bytes and retain uploads until job completion', async () => {
  const ExcelJS = require('exceljs')
  for (const extension of ['csv', 'xlsx']) {
    const { prisma, createdUsers } = createPrismaMock()
    const { queueModule } = createNotificationQueueMock()
    const csv = makeCsv([{ name: 'Stored Student', email: 'stored@example.edu', rollNumber: 'CS-099', department: 'CS', semester: '1', section: 'A' }])
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Students')
    csv.split('\n').forEach(line => sheet.addRow(line.split(',')))
    const bytes = extension === 'csv' ? Buffer.from(csv) : Buffer.from(await workbook.xlsx.writeBuffer())
    const deleted = []
    const records = []
    prisma.uploadedFile.deleteMany = async ({ where }) => records.push(where.fileName)
    const { processStudentImportJob, cleanupStudentImportUpload } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), {
      ...createServiceMocks(prisma, queueModule),
      '../utils/fileStorage': {
        getFileBuffer: async name => { assert.equal(name, `stored.${extension}`); return bytes },
        isS3Configured: () => true,
        deleteFile: async name => deleted.push(name)
      }
    })
    const file = { path: `https://storage.invalid/stored.${extension}`, filename: `stored.${extension}`, originalname: `stored.${extension}` }
    const result = await processStudentImportJob({ file, user: { id: 'admin-1', role: 'ADMIN' } })
    assert.equal(result.summary.created, 1)
    assert.equal(createdUsers.length, 1)
    assert.deepEqual(deleted, [])
    await cleanupStudentImportUpload(file)
    assert.deepEqual(deleted, [file.filename])
    assert.deepEqual(records, [file.filename])
  }
})

test('a failed import attempt keeps its input available for the next attempt', async () => {
  const { prisma } = createPrismaMock()
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportJob, cleanupStudentImportUpload } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), createServiceMocks(prisma, queueModule))
  const file = { path: await writeTempCsv('retry.csv', makeCsv([])), originalname: 'retry.csv', filename: 'retry.csv' }
  try {
    await assert.rejects(processStudentImportJob({ file, user: { id: 'admin-1', role: 'ADMIN' } }))
    assert.equal(fs.existsSync(file.path), true)
    await fs.promises.writeFile(file.path, makeCsv([{ name: 'Retry Student', email: 'retry@example.edu', rollNumber: 'CS-098', department: 'CS', semester: '1', section: 'A' }]))
    const result = await processStudentImportJob({ file, user: { id: 'admin-1', role: 'ADMIN' } })
    assert.equal(result.summary.created, 1)
  } finally {
    await cleanupStudentImportUpload(file)
  }
})


test('an XLSX workbook ExcelJS cannot read is rejected with guidance instead of a dense fallback parse', async () => {
  const ExcelJS = require('exceljs')
  const { prisma, createdUsers } = createPrismaMock()
  const { queueModule } = createNotificationQueueMock()
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Students')
  makeCsv([{ name: 'Fallback Student', email: 'fallback@example.edu', rollNumber: 'CS-097', department: 'CS', semester: '1', section: 'A' }])
    .split('\n').forEach(line => sheet.addRow(line.split(',')))
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
  const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), {
    ...createServiceMocks(prisma, queueModule),
    '../utils/boundedSheet': {
      isSheetLimitError: () => false,
      readBoundedFirstSheet: async () => { throw new Error('Primary reader rejected workbook') }
    },
    '../utils/fileStorage': { getFileBuffer: async () => bytes, isS3Configured: () => true, deleteFile: async () => {} }
  })
  await assert.rejects(processStudentImportJob({
    file: { path: 'https://storage.invalid/fallback.xlsx', filename: 'fallback.xlsx', originalname: 'fallback.xlsx' },
    user: { id: 'admin-1', role: 'ADMIN' }
  }), /Unable to read the XLSX file/)
  assert.equal(createdUsers.length, 0)
})

for (const [label, placeStrayCell, expected] of [
  ['far to the right', (sheet) => { sheet.getCell(1, 400).value = 'x' }, /too many columns/],
  ['far below', (sheet) => { sheet.getCell(200000, 1).value = 'x' }, /too many rows/]
]) {
  test(`a sparse workbook with one stray cell ${label} is rejected before rows are visited`, async () => {
    const ExcelJS = require('exceljs')
    const { prisma, createdUsers } = createPrismaMock()
    const { queueModule } = createNotificationQueueMock()
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Students')
    makeCsv([{ name: 'Sparse Student', email: 'sparse@example.edu', rollNumber: 'CS-096', department: 'CS', semester: '1', section: 'A' }])
      .split('\n').forEach(line => sheet.addRow(line.split(',')))
    placeStrayCell(sheet)
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
    const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), {
      ...createServiceMocks(prisma, queueModule),
      '../utils/fileStorage': { getFileBuffer: async () => bytes, isS3Configured: () => true, deleteFile: async () => {} }
    })
    await assert.rejects(processStudentImportJob({
      file: { path: 'https://storage.invalid/sparse.xlsx', filename: 'sparse.xlsx', originalname: 'sparse.xlsx' },
      user: { id: 'admin-1', role: 'ADMIN' }
    }), expected)
    assert.equal(createdUsers.length, 0)
  })
}

test('a queued import is cancelled when the account that queued it was disabled', async () => {
  const { prisma, createdUsers } = createPrismaMock({
    accounts: { 'admin-1': { ...DEFAULT_IMPORT_ACCOUNTS['admin-1'], isActive: false } }
  })
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), createServiceMocks(prisma, queueModule))
  const file = { path: await writeTempCsv('disabled.csv', makeCsv([{ name: 'New Student', email: 'new@example.edu', rollNumber: 'CS-201', department: 'CS', semester: '1', section: 'A' }])), originalname: 'disabled.csv', filename: 'disabled.csv' }
  try {
    await assert.rejects(processStudentImportJob({ file, user: { id: 'admin-1', role: 'ADMIN' } }), /no longer allowed to import students/)
    assert.equal(createdUsers.length, 0)
  } finally {
    await fs.promises.rm(file.path, { force: true })
  }
})

test('a queued coordinator import is cancelled after the coordinator changes department', async () => {
  const { prisma, createdUsers } = createPrismaMock({
    accounts: { 'coordinator-1': { ...DEFAULT_IMPORT_ACCOUNTS['coordinator-1'], coordinator: { id: 'coordinator-profile-1', department: 'Business Administration' } } }
  })
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), createServiceMocks(prisma, queueModule))
  const file = { path: await writeTempCsv('moved.csv', makeCsv([{ name: 'New Student', email: 'new@example.edu', rollNumber: 'CS-202', department: 'CS', semester: '1', section: 'A' }])), originalname: 'moved.csv', filename: 'moved.csv' }
  try {
    await assert.rejects(processStudentImportJob({
      file,
      user: { id: 'coordinator-1', role: 'COORDINATOR' },
      coordinator: { id: 'coordinator-profile-1', department: 'Computer Science', departments: ['Computer Science'] }
    }), /changed department/)
    assert.equal(createdUsers.length, 0)
  } finally {
    await fs.promises.rm(file.path, { force: true })
  }
})

test('a queued import claims its upload under the id of the job that reads it', async () => {
  const { prisma } = createPrismaMock()
  const claims = []
  prisma.uploadedFile.updateMany = async (payload) => { claims.push(payload); return { count: 1 } }
  const added = []
  const { queueModule } = createNotificationQueueMock()
  const add = queueModule.notificationQueue.add
  queueModule.notificationQueue.add = async (name, payload, options) => {
    added.push(options)
    return add(name, payload)
  }
  const { importStudents } = loadWithMocks(resolveFromTest('src', 'controllers', 'bulkImport.controller.js'), createServiceMocks(prisma, queueModule))
  const res = createResponse()
  await importStudents({
    file: { path: '/uploads/claimed.csv', filename: 'claimed.csv', originalname: 'claimed.csv', mimetype: 'text/csv', size: 10 },
    user: { id: 'admin-1', role: 'ADMIN' }
  }, res)

  assert.equal(res.statusCode, 202)
  assert.equal(claims.length, 1)
  assert.deepEqual(claims[0].where, { fileName: 'claimed.csv', entityType: null })
  assert.equal(claims[0].data.entityType, 'STUDENT_IMPORT')
  assert.equal(claims[0].data.entityId, added[0].jobId)
})

test('a coordinator who changed department sees import counts but not the students', async () => {
  const { prisma } = createPrismaMock()
  const { jobs, queueModule } = createNotificationQueueMock()
  const job = await queueModule.notificationQueue.add('bulk-student-import', {
    user: { id: 'coordinator-1', role: 'COORDINATOR' },
    coordinator: { id: 'coordinator-profile-1', department: 'Computer Science', departments: ['Computer Science'] }
  })
  jobs.get(job.id).returnvalue = {
    message: 'Import finished',
    summary: { processed: 1, created: 1, failed: 0 },
    created: [{ email: 'asha@example.edu', studentId: 'CS-001' }]
  }
  const { getStudentImportJob } = loadWithMocks(resolveFromTest('src', 'controllers', 'bulkImport.controller.js'), createServiceMocks(prisma, queueModule))

  const stayed = createResponse()
  await getStudentImportJob({
    params: { jobId: job.id },
    user: { id: 'coordinator-1', role: 'COORDINATOR' },
    coordinator: { department: 'Computer Science', departments: ['Computer Science'] }
  }, stayed)
  assert.equal(stayed.body.result.created.length, 1)

  const moved = createResponse()
  await getStudentImportJob({
    params: { jobId: job.id },
    user: { id: 'coordinator-1', role: 'COORDINATOR' },
    coordinator: { department: 'Business Administration', departments: ['Business Administration'] }
  }, moved)
  assert.deepEqual(moved.body.result, { message: 'Import finished', summary: { processed: 1, created: 1, failed: 0 } })
})

test('an import whose actor is deleted before the accounts are written creates nothing', async () => {
  const { prisma, createdUsers } = createPrismaMock()
  const runTransaction = prisma.$transaction
  prisma.$transaction = (callback) => runTransaction((tx) => callback(Object.assign(tx, {
    // Read under lock just before the writes: deleted after the job started.
    $queryRaw: async () => [{ role: 'ADMIN', isActive: true, deletedAt: new Date() }]
  })))
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), createServiceMocks(prisma, queueModule))
  const file = { path: await writeTempCsv('deleted-actor.csv', makeCsv([{ name: 'New Student', email: 'late@example.edu', rollNumber: 'CS-301', department: 'CS', semester: '1', section: 'A' }])), originalname: 'deleted-actor.csv', filename: 'deleted-actor.csv' }
  try {
    await assert.rejects(processStudentImportJob({ file, user: { id: 'admin-1', role: 'ADMIN' } }), /no longer allowed to import students/)
    assert.equal(createdUsers.length, 0)
  } finally {
    await fs.promises.rm(file.path, { force: true })
  }
})

test('a soft-deleted account cannot run its queued import', async () => {
  const { prisma, createdUsers } = createPrismaMock({
    accounts: { 'admin-1': { ...DEFAULT_IMPORT_ACCOUNTS['admin-1'], deletedAt: new Date() } }
  })
  const { queueModule } = createNotificationQueueMock()
  const { processStudentImportJob } = loadWithMocks(resolveFromTest('src', 'services', 'bulkImport.service.js'), createServiceMocks(prisma, queueModule))
  const file = { path: await writeTempCsv('soft-deleted.csv', makeCsv([{ name: 'New Student', email: 'soft@example.edu', rollNumber: 'CS-302', department: 'CS', semester: '1', section: 'A' }])), originalname: 'soft-deleted.csv', filename: 'soft-deleted.csv' }
  try {
    await assert.rejects(processStudentImportJob({ file, user: { id: 'admin-1', role: 'ADMIN' } }), /no longer allowed/)
    assert.equal(createdUsers.length, 0)
  } finally {
    await fs.promises.rm(file.path, { force: true })
  }
})

test('an XLSX sheet over the row limit is measured from its XML and never loaded', async () => {
  const ExcelJS = require('exceljs')
  const { readBoundedFirstSheet, measureWorksheetXml } = require('../src/utils/boundedSheet')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Students')
  sheet.addRow(['name', 'email'])
  sheet.getCell(200000, 1).value = 'x'
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
  const messages = { rows: 'too many rows', columns: 'too many columns' }

  const loads = []
  await assert.rejects(readBoundedFirstSheet({ buffer: bytes, extension: '.xlsx', maxRows: 5000, maxColumns: 30, messages }), (error) => {
    loads.push(error.code)
    return /too many rows/.test(error.message)
  })
  assert.deepEqual(loads, ['SHEET_LIMIT_EXCEEDED'])

  assert.deepEqual(measureWorksheetXml(Buffer.from('<sheetData><row r="1"><c r="A1"/><c r="AB1"/></row><row><c/></row></sheetData>')), { lastRow: 2, lastColumn: 28, cells: 3, expandedCells: 0, definedColumns: 0 })
})

test('an XLSX sheet is measured as ExcelJS reads it: any attribute form, merged ranges and validations', async () => {
  const { measureWorksheetXml } = require('../src/utils/boundedSheet')
  // Single quotes and spacing that text patterns would miss.
  assert.equal(measureWorksheetXml(Buffer.from("<worksheet><sheetData><row r = '70000'><c r='A70000'/></row></sheetData></worksheet>")).lastRow, 70000)
  // A merge and a validation each make ExcelJS build every cell they cover.
  const merged = measureWorksheetXml(Buffer.from('<worksheet><sheetData/><mergeCells><mergeCell ref="A1:AD5001"/></mergeCells></worksheet>'))
  assert.deepEqual([merged.lastRow, merged.lastColumn, merged.expandedCells], [5001, 30, 5001 * 30])
  const validated = measureWorksheetXml(Buffer.from('<worksheet><dataValidations><dataValidation sqref="B2:B10 $D$1:$E$3"/></dataValidations></worksheet>'))
  assert.equal(validated.expandedCells, 9 + 6)
  // A whole-column range has no end ExcelJS could stop at.
  assert.equal(measureWorksheetXml(Buffer.from('<worksheet><dataValidations><dataValidation sqref="A:A"/></dataValidations></worksheet>')).lastRow, Infinity)
})

test('an XLSX file whose validations would build too many cells is refused before loading', async () => {
  const path = require('node:path')
  const ExcelJS = require('exceljs')
  // eslint-disable-next-line n/no-extraneous-require
  const JSZip = require(require.resolve('jszip', { paths: [path.dirname(require.resolve('exceljs/package.json'))] }))
  const { readBoundedFirstSheet } = require('../src/utils/boundedSheet')
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('Students').addRow(['name', 'email'])
  // Each validation is within the sheet's limits, but ExcelJS expands every
  // one of them into cells, and together they cover far more than the sheet
  // may hold.
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer())
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml').async('string')
  const validation = '<dataValidation type="whole" sqref="A1:AD11"><formula1>1</formula1></dataValidation>'
  zip.file('xl/worksheets/sheet1.xml', sheetXml.replace('</worksheet>', `<dataValidations count="40">${validation.repeat(40)}</dataValidations></worksheet>`))
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  await assert.rejects(
    readBoundedFirstSheet({ buffer: bytes, extension: '.xlsx', maxRows: 10, maxColumns: 30, messages: { rows: 'too many rows', columns: 'too many columns' } }),
    /too many columns/
  )
})

test('an XLSX file whose column definitions run past the widest sheet is refused, and a whole-row format is read', async () => {
  const path = require('node:path')
  const ExcelJS = require('exceljs')
  // eslint-disable-next-line n/no-extraneous-require
  const JSZip = require(require.resolve('jszip', { paths: [path.dirname(require.resolve('exceljs/package.json'))] }))
  const { readBoundedFirstSheet, measureWorksheetXml } = require('../src/utils/boundedSheet')
  assert.equal(measureWorksheetXml(Buffer.from("<worksheet><cols><col min='3' max = '9'/></cols></worksheet>")).definedColumns, 9)
  const messages = { rows: 'too many rows', columns: 'too many columns' }
  const withColumns = async (/** @type {string} */ cols) => {
    const workbook = new ExcelJS.Workbook()
    workbook.addWorksheet('Students').addRow(['name', 'email'])
    const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer())
    const sheetXml = await zip.file('xl/worksheets/sheet1.xml').async('string')
    zip.file('xl/worksheets/sheet1.xml', sheetXml.replace(/<cols>.*?<\/cols>/, '').replace('<sheetData', `<cols>${cols}</cols><sheetData`))
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  }
  // ExcelJS would build a column object for each of two billion columns.
  await assert.rejects(
    readBoundedFirstSheet({ buffer: await withColumns('<col min="1" max="2000000000" width="9"/>'), extension: '.xlsx', maxRows: 10, maxColumns: 30, messages }),
    /too many columns/
  )
  // Formatting every column of a row, as spreadsheet apps do, stays readable.
  const sheet = await readBoundedFirstSheet({ buffer: await withColumns('<col min="1" max="16384" width="9"/>'), extension: '.xlsx', maxRows: 10, maxColumns: 30, messages })
  assert.equal(sheet?.getRow(1).getCell(1).value, 'name')
})

test('a worksheet stored under a name ExcelJS resolves differently is still measured', async () => {
  const path = require('node:path')
  const ExcelJS = require('exceljs')
  // eslint-disable-next-line n/no-extraneous-require
  const JSZip = require(require.resolve('jszip', { paths: [path.dirname(require.resolve('exceljs/package.json'))] }))
  const { readBoundedFirstSheet } = require('../src/utils/boundedSheet')
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('Students').addRow(['name', 'email'])
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer())
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml').async('string')
  zip.remove('xl/worksheets/sheet1.xml')
  // The raw name does not look like a worksheet; ExcelJS's reader resolves
  // the ".." and loads it as xl/worksheets/sheet1.xml, far past the row limit.
  zip.file('xl/x/../worksheets/sheet1.xml', sheetXml.replace('</sheetData>', '<row r="70000"><c r="A70000" t="inlineStr"><is><t>x</t></is></c></row></sheetData>'))
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  assert.ok(bytes.includes(Buffer.from('xl/x/../worksheets/sheet1.xml')))
  await assert.rejects(
    readBoundedFirstSheet({ buffer: bytes, extension: '.xlsx', maxRows: 10, maxColumns: 30, messages: { rows: 'too many rows', columns: 'too many columns' } }),
    /too many rows/
  )
})

test('a CSV longer than the row limit is refused, and one at the limit is read whole', async () => {
  const { readBoundedFirstSheet } = require('../src/utils/boundedSheet')
  const messages = { rows: 'too many rows', columns: 'too many columns' }
  const tooLong = Buffer.from(`name,email\n${'a,b\n'.repeat(50000)}`)
  await assert.rejects(readBoundedFirstSheet({ buffer: tooLong, extension: '.csv', maxRows: 10, maxColumns: 30, messages }), /too many rows/)
  const atLimit = Buffer.from(`name,email\n${'a,b\n'.repeat(10)}`)
  const sheet = await readBoundedFirstSheet({ buffer: atLimit, extension: '.csv', maxRows: 10, maxColumns: 30, messages })
  assert.equal(sheet?.rowCount, 11)
})

test('a CSV wider than the column limit is refused before any cell is built', async () => {
  const ExcelJS = require('exceljs')
  const { readBoundedFirstSheet, measureCsv } = require('../src/utils/boundedSheet')
  const messages = { rows: 'too many rows', columns: 'too many columns' }
  const built = []
  const original = ExcelJS.Workbook.prototype.addWorksheet
  ExcelJS.Workbook.prototype.addWorksheet = function (...args) { built.push(args); return original.apply(this, args) }
  try {
    await assert.rejects(
      readBoundedFirstSheet({ buffer: Buffer.from('a,b,c\n1,2,3\n'), extension: '.csv', maxRows: 10, maxColumns: 2, messages }),
      /too many columns/
    )
    await assert.rejects(
      readBoundedFirstSheet({ buffer: Buffer.from(`a,b\n${'1,2\n'.repeat(12)}`), extension: '.csv', maxRows: 10, maxColumns: 2, messages }),
      /too many rows/
    )
    assert.deepEqual(built, [])
  } finally {
    ExcelJS.Workbook.prototype.addWorksheet = original
  }

  // The check reads each file exactly as the workbook reader does: quoted
  // commas and line breaks are part of a value, a quote inside an unquoted
  // field is an ordinary character, and a blank line is a row.
  const { Readable } = require('node:stream')
  for (const text of [
    'a"b,c,d\n1,2,3\n',
    'name,address\r\n"Asha","Ward 4, Kathmandu\nNepal"\r\n\r\n"Bikram ""B""",Pokhara\r\n',
    'a,b\rc,d\r',
    'x,"y" ,z\n'
  ]) {
    const workbook = new ExcelJS.Workbook()
    const worksheet = await workbook.csv.read(Readable.from([Buffer.from(text)]))
    const widest = Math.max(...Array.from({ length: worksheet.rowCount }, (_, index) => worksheet.getRow(index + 1).cellCount))
    assert.deepEqual(await measureCsv(Buffer.from(text), { maxRows: 100, maxColumns: 100 }), { rows: worksheet.rowCount, widest }, text)
  }
  await assert.rejects(
    readBoundedFirstSheet({ buffer: Buffer.from('a"b,c,d\n'), extension: '.csv', maxRows: 10, maxColumns: 2, messages }),
    /too many columns/
  )
  const sheet = await readBoundedFirstSheet({ buffer: Buffer.from('name,address\n"Asha","Ward 4, Kathmandu"\n'), extension: '.csv', maxRows: 10, maxColumns: 2, messages })
  assert.equal(sheet?.getRow(2).getCell(2).text, 'Ward 4, Kathmandu')
})
