const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')
const { createRequire } = require('node:module')
const { withTeachingLocks } = require('./fixtures/teachingLocks')

const resolveFromTest = (...segments) => path.resolve(__dirname, '..', ...segments)
const SYNTHETIC_TEST_PASSWORD = 'not-a-real-password-for-tests'

process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret'.repeat(3)

const loadWithMocks = (targetPath, mocks) => {
  const modulePath = path.resolve(targetPath)
  const localRequire = createRequire(modulePath)
  const sourceRoot = resolveFromTest('src')
  const previousCacheKeys = new Set(Object.keys(require.cache))
  const touched = []

  // Services run related writes in a transaction; a plain prisma mock stands in
  // for its own transaction client.
  const prismaMock = mocks['../utils/prisma']
  if (prismaMock && typeof prismaMock === 'object' && !prismaMock.$transaction) {
    prismaMock.$transaction = async (work) => (typeof work === 'function' ? work(prismaMock) : Promise.all(work))
  }

  const mockEntries = Object.entries(mocks)
  if (mocks['./shared']) {
    mockEntries.push(['../../services/attendance/shared.service', mocks['./shared']])
  }
  if (mocks['./department.controller']) {
    mockEntries.push(['../services/department.service', mocks['./department.controller']])
  }

  for (const [request, mockExports] of mockEntries) {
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

const createResponse = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    headers: {},
    cookies: [],
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    },
    cookie(...args) {
      this.cookies.push(args)
      return this
    },
    clearCookie(...args) {
      this.cookies.push(['clearCookie', ...args])
      return this
    },
    setHeader(name, value) {
      this.headers[name] = value
      return this
    },
    internalError(error) {
      throw error
    }
  }

  return res
}

const createLoginFailuresMock = (initialCount = 0, retryAfterSeconds = null) => {
  const state = { count: initialCount, recorded: 0, cleared: 0 }
  return {
    state,
    getLoginFailures: async () => ({ count: state.count, retryAfterSeconds }),
    recordLoginFailure: async () => {
      state.count += 1
      state.recorded += 1
      return { count: state.count, retryAfterSeconds: retryAfterSeconds ?? 900 }
    },
    clearLoginFailures: async () => {
      state.count = 0
      state.cleared += 1
    }
  }
}

const authControllerMocks = (overrides = {}) => ({
  '../utils/prisma': {},
  '../utils/loginFailures': createLoginFailuresMock(),
  'bcryptjs': {
    compare: async () => false,
    hash: async () => 'hashed'
  },
  '../utils/enrollment': {
    enrollStudentInMatchingSubjects: async () => {}
  },
  '../utils/logger': {
    info: () => {},
    error: () => {},
    warn: () => {}
  },
  '../utils/token': {
    signAccessToken: () => 'access-token',
    signRefreshToken: () => 'refresh-token',
    verifyRefreshToken: () => ({ id: 'user-1' }),
    hashToken: () => 'hash',
    getRefreshTokenExpiry: () => new Date(),
    getCookieSecurity: () => false,
    getRefreshCookieOptions: () => ({}),
    getAccessCookieOptions: () => ({}),
    ACCESS_TOKEN_COOKIE_NAME: 'accessToken'
  },
  '../utils/mailer': {
    sendMail: async () => {}
  },
  '../jobs/notificationQueue': {
    PASSWORD_RESET_EMAIL_JOB: 'password-reset-email',
    authEmailQueue: {
      add: async () => null
    }
  },
  '../utils/emailTemplates': {
    passwordResetTemplate: () => ({ subject: 'Reset', html: '<p>Reset</p>', text: 'Reset' }),
    applicationRevisionTemplate: ({ confirmUrl }) => ({ subject: 'Confirm', html: confirmUrl, text: confirmUrl }),
    applicationConfirmTemplate: ({ confirmUrl }) => ({ subject: 'Confirm application', html: confirmUrl, text: confirmUrl })
  },
  'qrcode': {
    toDataURL: async () => 'data:image/png;base64,qr'
  },
  ...overrides
})

const createSignedStudentIdQr = (payload, secret = 'test-qr-secret') => {
  const signature = crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify(payload))
    .digest('hex')

  return JSON.stringify({ payload, signature })
}

test('login returns generic invalid credentials when user does not exist', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  const compareCalls = []

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => null
      }
    },
    'bcryptjs': {
      compare: async (...args) => {
        compareCalls.push(args)
        return false
      },
      hash: async () => 'hashed'
    }
  }))

  const req = {
    body: {
      email: 'missing@example.com',
      password: 'wrong-password'
    }
  }
  const res = createResponse()

  await login(req, res)

  assert.equal(res.statusCode, 401)
  assert.deepEqual(res.body, { message: 'Invalid credentials' })
  assert.equal(compareCalls.length, 1)
  assert.equal(compareCalls[0][0], 'wrong-password')
})

test('login applies a minimum response duration for invalid credentials', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'

  const originalSetTimeout = global.setTimeout
  const timeoutCalls = []
  global.setTimeout = (callback, delay, ...args) => {
    timeoutCalls.push(delay)
    callback(...args)
    return 0
  }

  try {
    const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
      '../utils/prisma': {
        user: {
          findUnique: async () => null
        }
      }
    }))

    const req = {
      body: {
        email: 'missing@example.com',
        password: 'wrong-password'
      }
    }
    const res = createResponse()

    await login(req, res)

    assert.equal(res.statusCode, 401)
    assert.ok(timeoutCalls.some((delay) => delay > 0))
  } finally {
    global.setTimeout = originalSetTimeout
  }
})

test('login enforces captcha before evaluating password after repeated failed attempts', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.JWT_SECRET = 'test-jwt-secret'
  process.env.LOGIN_CAPTCHA_SECRET = 'test-login-captcha-secret'
  const updates = []

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/loginFailures': createLoginFailuresMock(4),
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          email: 'student@example.com',
          password: 'hashed-password',
          role: 'STUDENT',
          isActive: true,
          failedLoginAttempts: 4,
          lockedUntil: null
        }),
        update: async (payload) => {
          updates.push(payload)
          return payload
        }
      }
    }
  }))

  const req = {
    body: {
      email: 'student@example.com',
      password: 'wrong-password'
    }
  }
  const res = createResponse()

  await login(req, res)

  assert.equal(res.statusCode, 401)
  assert.equal(res.body.requiresCaptcha, true)
  assert.equal(res.body.message, 'Please complete the security check to continue.')
  assert.equal(updates.length, 0)
})

test('login returns a captcha challenge after repeated failed attempts below lockout', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.JWT_SECRET = 'test-jwt-secret'
  process.env.LOGIN_CAPTCHA_SECRET = 'test-login-captcha-secret'
  const updates = []

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/loginFailures': createLoginFailuresMock(2),
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          email: 'student@example.com',
          password: 'hashed-password',
          role: 'STUDENT',
          isActive: true,
          failedLoginAttempts: 2,
          lockedUntil: null
        }),
        update: async (payload) => {
          updates.push(payload)
          return payload
        }
      }
    }
  }))

  const req = {
    body: {
      email: 'student@example.com',
      password: 'wrong-password'
    }
  }
  const res = createResponse()

  await login(req, res)

  assert.equal(res.statusCode, 401)
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0].data.failedLoginAttempts, { increment: 1 })
  assert.equal(res.body.requiresCaptcha, true)
  assert.equal(typeof res.body.captchaChallenge?.prompt, 'string')
  assert.equal(typeof res.body.captchaChallenge?.token, 'string')
})

test('login requires a captcha challenge once the failure threshold is reached', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.JWT_SECRET = 'test-jwt-secret'
  process.env.LOGIN_CAPTCHA_SECRET = 'test-login-captcha-secret'
  const userUpdates = []
  const studentUpdates = []

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/loginFailures': createLoginFailuresMock(3),
    '../utils/prisma': {
      user: {
        findUnique: async (...args) => {
          if (args[0]?.where?.email === 'student@example.com') {
            return {
              id: 'user-1',
              email: 'student@example.com',
              password: 'hashed-password',
              role: 'STUDENT',
              isActive: true,
              failedLoginAttempts: 3,
              lockedUntil: null,
              mustChangePassword: false,
              profileCompleted: true
            }
          }

          userUpdates.push(args[0])
          return {
            id: 'user-1',
            name: 'Student User',
            email: 'student@example.com',
            role: 'STUDENT',
            avatar: null,
            mustChangePassword: false,
            profileCompleted: true,
            student: {
              id: 'student-1',
              rollNumber: '23-001',
              semester: 3,
              section: 'A',
              department: 'BCA'
            }
          }
        },
        update: async (payload) => {
          userUpdates.push(payload)
          return payload
        }
      },
      student: {
        update: async (payload) => {
          studentUpdates.push(payload)
          return payload
        }
      }
    },
    'bcryptjs': {
      compare: async () => true,
      hash: async () => 'hashed'
    }
  }))

  const req = {
    body: {
      email: 'student@example.com',
      password: 'Password123'
    }
  }
  const res = createResponse()

  await login(req, res)

  assert.equal(res.statusCode, 401)
  assert.deepEqual(res.body.message, 'Please complete the security check to continue.')
  assert.equal(res.body.requiresCaptcha, true)
  assert.equal(studentUpdates.length, 0)
})

test('login fails closed when captcha is required but signing secret is missing', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.JWT_SECRET = 'test-jwt-secret'
  const originalCaptchaSecret = process.env.LOGIN_CAPTCHA_SECRET
  delete process.env.LOGIN_CAPTCHA_SECRET
  const userUpdates = []

  try {
    const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/loginFailures': createLoginFailuresMock(3),
      '../utils/prisma': {
        user: {
          findUnique: async () => ({
            id: 'user-1',
            email: 'student@example.com',
            password: 'hashed-password',
            role: 'STUDENT',
            isActive: true,
            failedLoginAttempts: 3,
            lockedUntil: null,
            mustChangePassword: false,
            profileCompleted: true
          }),
          update: async (payload) => {
            userUpdates.push(payload)
            return payload
          }
        }
      },
      'bcryptjs': {
        compare: async () => true,
        hash: async () => 'hashed'
      }
    }))

    const req = {
      body: {
        email: 'student@example.com',
        password: 'Password123'
      }
    }
    const res = createResponse()

    await login(req, res)

    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.body, {
      message: 'Login temporarily unavailable. Please contact support.'
    })
    assert.equal(userUpdates.length, 0)
  } finally {
    if (originalCaptchaSecret === undefined) {
      delete process.env.LOGIN_CAPTCHA_SECRET
    } else {
      process.env.LOGIN_CAPTCHA_SECRET = originalCaptchaSecret
    }
  }
})

test('login returns captcha challenge at threshold even when password is incorrect', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.JWT_SECRET = 'test-jwt-secret'
  process.env.LOGIN_CAPTCHA_SECRET = 'test-login-captcha-secret'
  const updates = []

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/loginFailures': createLoginFailuresMock(3),
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          email: 'student@example.com',
          password: 'hashed-password',
          role: 'STUDENT',
          isActive: true,
          failedLoginAttempts: 3,
          lockedUntil: null
        }),
        update: async (payload) => {
          updates.push(payload)
          return payload
        }
      }
    },
    'bcryptjs': {
      compare: async () => false,
      hash: async () => 'hashed'
    }
  }))

  const req = {
    body: {
      email: 'student@example.com',
      password: 'wrong-password'
    }
  }
  const res = createResponse()

  await login(req, res)

  assert.equal(res.statusCode, 401)
  assert.equal(res.body.requiresCaptcha, true)
  assert.equal(res.body.message, 'Please complete the security check to continue.')
  assert.equal(updates.length, 0)
})

test('login blocks requests while the email is locked out', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/loginFailures': createLoginFailuresMock(5, 600),
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          email: 'student@example.com',
          password: 'hashed-password',
          role: 'STUDENT',
          isActive: true,
          failedLoginAttempts: 5,
          lockedUntil: new Date(Date.now() + 60_000)
        })
      }
    }
  }))

  const res = createResponse()
  await login({ body: { email: 'student@example.com', password: 'Password123' } }, res)

  assert.equal(res.statusCode, 401)
  assert.equal(res.body.message, 'Invalid credentials')
  assert.equal(res.body.retryAfter, 600)
})

test('login keeps a locked account closed even with the right password', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  const lockUpdates = []

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          email: 'student@example.com',
          password: 'hashed-password',
          role: 'STUDENT',
          isActive: true,
          failedLoginAttempts: 5,
          lockedUntil: new Date(Date.now() + 60_000)
        }),
        update: async () => ({ failedLoginAttempts: 6 }),
        updateMany: async (payload) => { lockUpdates.push(payload); return { count: 0 } }
      }
    },
    'bcryptjs': { compare: async () => true, hash: async () => 'hashed' }
  }))

  const res = createResponse()
  await login({ body: { email: 'student@example.com', password: 'Password123' } }, res)

  assert.equal(res.statusCode, 401)
  assert.deepEqual(res.body, { message: 'Invalid credentials' })
  assert.equal(lockUpdates.length, 0, 'an active lock is not extended')
})

test('login shows unknown and existing emails the same challenge', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.LOGIN_CAPTCHA_SECRET = 'test-login-captcha-secret'

  const respond = async (foundUser) => {
    const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
      '../utils/loginFailures': createLoginFailuresMock(2),
      '../utils/prisma': {
        user: {
          findUnique: async () => foundUser,
          update: async () => ({ failedLoginAttempts: 1 }),
          updateMany: async () => ({ count: 0 })
        }
      }
    }))
    const res = createResponse()
    await login({ body: { email: 'someone@example.com', password: 'wrong-password' } }, res)
    return { status: res.statusCode, keys: Object.keys(res.body).sort(), requiresCaptcha: res.body.requiresCaptcha }
  }

  const unknown = await respond(null)
  const known = await respond({ id: 'user-1', email: 'someone@example.com', password: 'hashed', role: 'STUDENT', isActive: true, failedLoginAttempts: 0, lockedUntil: null })

  assert.equal(unknown.requiresCaptcha, true)
  assert.deepEqual(unknown, known)
})

test('login counts failures atomically and locks at the threshold', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.LOGIN_CAPTCHA_SECRET = 'test-login-captcha-secret'
  const updates = []
  const lockUpdates = []

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => ({ id: 'user-1', email: 'student@example.com', password: 'hashed', role: 'STUDENT', isActive: true, failedLoginAttempts: 4, lockedUntil: null }),
        update: async (payload) => { updates.push(payload); return { failedLoginAttempts: 5 } },
        updateMany: async (payload) => { lockUpdates.push(payload); return { count: 1 } }
      }
    }
  }))

  const res = createResponse()
  await login({ body: { email: 'student@example.com', password: 'wrong-password' } }, res)

  assert.deepEqual(updates[0].data, { failedLoginAttempts: { increment: 1 } })
  assert.equal(lockUpdates.length, 1)
  assert.ok(lockUpdates[0].data.lockedUntil instanceof Date)
})

test('forgotPassword returns the same generic response when account exists and queues reset email', async () => {
  const userUpdates = []
  const queueCalls = []
  const sendMailCalls = []

  const { forgotPassword } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          name: 'Student User',
          email: 'student@example.com'
        }),
        update: async (payload) => {
          userUpdates.push(payload)
          return payload
        }
      }
    },
    '../utils/mailer': {
      sendMail: (payload) => {
        sendMailCalls.push(payload)
        return Promise.resolve()
      }
    },
    '../jobs/notificationQueue': {
      PASSWORD_RESET_EMAIL_JOB: 'password-reset-email',
      authEmailQueue: {
        add: async (...args) => {
          queueCalls.push(args)
          return { id: 'job-1' }
        }
      }
    }
  }))

  const previousFlag = process.env.ENABLE_PASSWORD_RESET
  process.env.ENABLE_PASSWORD_RESET = 'true'

  try {
    const req = {
      body: { email: 'Student@Example.com' }
    }
    const res = createResponse()

    await forgotPassword(req, res)

    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, {
      message: 'If an account with that email exists, a reset link has been sent.'
    })
    assert.equal(userUpdates.length, 1)
    assert.equal(queueCalls.length, 1)
    assert.equal(queueCalls[0][0], 'password-reset-email')
    assert.equal(queueCalls[0][1].to, 'student@example.com')
    assert.equal(sendMailCalls.length, 0)
  } finally {
    if (previousFlag === undefined) {
      delete process.env.ENABLE_PASSWORD_RESET
    } else {
      process.env.ENABLE_PASSWORD_RESET = previousFlag
    }
  }
})

test('forgotPassword falls back to awaited send when notification queue is unavailable', async () => {
  const sendMailCalls = []

  const { forgotPassword } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          name: 'Student User',
          email: 'student@example.com'
        }),
        update: async (payload) => payload
      }
    },
    '../utils/mailer': {
      sendMail: async (payload) => {
        sendMailCalls.push(payload)
      }
    },
    '../jobs/notificationQueue': {
      PASSWORD_RESET_EMAIL_JOB: 'password-reset-email',
      authEmailQueue: {
        add: async () => null
      }
    }
  }))

  const previousFlag = process.env.ENABLE_PASSWORD_RESET
  process.env.ENABLE_PASSWORD_RESET = 'true'

  try {
    const req = {
      body: { email: 'Student@Example.com' }
    }
    const res = createResponse()

    await forgotPassword(req, res)

    assert.equal(res.statusCode, 200)
    assert.equal(sendMailCalls.length, 1)
  } finally {
    if (previousFlag === undefined) {
      delete process.env.ENABLE_PASSWORD_RESET
    } else {
      process.env.ENABLE_PASSWORD_RESET = previousFlag
    }
  }
})

test('forgotPassword returns the same generic response when account does not exist', async () => {
  const userUpdates = []
  const sendMailCalls = []

  const { forgotPassword } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => null,
        update: async (payload) => {
          userUpdates.push(payload)
          return payload
        }
      }
    },
    '../utils/mailer': {
      sendMail: (payload) => {
        sendMailCalls.push(payload)
        return Promise.resolve()
      }
    }
  }))

  const previousFlag = process.env.ENABLE_PASSWORD_RESET
  process.env.ENABLE_PASSWORD_RESET = 'true'

  try {
    const req = {
      body: { email: 'missing@example.com' }
    }
    const res = createResponse()

    await forgotPassword(req, res)

    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, {
      message: 'If an account with that email exists, a reset link has been sent.'
    })
    assert.equal(userUpdates.length, 0)
    assert.equal(sendMailCalls.length, 0)
  } finally {
    if (previousFlag === undefined) {
      delete process.env.ENABLE_PASSWORD_RESET
    } else {
      process.env.ENABLE_PASSWORD_RESET = previousFlag
    }
  }
})

test('verifyEmail marks the user verified and keeps the token idempotent until expiry', async () => {
  const userUpdates = []
  const { verifyEmail } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findFirst: async (payload) => {
          assert.equal(payload.where.emailVerificationToken, 'hashed-token')
          return {
            id: 'user-1',
            emailVerified: false,
            emailVerificationExpiry: new Date(Date.now() + 60_000)
          }
        },
        update: async (payload) => {
          userUpdates.push(payload)
          return {}
        }
      }
    },
    '../utils/emailVerification': {
      createEmailVerificationToken: () => ({
        token: 'raw-token',
        tokenHash: 'hashed-token',
        expiresAt: new Date(Date.now() + 86_400_000)
      }),
      hashEmailVerificationToken: () => 'hashed-token',
      sendEmailVerificationEmail: async () => true
    }
  }))

  const req = { params: { token: 'raw-token' } }
  const res = createResponse()

  await verifyEmail(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body, { message: 'Email verified successfully' })
  assert.deepEqual(userUpdates[0].data, {
    emailVerified: true,
    emailVerificationToken: null,
    emailVerificationExpiry: null
  })
})

test('verifyEmail returns success for an already verified user with a valid token', async () => {
  const userUpdates = []
  const { verifyEmail } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'user-1',
          emailVerified: true,
          emailVerificationExpiry: new Date(Date.now() + 60_000)
        }),
        update: async (payload) => {
          userUpdates.push(payload)
          return {}
        }
      }
    },
    '../utils/emailVerification': {
      hashEmailVerificationToken: () => 'hashed-token'
    }
  }))

  const req = { params: { token: 'raw-token' } }
  const res = createResponse()

  await verifyEmail(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body, { message: 'Email verified successfully' })
  assert.equal(userUpdates.length, 0)
})

test('resendVerification regenerates the token and sends a verification email', async () => {
  const userUpdates = []
  const sentEmails = []
  const expiresAt = new Date(Date.now() + 86_400_000)
  const { resendVerification } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async (payload) => {
          assert.equal(payload.where.email, 'student@example.com')
          return {
            id: 'user-1',
            name: 'Student One',
            email: 'student@example.com',
            emailVerified: false,
            deletedAt: null
          }
        },
        update: async (payload) => {
          userUpdates.push(payload)
          return {}
        }
      }
    },
    '../utils/emailVerification': {
      createEmailVerificationToken: () => ({
        token: 'new-token',
        tokenHash: 'new-token-hash',
        expiresAt
      }),
      hashEmailVerificationToken: () => 'unused',
      sendEmailVerificationEmail: async (payload) => {
        sentEmails.push(payload)
        return true
      }
    }
  }))

  const req = { body: { email: 'Student@Example.com' } }
  const res = createResponse()

  await resendVerification(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body, { message: 'If this email needs verification, a new link has been sent.' })
  assert.deepEqual(userUpdates[0].data, {
    emailVerificationToken: 'new-token-hash',
    emailVerificationExpiry: expiresAt
  })
  assert.deepEqual(sentEmails[0], {
    email: 'student@example.com',
    name: 'Student One',
    token: 'new-token',
    userId: 'user-1'
  })
})

test('resetPassword rejects a reset token that another request already consumed', async () => {
  const transactionCalls = []

  const { resetPassword } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/security': {
      hashPassword: async () => 'hashed-new-password',
      getRequiredSecret: () => 'test-secret',
      isKnownWeakPassword: () => false
    },
    '../utils/prisma': {
      user: {
        findFirst: async () => ({ id: 'user-1', email: 'student@example.com' })
      },
      $transaction: async (callback) => callback({
        user: {
          updateMany: async (payload) => {
            transactionCalls.push({ type: 'user.updateMany', payload })
            return { count: 0 }
          }
        },
        refreshToken: {
          updateMany: async (payload) => {
            transactionCalls.push({ type: 'refreshToken.updateMany', payload })
            return { count: 0 }
          }
        }
      })
    }
  }))

  const previousFlag = process.env.ENABLE_PASSWORD_RESET
  process.env.ENABLE_PASSWORD_RESET = 'true'

  try {
    const res = createResponse()
    await resetPassword({ body: { token: 'raced-reset-token', password: 'Password123' } }, res)

    assert.equal(res.statusCode, 400)
    assert.deepEqual(transactionCalls.map((call) => call.type), ['user.updateMany'])
  } finally {
    if (previousFlag === undefined) {
      delete process.env.ENABLE_PASSWORD_RESET
    } else {
      process.env.ENABLE_PASSWORD_RESET = previousFlag
    }
  }
})

test('resetPassword revokes existing refresh tokens inside the password reset transaction', async () => {
  const transactionCalls = []
  const clearedCounters = []

  const { resetPassword } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/loginFailures': {
      getLoginFailures: async () => ({ count: 0 }),
      recordLoginFailure: async () => ({ count: 1 }),
      clearLoginFailures: async (email) => { clearedCounters.push(email) }
    },
    '../utils/security': {
      hashPassword: async () => 'hashed-new-password',
      getRequiredSecret: () => 'test-secret',
      isKnownWeakPassword: () => false
    },
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'user-1',
          email: 'student@example.com'
        })
      },
      $transaction: async (callback) => callback({
        user: {
          updateMany: async (payload) => {
            transactionCalls.push({ type: 'user.updateMany', payload })
            return { count: 1 }
          }
        },
        refreshToken: {
          updateMany: async (payload) => {
            transactionCalls.push({ type: 'refreshToken.updateMany', payload })
            return { count: 2 }
          }
        }
      })
    }
  }))

  const previousFlag = process.env.ENABLE_PASSWORD_RESET
  process.env.ENABLE_PASSWORD_RESET = 'true'

  try {
    const req = {
      body: {
        token: 'valid-reset-token',
        password: 'Password123'
      }
    }
    const res = createResponse()

    await resetPassword(req, res)

    assert.equal(res.statusCode, 200)
    assert.equal(transactionCalls.length, 2)
    assert.equal(transactionCalls[0].type, 'user.updateMany')
    assert.equal(transactionCalls[0].payload.where.passwordResetTokenHash !== undefined, true)
    assert.equal(transactionCalls[1].type, 'refreshToken.updateMany')
    assert.equal(transactionCalls[1].payload.where.userId, 'user-1')
    assert.ok(transactionCalls[1].payload.data.revokedAt instanceof Date)
    assert.ok(transactionCalls[0].payload.data.passwordChangedAt instanceof Date)
    // The per-email sign-in lockout is cleared with the account's, so the
    // new password works at once.
    assert.deepEqual(clearedCounters, ['student@example.com'])
  } finally {
    if (previousFlag === undefined) {
      delete process.env.ENABLE_PASSWORD_RESET
    } else {
      process.env.ENABLE_PASSWORD_RESET = previousFlag
    }
  }
})

test('changePassword rejects using the same current password', async () => {
  const userUpdates = []

  const { changePassword } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          password: 'hashed-password',
          role: 'STUDENT',
          email: 'student@example.com',
          name: 'Student User',
          mustChangePassword: true
        }),
        update: async (payload) => {
          userUpdates.push(payload)
          return payload
        }
      }
    },
    'bcryptjs': {
      compare: async (submittedValue) => submittedValue === 'Testpass1234',
      hash: async () => 'hashed'
    }
  }))

  const req = {
    user: {
      id: 'user-1',
      role: 'STUDENT'
    },
    body: {
      currentPassword: 'Testpass1234',
      newPassword: 'Testpass1234'
    }
  }
  const res = createResponse()

  await changePassword(req, res)

  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.body, {
    message: 'New password must be different from your current password'
  })
  assert.equal(userUpdates.length, 0)
})

test('changePassword updates passwordChangedAt when password is changed', async () => {
  const userUpdates = []

  const { changePassword } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/security': {
      hashPassword: async () => 'hashed-new-password',
      getRequiredSecret: () => 'test-secret',
      isKnownWeakPassword: () => false
    },
    '../utils/prisma': {
      $transaction: async function (fn) { return fn(this) },
      refreshToken: { updateMany: async () => ({ count: 1 }) },
      user: {
        findUnique: async () => ({
          id: 'user-1',
          password: 'hashed-password',
          role: 'STUDENT',
          email: 'student@example.com',
          name: 'Student User',
          mustChangePassword: true
        }),
        updateMany: async (payload) => {
          userUpdates.push(payload)
          return { count: 1 }
        }
      }
    },
    'bcryptjs': {
      compare: async (submittedValue) => submittedValue === 'CurrentPass123',
      hash: async () => 'hashed'
    }
  }))

  const req = {
    user: {
      id: 'user-1',
      role: 'STUDENT'
    },
    body: {
      currentPassword: 'CurrentPass123',
      newPassword: 'NewPass123'
    }
  }
  const res = createResponse()

  await changePassword(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(userUpdates.length, 1)
  assert.equal(userUpdates[0].data.password, 'hashed-new-password')
  assert.ok(userUpdates[0].data.passwordChangedAt instanceof Date)
  assert.equal(userUpdates[0].data.passwordResetTokenHash, null)
  assert.equal(userUpdates[0].data.passwordResetExpiresAt, null)
})

test('register blocks self-registration when OPEN_REGISTRATION is disabled', async () => {
  const previousOpenRegistration = process.env.OPEN_REGISTRATION
  process.env.OPEN_REGISTRATION = 'false'

  try {
    const { register } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks())

    const req = {
      body: {
        name: 'Student User',
        email: 'student@example.com',
        password: 'Password123'
      }
    }
    const res = createResponse()

    await register(req, res)

    assert.equal(res.statusCode, 403)
    assert.deepEqual(res.body, {
      message: 'Self-registration is disabled. Please apply through the student intake form.'
    })
  } finally {
    if (previousOpenRegistration === undefined) {
      delete process.env.OPEN_REGISTRATION
    } else {
      process.env.OPEN_REGISTRATION = previousOpenRegistration
    }
  }
})

test('register blocks self-registration even when OPEN_REGISTRATION is enabled', async () => {
  const previousOpenRegistration = process.env.OPEN_REGISTRATION
  process.env.OPEN_REGISTRATION = 'true'

  try {
    const { register } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks())

    const req = {
      body: {
        name: 'Student User',
        email: 'student@example.com',
        password: 'Password123'
      }
    }
    const res = createResponse()

    await register(req, res)

    assert.equal(res.statusCode, 403)
    assert.deepEqual(res.body, {
      message: 'Self-registration is disabled. Please apply through the student intake form.'
    })
  } finally {
    if (previousOpenRegistration === undefined) {
      delete process.env.OPEN_REGISTRATION
    } else {
      process.env.OPEN_REGISTRATION = previousOpenRegistration
    }
  }
})

test('auth dateOfBirth schemas parse strict YYYY-MM-DD values into Date objects', () => {
  const { schemas } = require(resolveFromTest('src', 'validators', 'schemas.js'))

  const completeProfileBody = schemas.auth.completeProfile.body.parse({
    phone: '9800000000',
    fatherName: 'Father',
    motherName: 'Mother',
    fatherPhone: '9800000001',
    motherPhone: '9800000002',
    bloodGroup: 'A+',
    localGuardianName: 'Guardian',
    localGuardianAddress: 'Kathmandu',
    localGuardianPhone: '9800000003',
    permanentAddress: 'Bhaktapur',
    temporaryAddress: 'Lalitpur',
    dateOfBirth: '2005-01-01',
    section: 'A'
  })

  assert.ok(completeProfileBody.dateOfBirth instanceof Date)
  assert.equal(completeProfileBody.dateOfBirth.toISOString(), '2005-01-01T00:00:00.000Z')

  const reparsedIntakeBody = schemas.auth.studentIntake.body.parse({
    fullName: 'Student User',
    email: 'student@example.com',
    phone: '9800000000',
    fatherName: 'Father',
    motherName: 'Mother',
    fatherPhone: '9800000001',
    motherPhone: '9800000002',
    bloodGroup: 'A+',
    localGuardianName: 'Guardian',
    localGuardianAddress: 'Kathmandu',
    localGuardianPhone: '9800000003',
    permanentAddress: 'Bhaktapur',
    temporaryAddress: 'Lalitpur',
    dateOfBirth: completeProfileBody.dateOfBirth,
    preferredDepartment: 'BCA'
  })

  assert.ok(reparsedIntakeBody.dateOfBirth instanceof Date)
  assert.equal(reparsedIntakeBody.dateOfBirth.toISOString(), '2005-01-01T00:00:00.000Z')
})

test('auth dateOfBirth schemas reject invalid and out-of-range values', () => {
  const { schemas } = require(resolveFromTest('src', 'validators', 'schemas.js'))

  assert.throws(() => schemas.auth.updateProfile.body.parse({
    dateOfBirth: 'not-a-date'
  }))

  assert.throws(() => schemas.auth.studentIntake.body.parse({
    fullName: 'Student User',
    email: 'student@example.com',
    phone: '9800000000',
    fatherName: 'Father',
    motherName: 'Mother',
    fatherPhone: '9800000001',
    motherPhone: '9800000002',
    bloodGroup: 'A+',
    localGuardianName: 'Guardian',
    localGuardianAddress: 'Kathmandu',
    localGuardianPhone: '9800000003',
    permanentAddress: 'Bhaktapur',
    temporaryAddress: 'Lalitpur',
    dateOfBirth: '1919-12-31',
    preferredDepartment: 'BCA'
  }))
})

test('auth changePassword schema rejects known weak passwords even when format rules pass', () => {
  const { schemas } = require(resolveFromTest('src', 'validators', 'schemas.js'))

  assert.throws(() => schemas.auth.changePassword.body.parse({
    currentPassword: 'CurrentPass123',
    newPassword: 'Student123'
  }))
})

test('completeProfile enforces required fields server-side before updating profileCompleted', async () => {
  const userUpdates = []
  const studentUpdates = []

  const { completeProfile } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          userId: 'user-1'
        }),
        update: async (payload) => {
          studentUpdates.push(payload)
          return payload
        }
      },
      user: {
        update: async (payload) => {
          userUpdates.push(payload)
          return payload
        }
      },
      $transaction: async (operations) => Promise.all(operations)
    }
  }))

  const req = {
    user: {
      id: 'user-1',
      role: 'STUDENT'
    },
    body: {
      phone: '9800000000',
      fatherName: ' ',
      motherName: 'Mother',
      fatherPhone: '9800000001',
      motherPhone: '9800000002',
      bloodGroup: 'A+',
      localGuardianName: 'Guardian',
      localGuardianAddress: 'Kathmandu',
      localGuardianPhone: '9800000003',
      permanentAddress: 'Bhaktapur',
      temporaryAddress: 'Lalitpur',
      dateOfBirth: '2005-01-01',
      section: 'A'
    }
  }
  const res = createResponse()

  await completeProfile(req, res)

  assert.equal(res.statusCode, 400)
  assert.equal(res.body.message, 'Validation failed')
  assert.equal(userUpdates.length, 0)
  assert.equal(studentUpdates.length, 0)
})

test('material fileUrl schema allows public https URLs and rejects unsafe URLs', () => {
  const { schemas } = require(resolveFromTest('src', 'validators', 'schemas.js'))

  const parsed = schemas.materials.create.body.parse({
    title: 'Week 1 Notes',
    description: 'Introduction handout',
    fileUrl: 'https://cdn.example.com/materials/week-1.pdf',
    subjectId: '550e8400-e29b-41d4-a716-446655440000'
  })

  assert.equal(parsed.fileUrl, 'https://cdn.example.com/materials/week-1.pdf')

  assert.throws(() => schemas.materials.create.body.parse({
    title: 'Week 1 Notes',
    description: 'Introduction handout',
    fileUrl: 'javascript:alert(1)',
    subjectId: '550e8400-e29b-41d4-a716-446655440000'
  }))

  assert.throws(() => schemas.materials.create.body.parse({
    title: 'Week 1 Notes',
    description: 'Introduction handout',
    fileUrl: 'http://169.254.169.254/latest/meta-data/',
    subjectId: '550e8400-e29b-41d4-a716-446655440000'
  }))

  assert.throws(() => schemas.materials.create.body.parse({
    title: 'Week 1 Notes',
    description: 'Introduction handout',
    fileUrl: 'https://192.168.1.10/private.pdf',
    subjectId: '550e8400-e29b-41d4-a716-446655440000'
  }))
})

test('submitStudentIntake returns a generic response when a matching user already exists', async () => {
  const originalNow = Date.now
  const originalSetTimeout = global.setTimeout
  const timeoutDelays = []

  Date.now = (() => {
    const values = [1000, 1000]
    return () => values.shift() ?? 1000
  })()
  global.setTimeout = (callback, delay, ...args) => {
    timeoutDelays.push(delay)
    callback(...args)
    return 0
  }

  const { submitStudentIntake } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => null
      },
      user: {
        findUnique: async () => ({
          id: 'user-1',
          email: 'student@example.com'
        })
      }
    },
    '../utils/security': {
      hashPassword: async () => 'hashed-password',
      getRequiredSecret: () => 'test-secret'
    }
  }))

  const req = {
    body: {
      fullName: 'Student User',
      email: 'student@example.com',
      phone: '9800000000',
      fatherName: 'Father',
      motherName: 'Mother',
      fatherPhone: '9800000001',
      motherPhone: '9800000002',
      bloodGroup: 'A+',
      localGuardianName: 'Guardian',
      localGuardianAddress: 'Kathmandu',
      localGuardianPhone: '9800000003',
      permanentAddress: 'Bhaktapur',
      temporaryAddress: 'Lalitpur',
      dateOfBirth: '2005-01-01',
      preferredDepartment: 'BCA'
    }
  }
  const res = createResponse()

  try {
    await submitStudentIntake(req, res)

    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, {
      message: 'If this email is eligible, you will receive further instructions.'
    })
    assert.deepEqual(timeoutDelays, [75])
  } finally {
    Date.now = originalNow
    global.setTimeout = originalSetTimeout
  }
})

test('submitStudentIntake creates an application when the matching user is soft deleted', async () => {
  const upsertCalls = []
  const { submitStudentIntake } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => null,
        create: async (payload) => {
          upsertCalls.push(payload)
          return payload
        }
      },
      user: {
        findUnique: async () => ({
          deletedAt: new Date()
        })
      }
    }
  }))

  const req = {
    body: {
      fullName: 'Student User',
      email: 'student@example.com',
      phone: '9800000000',
      fatherName: 'Father',
      motherName: 'Mother',
      fatherPhone: '9800000001',
      motherPhone: '9800000002',
      bloodGroup: 'A+',
      localGuardianName: 'Guardian',
      localGuardianAddress: 'Kathmandu',
      localGuardianPhone: '9800000003',
      permanentAddress: 'Bhaktapur',
      temporaryAddress: 'Lalitpur',
      dateOfBirth: '2005-01-01',
      preferredDepartment: 'BCA'
    }
  }
  const res = createResponse()

  await submitStudentIntake(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(upsertCalls.length, 1)
  assert.equal(upsertCalls[0].data.email, 'student@example.com')
  assert.equal(upsertCalls[0].data.preferredDepartment, 'BCA')
})

test('logout does not run token revocation when no refresh token is provided', async () => {
  const updateManyCalls = []
  const { logout } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      refreshToken: {
        updateMany: async (payload) => {
          updateManyCalls.push(payload)
          return { count: 0 }
        }
      }
    },
    '../utils/token': {
      signAccessToken: () => 'access-token',
      signRefreshToken: () => 'refresh-token',
      verifyRefreshToken: () => ({ id: 'user-1' }),
      hashToken: (value) => `hash:${value}`,
      getRefreshTokenExpiry: () => new Date(),
      getCookieSecurity: () => false,
      getRefreshCookieOptions: () => ({}),
      getAccessCookieOptions: () => ({}),
      ACCESS_TOKEN_COOKIE_NAME: 'accessToken'
    }
  }))

  const req = {
    get: () => '',
    body: {},
    cookies: {},
    ip: '127.0.0.1'
  }
  const res = createResponse()

  await logout(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body, { message: 'Logged out successfully', code: 'SIGNED_OUT' })
  assert.equal(updateManyCalls.length, 0)
})

test('logout revokes the current access token jti when bearer token is provided', async () => {
  let revokeCalledWith
  const { logout } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null,
      revokeAccessTokenFromRequest: async (req) => {
        revokeCalledWith = req.headers.authorization
        return true
      },
      revokeAllAccessTokensForUser: async () => 0,
      trackAccessToken: async () => false
    },
    '../utils/prisma': {
      refreshToken: {
        updateMany: async () => ({ count: 0 })
      }
    }
  }))

  const req = {
    get: () => '',
    body: {},
    cookies: {},
    headers: {
      authorization: 'Bearer access-token-with-jti'
    },
    ip: '127.0.0.1'
  }
  const res = createResponse()

  await logout(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(revokeCalledWith, 'Bearer access-token-with-jti')
})

test('login hides suspension reasons from the response', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  const warnCalls = []

  const { login } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          email: 'student@example.com',
          password: 'hashed-password',
          role: 'STUDENT',
          isActive: false,
          suspensionReason: 'Under investigation for plagiarism in BIT234',
          failedLoginAttempts: 0,
          lockedUntil: null
        })
      }
    },
    'bcryptjs': {
      compare: async () => true,
      hash: async () => 'hashed'
    },
    '../utils/logger': {
      info: () => {},
      error: () => {},
      warn: (...args) => {
        warnCalls.push(args)
      }
    },
    '../utils/security': {
      hashPassword: async () => 'hashed-password',
      getRequiredSecret: () => 'test-secret'
    }
  }))

  const req = {
    body: {
      email: 'student@example.com',
      password: 'Password123'
    }
  }
  const res = createResponse()

  await login(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'Your account has been disabled. Please contact the administration.'
  })
  assert.equal(warnCalls.length, 1)
  assert.equal(warnCalls[0][0], 'Suspended user login blocked')
  assert.deepEqual(warnCalls[0][1], {
    userId: 'user-1',
    email: 'student@example.com'
  })
})

test('updateProfile blocks students from changing their own section', async () => {
  const userUpdates = []
  const studentUpdates = []

  const { updateProfile } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        update: async (payload) => {
          userUpdates.push(payload)
          return { id: 'user-1' }
        },
        findUnique: async () => ({
          id: 'user-1',
          name: 'Student User',
          email: 'student@example.com',
          role: 'STUDENT',
          phone: '9800000000',
          address: 'Kathmandu',
          avatar: null,
          createdAt: new Date('2026-04-14T00:00:00.000Z'),
          mustChangePassword: false,
          profileCompleted: true,
          student: {
            id: 'student-1',
            rollNumber: '23-001',
            semester: 3,
            section: 'A',
            department: 'BCA'
          },
          instructor: null,
          coordinator: null
        })
      },
      student: {
        update: async (payload) => {
          studentUpdates.push(payload)
          return { id: 'student-1' }
        }
      }
    }
  }))

  const req = {
    user: { id: 'user-1', role: 'STUDENT' },
    body: {
      phone: '9800000000',
      section: 'B'
    }
  }
  const res = createResponse()

  await updateProfile(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'Students cannot update their section through profile settings'
  })
  assert.equal(userUpdates.length, 0)
  assert.equal(studentUpdates.length, 0)
})

test('updateProfile ignores section updates for non-student roles', async () => {
  const userUpdates = []
  const studentUpdates = []

  const { updateProfile } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        update: async (payload) => {
          userUpdates.push(payload)
          return { id: 'user-1' }
        },
        findUnique: async () => ({
          id: 'user-1',
          name: 'Instructor User',
          email: 'instructor@example.com',
          role: 'INSTRUCTOR',
          phone: '9800000000',
          address: 'Kathmandu',
          avatar: null,
          createdAt: new Date('2026-04-14T00:00:00.000Z'),
          mustChangePassword: false,
          profileCompleted: true,
          student: null,
          instructor: {
            id: 'instructor-1',
            department: 'BCA',
            departments: ['BCA']
          },
          coordinator: null
        })
      },
      student: {
        update: async (payload) => {
          studentUpdates.push(payload)
          return { id: 'student-1' }
        }
      }
    }
  }))

  const req = {
    user: { id: 'user-1', role: 'INSTRUCTOR' },
    body: {
      phone: '9800000000',
      section: 'B'
    }
  }
  const res = createResponse()

  await updateProfile(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body.message, 'Profile updated successfully!')
  assert.equal(userUpdates.length, 1)
  assert.equal(studentUpdates.length, 0)
})

test('updateProfile maps temporaryAddress as canonical address when both address and temporaryAddress are provided', async () => {
  const userUpdates = []
  const studentUpdates = []

  const { updateProfile } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        update: async (payload) => {
          userUpdates.push(payload)
          return { id: 'user-1' }
        },
        findUnique: async () => ({
          id: 'user-1',
          name: 'Student User',
          email: 'student@example.com',
          role: 'STUDENT',
          phone: '9800000000',
          address: 'Old Address',
          avatar: null,
          createdAt: new Date('2026-04-14T00:00:00.000Z'),
          mustChangePassword: false,
          profileCompleted: true,
          student: {
            id: 'student-1',
            rollNumber: '23-001',
            semester: 3,
            section: 'A',
            department: 'BCA'
          },
          instructor: null,
          coordinator: null
        })
      },
      student: {
        update: async (payload) => {
          studentUpdates.push(payload)
          return { id: 'student-1' }
        }
      }
    }
  }))

  const req = {
    user: { id: 'user-1', role: 'STUDENT' },
    body: {
      phone: '9800000000',
      address: 'Permanent Address',
      temporaryAddress: 'Temporary Address'
    }
  }
  const res = createResponse()

  await updateProfile(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(userUpdates.length, 1)
  assert.equal(studentUpdates.length, 1)
  assert.equal(userUpdates[0].data.address, 'Temporary Address')
  assert.equal(studentUpdates[0].data.temporaryAddress, 'Temporary Address')
})

test('refresh revokes all active sessions when a rotated refresh token is replayed', async () => {
  const userUpdates = []
  const revocationCalls = []
  const updateManyCalls = []
  const warnCalls = []
  const auditCalls = []

  const { refresh } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      async $transaction (fn) { return fn(this) },
      user: {
        update: async (payload) => { userUpdates.push(payload); return {} }
      },
      refreshToken: {
        findUnique: async () => ({
          id: 'session-1',
          userId: 'user-1',
          revokedAt: new Date('2026-04-14T09:00:00.000Z'),
          rotatedAt: new Date('2026-04-14T09:00:00.000Z'),
          reuseDetectedAt: null,
          expiresAt: new Date('2026-04-20T09:00:00.000Z'),
          user: {
            id: 'user-1',
            role: 'STUDENT',
            isActive: true
          }
        }),
        findMany: async () => [{ id: 'session-2', familyId: 'family-2' }, { id: 'session-3', familyId: null }],
        updateMany: async (payload) => {
          updateManyCalls.push(payload)
          return { count: payload.where.reuseDetectedAt === null ? 1 : 2 }
        }
      }
    },
    '../utils/accessTokenRevocation': {
      revokeAccessTokenFromRequest: async () => true,
      revokeAllAccessTokensForUser: async (userId) => { revocationCalls.push(['user', userId]); return 2 },
      revokeSessions: async (ids) => { revocationCalls.push(['sessions', ids]); return ids.length },
      getRequestSessionId: () => null,
      trackAccessToken: async () => true
    },
    '../utils/logger': {
      info: () => {},
      error: () => {},
      warn: (...args) => {
        warnCalls.push(args)
      }
    },
    '../utils/audit': {
      recordAuditLog: async (payload) => {
        auditCalls.push(payload)
      }
    },
    '../utils/token': {
      signAccessToken: () => 'access-token',
      signRefreshToken: () => 'new-refresh-token',
      verifyRefreshToken: () => ({ id: 'user-1', role: 'STUDENT' }),
      hashToken: () => 'replayed-hash',
      getRefreshTokenExpiry: () => new Date(),
      getCookieSecurity: () => false,
      getRefreshCookieOptions: () => ({ path: '/api/v1/auth', httpOnly: true }),
      getAccessCookieOptions: () => ({ path: '/api/v1', httpOnly: true }),
      ACCESS_TOKEN_COOKIE_NAME: 'accessToken'
    }
  }))

  const req = {
    cookies: {
      refreshToken: 'stolen-refresh-token'
    },
    ip: '203.0.113.10',
    get: (name) => name === 'user-agent' ? 'Replay Bot' : undefined
  }
  const res = createResponse()

  await refresh(req, res)

  assert.equal(res.statusCode, 401)
  assert.deepEqual(res.body, { message: 'Refresh token is invalid or expired' })
  assert.equal(updateManyCalls.length, 2)
  // The replay is claimed once, then every active session is revoked.
  assert.deepEqual(updateManyCalls[0].where, { id: 'session-1', reuseDetectedAt: null })
  assert.deepEqual(updateManyCalls[1].where, {
    userId: 'user-1',
    revokedAt: null
  })
  assert.equal(warnCalls.length, 1)
  assert.equal(warnCalls[0][0], 'Refresh token reuse detected; revoked all active sessions')
  assert.deepEqual(warnCalls[0][1], {
    userId: 'user-1',
    sessionId: 'session-1',
    ipAddress: '203.0.113.10',
    userAgent: 'Replay Bot'
  })
  assert.equal(auditCalls.length, 1)
  assert.equal(auditCalls[0].action, 'AUTH_REFRESH_TOKEN_REUSE_DETECTED')
  // A database cutoff refuses every earlier token even if Redis loses the records.
  assert.equal(userUpdates.length, 1)
  assert.deepEqual(userUpdates[0].where, { id: 'user-1' })
  assert.ok(userUpdates[0].data.sessionsRevokedAt instanceof Date)
  // Access tokens already issued, and every sign-in session, are refused too.
  assert.deepEqual(revocationCalls, [
    ['user', 'user-1'],
    ['sessions', ['session-1', 'family-2', 'session-3']]
  ])
  assert.equal(res.cookies[0][0], 'clearCookie')
  assert.equal(res.cookies[0][1], 'refreshToken')
})

const loadRefreshWithStoredToken = (storedToken, { claimCount = 1 } = {}) => {
  const calls = { userUpdates: [], updateMany: [], revocations: [] }
  const { refresh } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      async $transaction (fn) { return fn(this) },
      user: {
        update: async (payload) => { calls.userUpdates.push(payload); return {} }
      },
      refreshToken: {
        findUnique: async () => ({
          id: 'session-1',
          userId: 'user-1',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          user: { id: 'user-1', role: 'STUDENT', isActive: true },
          ...storedToken
        }),
        findMany: async () => [{ id: 'session-2', familyId: 'family-2' }],
        updateMany: async (payload) => {
          calls.updateMany.push(payload)
          return { count: payload.where.reuseDetectedAt === null ? claimCount : 1 }
        }
      }
    },
    '../utils/accessTokenRevocation': {
      revokeAccessTokenFromRequest: async () => true,
      revokeAllAccessTokensForUser: async (userId) => { calls.revocations.push(['user', userId]); return 1 },
      revokeSessions: async (ids) => { calls.revocations.push(['sessions', ids]); return ids.length },
      getRequestSessionId: () => null,
      trackAccessToken: async () => true
    },
    '../utils/audit': { recordAuditLog: async () => {} },
    '../utils/token': {
      signAccessToken: () => 'access-token',
      signRefreshToken: () => 'new-refresh-token',
      verifyRefreshToken: () => ({ id: 'user-1', role: 'STUDENT' }),
      hashToken: () => 'replayed-hash',
      getRefreshTokenExpiry: () => new Date(),
      getCookieSecurity: () => false,
      getRefreshCookieOptions: () => ({ path: '/api/v1/auth', httpOnly: true }),
      getAccessCookieOptions: () => ({ path: '/api/v1', httpOnly: true }),
      ACCESS_TOKEN_COOKIE_NAME: 'accessToken'
    }
  }))
  return { refresh, calls }
}

test('refresh contains a replayed rotated token only once', async () => {
  // The replay was already contained: presenting the token again must not end
  // the sessions the user started since.
  const { refresh, calls } = loadRefreshWithStoredToken({
    revokedAt: new Date(),
    rotatedAt: new Date(),
    reuseDetectedAt: new Date()
  }, { claimCount: 0 })
  const res = createResponse()

  await refresh({ cookies: { refreshToken: 'stolen-refresh-token' }, ip: '203.0.113.10', get: () => undefined }, res)

  assert.equal(res.statusCode, 401)
  assert.equal(calls.updateMany.length, 1)
  assert.equal(calls.userUpdates.length, 0)
  assert.deepEqual(calls.revocations, [])
})

test('refresh refuses a token revoked by logout without ending other sessions', async () => {
  const { refresh, calls } = loadRefreshWithStoredToken({ revokedAt: new Date(), rotatedAt: null, reuseDetectedAt: null })
  const res = createResponse()

  await refresh({ cookies: { refreshToken: 'old-refresh-token' }, ip: '203.0.113.10', get: () => undefined }, res)

  assert.equal(res.statusCode, 401)
  assert.equal(calls.updateMany.length, 0)
  assert.equal(calls.userUpdates.length, 0)
  assert.deepEqual(calls.revocations, [])
})

test('refresh rejects mobile-marked requests on the web cookie endpoint', async () => {
  let verifyCalled = false
  const { refresh } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/token': {
      signAccessToken: () => 'access-token',
      signRefreshToken: () => 'new-refresh-token',
      verifyRefreshToken: () => {
        verifyCalled = true
        return { id: 'user-1', role: 'STUDENT' }
      },
      hashToken: () => 'hash',
      getRefreshTokenExpiry: () => new Date(),
      getRefreshCookieOptions: () => ({ path: '/api/v1/auth', httpOnly: true })
    }
  }))

  const req = {
    cookies: {
      refreshToken: 'web-refresh-token'
    },
    get: (name) => name.toLowerCase() === 'x-client-type' ? 'mobile' : undefined
  }
  const res = createResponse()

  await refresh(req, res)

  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.body, { message: 'Use /auth/refresh/mobile for mobile clients.' })
  assert.equal(verifyCalled, false)
})

test('refreshMobile rotates only the body refresh token and does not set a cookie', async () => {
  const findUniqueCalls = []
  const updateManyCalls = []
  const createCalls = []

  const { refreshMobile } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      refreshToken: {
        findUnique: async (payload) => {
          findUniqueCalls.push(payload)
          return {
            id: 'session-1',
            userId: 'user-1',
            revokedAt: null,
            expiresAt: new Date('2099-05-02T09:00:00.000Z'),
            user: {
              id: 'user-1',
              name: 'Student One',
              email: 'student@example.com',
              role: 'STUDENT',
              isActive: true,
              mustChangePassword: false,
              profileCompleted: true
            }
          }
        }
      },
      $transaction: async (callback) => callback({
        user: { findUnique: async () => ({ id: 'user-1', isActive: true }) },
        refreshToken: {
          updateMany: async (payload) => {
            updateManyCalls.push(payload)
            return { count: 1 }
          },
          findUnique: async () => ({ id: 'session-1', familyId: 'family-1' }),
          create: async (payload) => {
            createCalls.push(payload)
            return { id: 'session-2' }
          }
        }
      })
    },
    '../utils/token': {
      signAccessToken: () => 'new-access-token',
      signRefreshToken: () => 'new-refresh-token',
      verifyRefreshToken: (token) => {
        assert.equal(token, 'body-refresh-token')
        return { id: 'user-1', role: 'STUDENT' }
      },
      hashToken: (token) => `hash:${token}`,
      getRefreshTokenExpiry: () => new Date('2099-05-31T09:00:00.000Z'),
      getCookieSecurity: () => false,
      getRefreshCookieOptions: () => ({ path: '/api/v1/auth', httpOnly: true })
    }
  }))

  const req = {
    body: {
      refreshToken: 'body-refresh-token'
    },
    cookies: {
      refreshToken: 'cookie-refresh-token'
    },
    ip: '203.0.113.10',
    get: (name) => name === 'user-agent' ? 'Mobile App' : undefined
  }
  const res = createResponse()

  await refreshMobile(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.accessToken, 'new-access-token')
  assert.equal(res.body.refreshToken, 'new-refresh-token')
  assert.equal(findUniqueCalls[0].where.tokenHash, 'hash:body-refresh-token')
  assert.equal(updateManyCalls[0].where.tokenHash, 'hash:body-refresh-token')
  assert.equal(createCalls[0].data.tokenHash, 'hash:new-refresh-token')
  assert.equal(createCalls[0].data.familyId, 'family-1', 'the successor stays in the sign-in family')
  assert.deepEqual(res.cookies, [])
})

test('allowRoles blocks unauthorized roles with 403', async () => {
  const { allowRoles } = loadWithMocks(resolveFromTest('src', 'middleware', 'auth.middleware.js'), {
    '../utils/prisma': {
      user: {
        findUnique: async () => null
      }
    },
    '../utils/logger': {
      error: () => {}
    }
  })

  const middleware = allowRoles('ADMIN', 'COORDINATOR')
  const req = { user: { role: 'STUDENT' } }
  const res = createResponse()
  let nextCalled = false

  middleware(req, res, () => {
    nextCalled = true
  })

  assert.equal(nextCalled, false)
  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'Access denied. Only ADMIN, COORDINATOR can do this.'
  })
})

test('getAdminStats returns fresh server-side aggregate counts', async () => {
  let userCountCalls = 0
  let subjectCountCalls = 0
  const countWheres = []
  const { getAdminStats } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        count: async ({ where } = {}) => {
          userCountCalls += 1
          countWheres.push(where || null)
          if (!where || (where.deletedAt === null && !where.role)) return 42
          if (where.role === 'STUDENT') return 30
          if (where.role === 'INSTRUCTOR') return 7
          if (where.role === 'COORDINATOR') return 3
          if (where.role === 'GATEKEEPER') return 2
          return 0
        }
      },
      subject: {
        count: async () => {
          subjectCountCalls += 1
          return 18
        }
      }
    },
    '../utils/statsCache': (() => {
      let cachedStats = null
      return {
        clearStatsCache: () => {
          cachedStats = null
        },
        readSharedStatsCache: async () => cachedStats,
        writeSharedStatsCache: async (stats) => {
          cachedStats = stats
        }
      }
    })(),
    './users.controller': {
      getAllUsers: async () => {},
      getUsers: async () => {},
      getUserById: async () => {},
      createCoordinator: async () => {},
      createGatekeeper: async () => {},
      createInstructor: async () => {},
      createStudent: async () => {},
      createUser: async () => {},
      updateUser: async () => {},
      toggleUserStatus: async () => {},
      suspendUser: async () => {},
      unsuspendUser: async () => {},
      deleteUser: async () => {},
      bulkAssignStudentSection: async () => {},
      promoteStudentSemester: async () => {}
    },
    './bulkImport.controller': {
      importStudents: async () => {},
      getStudentImportJob: async () => {}
    },
    './studentApplications.controller': {
      getStudentApplications: async () => {},
      getStudentApplication: async () => {},
      reviewStudentApplication: async () => {},
      updateStudentApplicationStatus: async () => {},
      convertStudentApplication: async () => {},
      createStudentFromApplication: async () => {},
      deleteStudentApplication: async () => {}
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      syncStudentEnrollmentForSemester: async () => {},
      reconcileStudentCohort: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const firstRes = createResponse()
  await getAdminStats({}, firstRes)

  const secondRes = createResponse()
  await getAdminStats({}, secondRes)

  assert.equal(firstRes.statusCode, 200)
  assert.deepEqual(firstRes.body, {
    stats: {
      totalUsers: 42,
      totalStudents: 30,
      totalInstructors: 7,
      totalCoordinators: 3,
      totalGatekeepers: 2,
      totalSubjects: 18
    }
  })
  assert.deepEqual(secondRes.body, firstRes.body)
  assert.equal(userCountCalls, 5)
  assert.equal(subjectCountCalls, 1)
  assert.deepEqual(countWheres[0], { deletedAt: null })
  assert.deepEqual(countWheres[1], { role: 'STUDENT', deletedAt: null })
})

test('stats cache ignores poisoned Redis cache payloads', async () => {
  const { readSharedStatsCache } = loadWithMocks(resolveFromTest('src', 'utils', 'statsCache.js'), {
    './redis': {
      getReadyRedisClient: async () => ({
        get: async () => JSON.stringify({
          totalUsers: 'pwned',
          totalStudents: 99999
        }),
        set: async () => {},
        del: async () => {}
      })
    },
    './logger': {
      warn: () => {}
    }
  })

  const cachedStats = await readSharedStatsCache()

  assert.equal(cachedStats, null)
})

test('updateUser does not wipe coordinator department when no department is provided', async () => {
  const coordinatorUpdates = []
  const { updateUser } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'user-1',
          role: 'COORDINATOR'
        }),
        update: async () => ({
          id: 'user-1',
          name: 'Coordinator One'
        })
      },
      coordinator: {
        update: async (payload) => {
          coordinatorUpdates.push(payload)
          return payload
        }
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      syncStudentEnrollmentForSemester: async () => {},
      reconcileStudentCohort: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'user-1' },
    body: {
      name: 'Coordinator One',
      phone: '9800000000',
      address: 'Kathmandu'
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await updateUser(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(coordinatorUpdates.length, 0)
})

test('updateUser does not wipe student department when no department is provided', async () => {
  const studentUpdates = []
  const { updateUser } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'user-1',
          role: 'STUDENT',
          student: {
            id: 'student-1',
            semester: 3,
            section: 'A',
            department: 'BCA'
          },
          instructor: null,
          coordinator: null
        }),
        update: async () => ({
          id: 'user-1',
          name: 'Student One'
        })
      },
      student: {
        update: async (payload) => {
          studentUpdates.push(payload)
          return {
            id: 'student-1',
            semester: payload.data.semester,
            section: payload.data.section,
            department: 'BCA'
          }
        }
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      syncStudentEnrollmentForSemester: async () => {},
      reconcileStudentCohort: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'user-1' },
    body: {
      name: 'Student One',
      phone: '9800000000',
      address: 'Kathmandu',
      semester: 4,
      section: 'B'
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await updateUser(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(studentUpdates.length, 1)
  assert.equal(studentUpdates[0].data.department, undefined)
  assert.equal(studentUpdates[0].data.semester, 4)
  assert.equal(studentUpdates[0].data.section, 'B')
})

test('updateUser skips base user update when only student details are provided', async () => {
  const studentUpdates = []
  let userUpdateCalls = 0
  const { updateUser } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'user-1',
          role: 'STUDENT',
          student: {
            id: 'student-1',
            rollNumber: 'OLD-001',
            semester: 3,
            section: 'A',
            department: 'BCA'
          },
          instructor: null,
          coordinator: null
        }),
        update: async () => {
          userUpdateCalls += 1
          throw new Error('base user update should not run')
        }
      },
      student: {
        findUnique: async () => null,
        update: async (payload) => {
          studentUpdates.push(payload)
          return {
            id: 'student-1',
            semester: payload.data.semester,
            section: payload.data.section,
            department: payload.data.department
          }
        }
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      syncStudentEnrollmentForSemester: async () => {},
      reconcileStudentCohort: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'user-1' },
    body: {
      studentId: 'NEW-001',
      department: 'BCA',
      semester: 4,
      section: 'B'
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await updateUser(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(userUpdateCalls, 0)
  assert.equal(studentUpdates.length, 1)
  assert.deepEqual(studentUpdates[0].data, {
    rollNumber: 'NEW-001',
    semester: 4,
    section: 'B',
    department: 'BCA',
    isGraduated: false,
    graduationYear: null,
    graduatedAt: null
  })
})

test('updateUser assigns an existing instructor to multiple departments', async () => {
  const membershipCreates = []
  const { updateUser } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'user-1',
          role: 'INSTRUCTOR',
          instructor: {
            id: 'instructor-1',
            department: 'BCA',
            departmentMemberships: [
              { department: { name: 'BCA' } }
            ]
          },
          student: null,
          coordinator: null
        })
      },
      $transaction: async (callback) => callback({
        instructor: {
          update: async (payload) => {
            assert.deepEqual(payload.where, { userId: 'user-1' })
            assert.equal(payload.data.department, 'BCA')
            return { id: 'instructor-1' }
          }
        },
        instructorDepartmentMembership: {
          deleteMany: async (payload) => {
            assert.deepEqual(payload.where, { instructorId: 'instructor-1' })
          },
          create: async (payload) => {
            membershipCreates.push(payload)
            return {}
          }
        }
      })
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      syncStudentEnrollmentForSemester: async () => {},
      reconcileStudentCohort: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async (department) => ({ name: department })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'user-1' },
    body: {
      departments: ['BCA', 'BIT']
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await updateUser(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(membershipCreates.length, 2)
  assert.deepEqual(membershipCreates.map((payload) => payload.data), [
    {
      instructor: { connect: { id: 'instructor-1' } },
      department: { connect: { name: 'BCA' } }
    },
    {
      instructor: { connect: { id: 'instructor-1' } },
      department: { connect: { name: 'BIT' } }
    }
  ])
})

test('promoteStudentSemester increments the student semester and syncs enrollments', async () => {
  const enrollmentSyncCalls = []
  const auditCalls = []
  const { promoteStudentSemester } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'user-1',
          role: 'STUDENT',
          name: 'Student One',
          student: {
            id: 'student-1',
            semester: 3,
            department: 'BCA'
          }
        })
      },
      student: {
        update: async () => ({
          id: 'student-1',
          semester: 4,
          department: 'BCA',
          section: 'A',
          rollNumber: 'BCA-001'
        })
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      reconcileStudentCohort: async ({ studentId, after }) => {
        enrollmentSyncCalls.push({ studentId, semester: after.semester, department: after.department })
      }
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async (payload) => {
        auditCalls.push(payload)
      }
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'user-1' },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await promoteStudentSemester(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.student.semester, 4)
  assert.deepEqual(enrollmentSyncCalls, [{
    studentId: 'student-1',
    semester: 4,
    department: 'BCA'
  }])
  assert.equal(auditCalls.length, 1)
  assert.equal(auditCalls[0].action, 'STUDENT_SEMESTER_PROMOTED')
})

test('getAllUsers scopes coordinator queries to their department', async () => {
  const findManyCalls = []
  const { getAllUsers } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async () => ({ name: 'BCA', code: 'BCA' })
      },
      user: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async () => 0
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    query: {},
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await getAllUsers(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where.role, { in: ['STUDENT', 'INSTRUCTOR', 'GATEKEEPER'] })
  assert.deepEqual(findManyCalls[0].where.AND[0], {
    OR: [
      {
        role: 'STUDENT',
        student: {
          is: {
            department: {
              in: ['BCA']
            }
          }
        }
      },
      {
        role: 'INSTRUCTOR',
        instructor: {
          is: {
            OR: [
              {
                department: {
                  in: ['BCA']
                }
              },
              {
                departmentMemberships: {
                  some: {
                    department: {
                      is: {
                        name: {
                          in: ['BCA']
                        }
                      }
                    }
                  }
                }
              }
            ]
          }
        }
      },
      {
        role: 'GATEKEEPER',
        gatekeeper: {
          is: {
            department: {
              in: ['BCA']
            }
          }
        }
      }
    ]
  })
})

test('getAllUsers coerces semester query filters to numbers for Prisma', async () => {
  const findManyCalls = []
  const { getAllUsers } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async () => 0
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    query: {
      role: 'STUDENT',
      semester: '5',
      graduated: 'false'
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await getAllUsers(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where.AND[0], {
    role: 'STUDENT',
    student: {
      is: {
        semester: 5,
        isGraduated: false
      }
    }
  })
})

test('createStudentFromApplication blocks coordinators from converting another department application', async () => {
  const { createStudentFromApplication } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async () => ({ name: 'BCA', code: 'BCA' })
      },
      studentApplication: {
        findUnique: async () => ({
          id: 'application-1',
          preferredDepartment: 'BBS',
          linkedUserId: null,
          status: 'PENDING'
        })
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'application-1' },
    body: {
      studentId: 'STU-001',
      department: 'BBS',
      semester: 1,
      section: 'A'
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await createStudentFromApplication(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only manage applications in your own department'
  })
})

test('createStudentFromApplication blocks coordinators from converting into another department', async () => {
  const { createStudentFromApplication } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async () => ({ name: 'BCA', code: 'BCA' })
      },
      studentApplication: {
        findUnique: async () => ({
          id: 'application-1',
          preferredDepartment: 'BCA',
          linkedUserId: null,
          status: 'PENDING'
        })
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'application-1' },
    body: {
      studentId: 'STU-001',
      department: 'BBS',
      semester: 1,
      section: 'A'
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await createStudentFromApplication(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only create students in your own department'
  })
})

test('createInstructor allows coordinators to create instructors in their own department', async () => {
  const createCalls = []
  const { createInstructor } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async () => ({ name: 'BCA', code: 'BCA' })
      },
      user: {
        findUnique: async () => null,
        create: async (payload) => {
          createCalls.push(payload)
          return {
            id: 'user-instructor-1',
            name: payload.data.name,
            email: payload.data.email,
            role: 'INSTRUCTOR',
            instructor: { department: payload.data.instructor.create.department }
          }
        }
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    body: {
      name: 'Instructor One',
      email: 'instructor1@example.com',
      password: 'Password123',
      phone: '9800000000',
      address: 'Kathmandu',
      department: 'BCA'
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await createInstructor(req, res)

  assert.equal(res.statusCode, 201)
  assert.equal(createCalls.length, 1)
  assert.equal(createCalls[0].data.instructor.create.department, 'BCA')
})

test('createInstructor blocks coordinators from creating instructors outside their department', async () => {
  const { createInstructor } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async ({ where }) => {
          if (where?.OR?.some((entry) => entry.name === 'BCA' || entry.code === 'BCA')) {
            return { name: 'BCA', code: 'BCA' }
          }

          if (where?.OR?.some((entry) => entry.name === 'BBS' || entry.code === 'BBS')) {
            return { name: 'BBS', code: 'BBS' }
          }

          return null
        }
      },
      user: {
        findUnique: async () => null,
        create: async () => {
          throw new Error('should not create')
        }
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    body: {
      name: 'Instructor Two',
      email: 'instructor2@example.com',
      password: 'Password123',
      phone: '9800000000',
      address: 'Kathmandu',
      department: 'BBS'
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await createInstructor(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'Coordinators can only create instructors in their own department'
  })
})

test('createGatekeeper scopes coordinator-created gatekeepers to their department', async () => {
  const createCalls = []
  const prismaMock = {
    user: {
      findUnique: async () => null,
      create: async (payload) => {
        createCalls.push(payload)
        return {
          id: 'gatekeeper-user-1',
          name: payload.data.name,
          email: payload.data.email,
          role: payload.data.role
        }
      }
    },
    $transaction: async (callback) => callback(prismaMock)
  }
  const { createGatekeeper } = loadWithMocks(resolveFromTest('src', 'controllers', 'staff.controller.js'), {
    '../utils/prisma': prismaMock,
    '../utils/adminHelpers': {
      normalizeEmail: (value) => String(value || '').trim().toLowerCase(),
      sanitizeOptionalPlainText: (value) => value || null,
      releaseArchivedStudentIdentifiers: async () => 0
    },
    '../utils/security': {
      hashPassword: async () => 'hashed-password',
      generateTemporaryPassword: () => 'TempPass123!'
    },
    '../utils/sanitize': {
      sanitizePlainText: (value) => value
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    },
    '../utils/logger': {
      error: () => {},
      warn: () => {}
    },
    '../utils/instructorDepartments': {
      getInstructorDepartments: () => [],
      normalizeDepartmentList: (values) => values.filter(Boolean)
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/statsCache': {
      clearStatsCache: () => {}
    },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null,
      revokeAllAccessTokensForUser: async () => {}
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    }
  })

  const req = {
    body: {
      name: 'Gatekeeper One',
      email: 'gatekeeper@example.com',
      password: SYNTHETIC_TEST_PASSWORD
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { id: 'coord-1', department: 'Computer Science' }
  }
  const res = createResponse()

  await createGatekeeper(req, res)

  assert.equal(res.statusCode, 201)
  assert.equal(res.body.message, 'Gatekeeper created successfully!')
  assert.equal(res.body.user.role, 'GATEKEEPER')
  assert.equal(res.body.user.department, 'Computer Science')
  assert.equal(createCalls.length, 1)
  assert.deepEqual(createCalls[0].data.gatekeeper, { create: { department: 'Computer Science' } })
})

test('createGatekeeper releases a soft-deleted account email before creating the replacement', async () => {
  const updateCalls = []
  const createCalls = []
  const deletedAt = new Date('2026-01-01T00:00:00.000Z')
  const prismaMock = {
    user: {
      findUnique: async () => ({
        id: 'deleted-gatekeeper-user-1',
        email: 'gatekeeper@example.com',
        deletedAt
      }),
      update: async (payload) => {
        updateCalls.push(payload)
        return payload
      },
      create: async (payload) => {
        createCalls.push(payload)
        return {
          id: 'gatekeeper-user-2',
          name: payload.data.name,
          email: payload.data.email,
          role: payload.data.role
        }
      }
    },
    $transaction: async (callback) => callback(prismaMock)
  }
  const { createGatekeeper } = loadWithMocks(resolveFromTest('src', 'controllers', 'staff.controller.js'), {
    '../utils/prisma': prismaMock,
    '../utils/adminHelpers': {
      normalizeEmail: (value) => String(value || '').trim().toLowerCase(),
      sanitizeOptionalPlainText: (value) => value || null,
      releaseArchivedStudentIdentifiers: async () => 0
    },
    '../utils/security': {
      hashPassword: async () => 'hashed-password',
      generateTemporaryPassword: () => 'TempPass123!'
    },
    '../utils/sanitize': {
      sanitizePlainText: (value) => value
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    },
    '../utils/logger': {
      error: () => {},
      warn: () => {}
    },
    '../utils/instructorDepartments': {
      getInstructorDepartments: () => [],
      normalizeDepartmentList: (values) => values.filter(Boolean)
    },
    '../utils/statsCache': {
      clearStatsCache: () => {}
    },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null,
      revokeAllAccessTokensForUser: async () => {}
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    }
  })

  const req = {
    body: {
      name: 'Gatekeeper Replacement',
      email: 'gatekeeper@example.com',
      password: SYNTHETIC_TEST_PASSWORD
    },
    user: { id: 'admin-user-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await createGatekeeper(req, res)

  assert.equal(res.statusCode, 201)
  assert.equal(updateCalls.length, 1)
  assert.deepEqual(updateCalls[0], {
    where: { id: 'deleted-gatekeeper-user-1' },
    data: { email: `deleted:${deletedAt.getTime()}:deleted-gatekeeper-user-1:gatekeeper@example.com` }
  })
  assert.equal(createCalls.length, 1)
  assert.equal(createCalls[0].data.email, 'gatekeeper@example.com')
  assert.deepEqual(createCalls[0].data.gatekeeper, { create: { department: null } })
})

test('deleteUser blocks deleting the last admin account', async () => {
  const deleteCalls = []
  const { deleteUser } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'admin-2',
          role: 'ADMIN',
          email: 'admin2@example.com'
        }),
        count: async () => 1,
        update: async (payload) => {
          deleteCalls.push(payload)
          return payload
        }
      },
      refreshToken: {
        updateMany: async () => ({ count: 0 })
      },
      $transaction: async (operations) => Promise.all(operations)
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'student-2' },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await deleteUser(req, res)

  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.body, { message: 'You cannot delete the last admin user' })
  assert.equal(deleteCalls.length, 0)
})

test('deleteUser soft-deletes the user and revokes refresh and access tokens inside the transaction', async () => {
  const transactionCalls = []
  const accessRevocations = []
  const prismaMock = {
    user: {
      findFirst: async () => ({
        id: 'student-2',
        role: 'STUDENT',
        email: 'student2@example.com'
      }),
      count: async () => 2,
      update: async (payload) => {
        transactionCalls.push({ type: 'user.update', payload })
        return payload
      }
    },
    refreshToken: {
      updateMany: async (payload) => {
        transactionCalls.push({ type: 'refreshToken.updateMany', payload })
        return { count: 1 }
      }
    },
    $transaction: async (callback) => callback(prismaMock)
  }
  const { deleteUser } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': prismaMock,
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null,
      revokeAllAccessTokensForUser: async (userId, options) => {
        accessRevocations.push({ userId, options })
        return 1
      }
    }
  })

  const req = {
    params: { id: 'student-2' },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await deleteUser(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body, { message: 'User deleted successfully!' })
  assert.equal(transactionCalls.length, 2)
  assert.equal(transactionCalls[0].type, 'user.update')
  assert.equal(transactionCalls[0].payload.where.id, 'student-2')
  assert.ok(transactionCalls[0].payload.data.deletedAt instanceof Date)
  assert.match(transactionCalls[0].payload.data.email, /^deleted:\d+:student-2:student2@example\.com$/)
  assert.equal(transactionCalls[1].type, 'refreshToken.updateMany')
  assert.equal(transactionCalls[1].payload.where.userId, 'student-2')
  assert.equal(transactionCalls[1].payload.where.revokedAt, null)
  assert.deepEqual(accessRevocations, [{
    userId: 'student-2',
    options: { throwOnFailure: true }
  }])
})

test('soft-deleted user cannot refresh with the prior session token', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.JWT_SECRET = 'test-jwt-secret'
  process.env.LOGIN_CAPTCHA_SECRET = 'test-login-captcha-secret'

  const users = new Map([[
    'student-2',
    {
      id: 'student-2',
      name: 'Student Two',
      email: 'student2@example.com',
      password: 'hashed-password',
      role: 'STUDENT',
      isActive: true,
      emailVerified: true,
      mustChangePassword: false,
      profileCompleted: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      deletedAt: null,
      avatar: null,
      student: {
        id: 'student-profile-2',
        rollNumber: 'STU-002',
        semester: 2,
        section: 'A',
        department: 'BCA'
      },
      instructor: null,
      coordinator: null
    }
  ]])
  const refreshTokens = new Map()
  const hashToken = (token) => `hash:${token}`
  const prismaMock = {
    user: {
      findUnique: async ({ where }) => {
        if (where.email) {
          return Array.from(users.values()).find((user) => user.email === where.email) || null
        }

        return users.get(where.id) || null
      },
      findFirst: async ({ where }) => {
        const user = users.get(where.id)
        return user && user.deletedAt === null ? user : null
      },
      count: async () => 2,
      update: async ({ where, data }) => {
        const user = users.get(where.id)
        Object.assign(user, data)
        return user
      }
    },
    refreshToken: {
      create: async ({ data }) => {
        refreshTokens.set(data.tokenHash, {
          id: 'refresh-token-1',
          ...data,
          revokedAt: null,
          user: users.get(data.userId)
        })
        return refreshTokens.get(data.tokenHash)
      },
      findUnique: async ({ where, include }) => {
        const token = refreshTokens.get(where.tokenHash)
        if (!token) return null

        return include?.user
          ? { ...token, user: users.get(token.userId) }
          : token
      },
      updateMany: async ({ where, data }) => {
        let count = 0
        for (const token of refreshTokens.values()) {
          if (
            (!where.userId || token.userId === where.userId) &&
            (!where.tokenHash || token.tokenHash === where.tokenHash) &&
            (where.revokedAt === undefined || token.revokedAt === where.revokedAt)
          ) {
            Object.assign(token, data)
            count += 1
          }
        }
        return { count }
      }
    },
    $executeRaw: async () => 1,
    $transaction: async (callback) => callback(prismaMock)
  }
  const commonMocks = {
    '../utils/prisma': prismaMock,
    'bcryptjs': {
      compare: async () => true,
      hash: async () => 'hashed'
    },
    '../utils/token': {
      signAccessToken: () => 'access-token',
      signRefreshToken: () => 'refresh-token',
      verifyRefreshToken: () => ({ id: 'student-2' }),
      hashToken,
      getRefreshTokenExpiry: () => new Date(Date.now() + 86_400_000),
      getCookieSecurity: () => false,
      getRefreshCookieOptions: () => ({}),
      getAccessCookieOptions: () => ({}),
      ACCESS_TOKEN_COOKIE_NAME: 'accessToken'
    },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null,
      revokeAllAccessTokensForUser: async () => 1,
      revokeAccessTokenFromRequest: async () => true,
      trackAccessToken: async () => true
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      syncStudentEnrollmentForSemester: async () => {},
      reconcileStudentCohort: async () => {}
    },
    '../utils/logger': {
      info: () => {},
      error: () => {},
      warn: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      passwordResetTemplate: () => ({ subject: 'Reset', html: '<p>Reset</p>', text: 'Reset' }),
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    },
    'qrcode': {
      toDataURL: async () => 'data:image/png;base64,qr'
    }
  }

  const { login, refresh } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), {
    ...commonMocks,
    '../utils/token': {
      ...commonMocks['../utils/token'],
      signRefreshToken: () => 'refresh-token'
    }
  })

  const loginReq = {
    body: {
      email: 'student2@example.com',
      password: 'Password123'
    },
    get: () => 'test-user-agent'
  }
  const loginRes = createResponse()
  await login(loginReq, loginRes)

  assert.equal(loginRes.statusCode, 200)
  assert.equal(refreshTokens.get('hash:refresh-token').revokedAt, null)

  const { deleteUser } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), commonMocks)
  const deleteRes = createResponse()
  await deleteUser({
    params: { id: 'student-2' },
    user: { id: 'admin-1', role: 'ADMIN' }
  }, deleteRes)

  assert.equal(deleteRes.statusCode, 200)
  assert.ok(users.get('student-2').deletedAt instanceof Date)
  assert.ok(refreshTokens.get('hash:refresh-token').revokedAt instanceof Date)

  const refreshRes = createResponse()
  await refresh({
    cookies: { refreshToken: 'refresh-token' },
    body: {},
    get: () => 'test-user-agent'
  }, refreshRes)

  assert.equal(refreshRes.statusCode, 401)
  assert.deepEqual(refreshRes.body, { message: 'Refresh token is invalid or expired' })
})

test('getMyAttendance builds subject summary with groupBy instead of loading all records', async () => {
  const { getMyAttendance } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'attendance.controller.js'), {
    './shared': {
      ATTENDANCE_STATUSES: ['PRESENT', 'ABSENT', 'LATE'],
      prisma: {
        attendance: {
          findMany: async () => ([
            {
              id: 'attendance-1',
              subjectId: 'subject-1',
              status: 'PRESENT',
              date: new Date('2026-04-04T00:00:00.000Z'),
              subject: { name: 'Database Systems', code: 'DBS101' }
            }
          ]),
          count: async () => 3,
          groupBy: async () => ([
            { subjectId: 'subject-1', status: 'PRESENT', _count: { _all: 2 } },
            { subjectId: 'subject-1', status: 'ABSENT', _count: { _all: 1 } }
          ])
        },
        subject: {
          findMany: async () => ([
            { id: 'subject-1', name: 'Database Systems', code: 'DBS101' }
          ])
        }
      },
      getDayRange: () => null,
      getMonthRange: () => null,
      getOwnedSubject: async () => ({}),
      getSubjectStudents: async () => [],
      buildAttendanceSummary: () => ({}),
      buildStatusSummary: () => ({}),
      createZonedDate: () => new Date(),
      formatDisplayDate: () => '2026-04-04',
      formatMonthLabel: () => 'April 2026',
      getCoordinatorDepartmentReportPayload: async () => ({}),
      recordAuditLog: async () => {}
    },
    '../../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 10, skip: 0 })
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    query: {},
    student: { id: 'student-1' }
  }
  const res = createResponse()

  await getMyAttendance(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body.summary, [
    {
      subject: 'Database Systems',
      code: 'DBS101',
      total: 3,
      present: 2,
      absent: 1,
      late: 0,
      percentage: '66.7%'
    }
  ])
})

test('getAllNotices hides student-only notices from instructors', async () => {
  const capturedWhere = []
  const { getAllNotices } = loadWithMocks(resolveFromTest('src', 'controllers', 'notice.controller.js'), {
    '../utils/prisma': {
      notice: {
        findMany: async ({ where }) => {
          capturedWhere.push(where)
          return []
        },
        count: async () => 0
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/sanitize': {
      sanitizePlainText: (value) => value
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    },
    '../utils/logger': {
      error: () => {},
      warn: () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    }
  })

  const req = {
    query: {},
    user: { role: 'INSTRUCTOR' }
  }
  const res = createResponse()

  await getAllNotices(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(capturedWhere[0].audience, { in: ['ALL', 'INSTRUCTORS_ONLY'] })
})

test('createNotice scopes coordinator notices to their own department', async () => {
  const createCalls = []

  const { createNotice } = loadWithMocks(resolveFromTest('src', 'controllers', 'notice.controller.js'), {
    '../utils/prisma': {
      user: {
        findMany: async () => []
      },
      notice: {
        create: async (payload) => {
          createCalls.push(payload)
          return {
            id: 'notice-1',
            ...payload.data,
            user: { name: 'Coordinator One', role: 'COORDINATOR' }
          }
        }
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/sanitize': {
      sanitizePlainText: (value) => value
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    },
    '../utils/logger': {
      error: () => {},
      warn: () => {}
    },
    '../utils/instructorDepartments': {
      getInstructorDepartments: () => [],
      instructorHasDepartment: () => false
    },
    '../jobs/notificationQueue': {
      NOTICE_POSTED_JOB: 'notice-posted',
      notificationQueue: { add: async () => {} }
    }
  })

  const req = {
    body: {
      title: 'Exam notice',
      content: 'Final exam routine published',
      audience: 'ALL'
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await createNotice(req, res)

  assert.equal(res.statusCode, 201)
  assert.equal(createCalls.length, 1)
  assert.equal(createCalls[0].data.targetDepartment, 'BCA')
})

test('createNotice blocks coordinators from targeting another department', async () => {
  const createCalls = []

  const { createNotice } = loadWithMocks(resolveFromTest('src', 'controllers', 'notice.controller.js'), {
    '../utils/prisma': {
      notice: {
        create: async (payload) => {
          createCalls.push(payload)
          return payload
        }
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/sanitize': {
      sanitizePlainText: (value) => value
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    },
    '../utils/logger': {
      error: () => {},
      warn: () => {}
    },
    '../utils/instructorDepartments': {
      getInstructorDepartments: () => [],
      instructorHasDepartment: () => false
    },
    '../jobs/notificationQueue': {
      NOTICE_POSTED_JOB: 'notice-posted',
      notificationQueue: { add: async () => {} }
    }
  })

  const req = {
    body: {
      title: 'Exam notice',
      content: 'Final exam routine published',
      audience: 'ALL',
      targetDepartment: 'BBS'
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await createNotice(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'Coordinators can only target notices to their own department'
  })
  assert.equal(createCalls.length, 0)
})

test('getAllAssignments returns paginated metadata', async () => {
  const findManyCalls = []
  const { getAllAssignments } = loadWithMocks(resolveFromTest('src', 'controllers', 'assignment.controller.js'), {
    '../utils/prisma': {
      assignment: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async () => 42
      }
    },
    '../utils/fileStorage': {
      buildUploadedFileUrl: () => null
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 3, limit: 15, skip: 30 })
    },
    exceljs: {
      Workbook: class MockWorkbook {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    query: {},
    user: { role: 'ADMIN' }
  }
  const res = createResponse()

  await getAllAssignments(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls[0].skip, 30)
  assert.equal(findManyCalls[0].take, 15)
  assert.equal(res.body.page, 3)
  assert.equal(res.body.limit, 15)
  assert.equal(res.body.total, 42)
})

test('createAssignment blocks instructors from creating assignments for subjects they do not own', async () => {
  const { createAssignment } = loadWithMocks(resolveFromTest('src', 'controllers', 'assignment.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({
          id: 'subject-1',
          instructorId: 'other-instructor',
          instructor: {
            id: 'other-instructor',
            user: {
              name: 'Instructor Two',
              email: 'two@example.com'
            }
          }
        })
      },
      assignment: {
        create: async () => {
          throw new Error('assignment.create should not be called')
        }
      }
    },
    '../utils/fileStorage': {
      buildUploadedFileUrl: () => '/uploads/questions/test.pdf'
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/sanitize': {
      sanitizePlainText: (value) => value
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    },
    '../utils/logger': {
      error: () => {},
      warn: () => {}
    },
    exceljs: {
      Workbook: class MockWorkbook {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    body: {
      title: 'Assignment 1',
      description: 'Solve all questions carefully.',
      subjectId: 'subject-1',
      dueDate: '2026-04-10T10:00',
      totalMarks: '100'
    },
    file: { filename: 'test.pdf' },
    user: { role: 'INSTRUCTOR' },
    instructor: { id: 'instructor-1' }
  }
  const res = createResponse()

  await createAssignment(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only manage assignments for your assigned subjects'
  })
})

test('getAssignmentById blocks instructors from viewing another instructor assignment submissions', async () => {
  const { getAssignmentById } = loadWithMocks(resolveFromTest('src', 'controllers', 'assignment.controller.js'), {
    '../utils/prisma': {
      assignment: {
        findUnique: async () => ({
          id: 'assignment-1',
          subjectId: 'subject-1',
          instructorId: 'instructor-2',
          subject: { name: 'Database Systems', code: 'DBS101', department: 'BCA' },
          instructor: { user: { name: 'Instructor Two' } },
          submissions: [
            {
              id: 'submission-1',
              studentId: 'student-1',
              fileUrl: '/api/v1/uploads/private.pdf',
              student: { user: { name: 'Student One' } }
            }
          ]
        })
      }
    },
    '../utils/fileStorage': {
      buildUploadedFileUrl: () => null
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    exceljs: {
      Workbook: class MockWorkbook {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { id: 'assignment-1' },
    user: { role: 'INSTRUCTOR' },
    instructor: { id: 'instructor-1' }
  }
  const res = createResponse()

  await getAssignmentById(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only view assignments for your assigned subjects'
  })
})

test('submitAssignment blocks students who are not enrolled in the assignment subject', async () => {
  const submissionFindCalls = []
  const { submitAssignment } = loadWithMocks(resolveFromTest('src', 'controllers', 'assignment.controller.js'), {
    '../utils/prisma': {
      assignment: {
        findUnique: async () => ({
          id: 'assignment-1',
          subjectId: 'subject-1',
          dueDate: new Date(Date.now() + 60_000),
          extendedDueDate: null
        })
      },
      subjectEnrollment: {
        findUnique: async () => null
      },
      submission: {
        findFirst: async (payload) => {
          submissionFindCalls.push(payload)
          return null
        },
        create: async () => {
          throw new Error('submission.create should not be called')
        }
      }
    },
    '../utils/fileStorage': {
      buildUploadedFileUrl: () => '/api/v1/uploads/answer.pdf'
    },
    '../utils/uploadRecords': {
      attachUploadedFileToEntity: async () => {}
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    exceljs: {
      Workbook: class MockWorkbook {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { id: 'assignment-1' },
    body: { note: 'Answer' },
    file: { filename: 'answer.pdf' },
    user: { role: 'STUDENT' },
    student: { id: 'student-1' }
  }
  const res = createResponse()

  await submitAssignment(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only submit assignments for your enrolled subjects'
  })
  assert.equal(submissionFindCalls.length, 0)
})

test('exportAssignmentGrades neutralizes formula-like cell values in XLSX output', async () => {
  const addedRows = []
  let writeCalled = false

  const { exportAssignmentGrades } = loadWithMocks(resolveFromTest('src', 'controllers', 'assignment.controller.js'), {
    '../utils/prisma': {
      assignment: {
        findUnique: async () => ({
          id: 'assignment-1',
          title: 'Final Report',
          dueDate: new Date('2026-04-14T10:00:00.000Z'),
          totalMarks: 100,
          subject: {
            name: 'Database Systems',
            code: 'DBS101',
            department: 'BCA'
          },
          submissions: [
            {
              student: {
                rollNumber: '=ROLL-01',
                user: {
                  name: '=HYPERLINK("http://evil","click")',
                  email: '+attacker@example.com'
                }
              },
              submittedAt: new Date('2026-04-14T09:00:00.000Z'),
              status: '@SUBMITTED',
              obtainedMarks: 95,
              feedback: '-needs review'
            }
          ]
        })
      }
    },
    '../utils/fileStorage': {
      buildUploadedFileUrl: () => null
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    exceljs: {
      Workbook: class MockWorkbook {
        addWorksheet() {
          return {
            columns: [],
            addRow: (row) => {
              addedRows.push(row)
            }
          }
        }

        xlsx = {
          write: async () => {
            writeCalled = true
          }
        }
      }
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { id: 'assignment-1' },
    query: { format: 'xlsx' },
    user: { role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()
  res.end = () => {}

  await exportAssignmentGrades(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(writeCalled, true)
  assert.equal(addedRows.length, 1)
  assert.equal(addedRows[0].studentName.startsWith('\''), true)
  assert.equal(addedRows[0].rollNumber.startsWith('\''), true)
  assert.equal(addedRows[0].email.startsWith('\''), true)
  assert.equal(addedRows[0].status.startsWith('\''), true)
  assert.equal(addedRows[0].feedback.startsWith('\''), true)
  assert.equal(addedRows[0].obtainedMarks, 95)
})

test('exportAttendanceBySubject neutralizes formula-like values in XLSX output', async () => {
  const addedRows = []
  let writeCalled = false

  const { exportAttendanceBySubject } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'export.controller.js'), {
    './shared': {
      getAttendanceExportPayload: async () => ({
        attendance: [
          {
            student: {
              rollNumber: '=ROLL-01',
              user: {
                name: '=HYPERLINK("http://evil","click")',
                email: '+attacker@example.com'
              }
            },
            date: new Date('2026-04-14T09:00:00.000Z'),
            status: '@PRESENT'
          }
        ],
        summary: {
          total: 1,
          present: 1,
          absent: 0,
          late: 0
        },
        subject: {
          name: '-Database Systems',
          code: 'DBS101'
        },
        dateLabel: '=2026-04-14'
      }),
      getCoordinatorDepartmentReportPayload: async () => ({ error: { status: 500, message: 'unused' } }),
      formatDisplayDate: () => '-04/14/2026'
    },
    exceljs: {
      Workbook: class MockWorkbook {
        addWorksheet() {
          return {
            columns: [],
            addRows: (rows) => {
              rows.forEach((row) => addedRows.push(row))
            },
            addRow: (row) => {
              addedRows.push(row)
            }
          }
        }

        xlsx = {
          write: async () => {
            writeCalled = true
          }
        }
      }
    }
  })

  const req = {
    params: { subjectId: 'subject-1' },
    query: { format: 'xlsx' },
    user: { role: 'COORDINATOR' }
  }
  const res = createResponse()
  res.end = () => {}

  await exportAttendanceBySubject(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(writeCalled, true)
  assert.equal(addedRows.some((row) => row.value === '\'-Database Systems (DBS101)'), true)
  assert.equal(addedRows.some((row) => row.value === '\'=2026-04-14'), true)
  assert.equal(addedRows.some((row) => row.name?.startsWith('\'')), true)
  assert.equal(addedRows.some((row) => row.rollNumber?.startsWith('\'')), true)
  assert.equal(addedRows.some((row) => row.email?.startsWith('\'')), true)
  assert.equal(addedRows.some((row) => row.status?.startsWith('\'')), true)
})

test('getAllMaterials returns paginated metadata', async () => {
  const findManyCalls = []
  const { getAllMaterials } = loadWithMocks(resolveFromTest('src', 'controllers', 'studyMaterial.controller.js'), {
    '../utils/prisma': {
      studyMaterial: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async () => 12
      }
    },
    '../utils/fileStorage': {
      buildUploadedFileUrl: () => null
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 2, limit: 25, skip: 25 })
    }
  })

  const req = {
    query: {},
    user: { role: 'ADMIN' }
  }
  const res = createResponse()

  await getAllMaterials(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls[0].skip, 25)
  assert.equal(findManyCalls[0].take, 25)
  assert.equal(res.body.page, 2)
  assert.equal(res.body.limit, 25)
  assert.equal(res.body.total, 12)
})

test('createMaterial blocks instructors from uploading materials to another instructor subject', async () => {
  const { createMaterial } = loadWithMocks(resolveFromTest('src', 'controllers', 'studyMaterial.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({
          id: 'subject-1',
          instructorId: 'instructor-2'
        })
      },
      studyMaterial: {
        create: async () => {
          throw new Error('studyMaterial.create should not be called')
        }
      }
    },
    '../utils/fileStorage': {
      buildUploadedFileUrl: () => '/api/v1/uploads/material.pdf'
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/sanitize': {
      sanitizePlainText: (value) => value
    }
  })

  const req = {
    body: {
      title: 'Week 1 Slides',
      description: 'Introduction notes',
      subjectId: 'subject-1'
    },
    file: { filename: 'material.pdf' },
    user: { role: 'INSTRUCTOR' },
    instructor: { id: 'instructor-1' }
  }
  const res = createResponse()

  await createMaterial(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only upload materials for your assigned subjects'
  })
})

test('getAbsenceTicketsForStaff returns paginated metadata', async () => {
  const findManyCalls = []
  const { getAbsenceTicketsForStaff } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'tickets.controller.js'), {
    './shared': {
      prisma: {
        absenceTicket: {
          findMany: async (payload) => {
            findManyCalls.push(payload)
            return []
          },
          count: async () => 8
        }
      },
      hasAbsenceTicketDelegate: () => true,
      respondAttendanceTicketUnavailable: () => {}
    },
    '../../utils/notifications': {
      createNotification: async () => {}
    },
    '../../utils/pagination': {
      getPagination: () => ({ page: 4, limit: 10, skip: 30 })
    }
  })

  const req = {
    query: {},
    user: { role: 'INSTRUCTOR' },
    instructor: { id: 'instructor-1' }
  }
  const res = createResponse()

  await getAbsenceTicketsForStaff(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls[0].skip, 30)
  assert.equal(findManyCalls[0].take, 10)
  assert.equal(res.body.page, 4)
  assert.equal(res.body.limit, 10)
  assert.equal(res.body.total, 8)
})

const loadTicketReview = ({ claimCount = 1 } = {}) => {
  const updates = [], notifications = []
  let stored = { id: 'ticket-1', attendanceId: 'attendance-1', status: 'PENDING', attendance: { instructorId: 'teacher', student: { userId: 'student', department: 'CS' } } }
  const prisma = { absenceTicket: {
    findUnique: async () => stored,
    updateMany: async input => {
      updates.push(input)
      if (claimCount === 1) stored = { ...stored, ...input.data }
      return { count: claimCount }
    }
  } }
  prisma.$transaction = async (fn) => fn(prisma)
  const { reviewAbsenceTicket } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'tickets.controller.js'), {
    './shared': {
      prisma,
      hasAbsenceTicketDelegate: () => true,
      respondAttendanceTicketUnavailable() {}
    },
    '../../utils/notifications': { createNotification: async input => notifications.push(input) }
  })
  return { reviewAbsenceTicket, updates, notifications }
}

test('absence ticket review persists the validated response and uses it in the notification', async () => {
  const { reviewAbsenceTicket, updates, notifications } = loadTicketReview()
  const res = createResponse()
  await reviewAbsenceTicket({ params: { id: 'ticket-1' }, body: { status: 'APPROVED', response: 'Medical documentation accepted.' }, user: { id: 'admin', role: 'ADMIN' } }, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(updates[0].where, { id: 'ticket-1', status: 'PENDING' })
  assert.equal(updates[0].data.response, 'Medical documentation accepted.')
  assert.equal(Object.prototype.hasOwnProperty.call(updates[0].data, 'result'), false)
  assert.equal(notifications[0].message, 'Medical documentation accepted.')
})

test('absence ticket review loses cleanly to a concurrent review and sends no notification', async () => {
  const { reviewAbsenceTicket, notifications } = loadTicketReview({ claimCount: 0 })
  const res = createResponse()
  await reviewAbsenceTicket({ params: { id: 'ticket-1' }, body: { status: 'REJECTED', response: 'Not enough evidence.' }, user: { id: 'admin', role: 'ADMIN' } }, res)
  assert.equal(res.statusCode, 409)
  assert.equal(notifications.length, 0)
})

test('updateStudentApplicationStatus blocks manual conversion without account creation', async () => {
  const { updateStudentApplicationStatus } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      studentApplication: {
        update: async () => {
          throw new Error('should not update')
        }
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'application-1' },
    body: { status: 'CONVERTED' },
    user: { id: 'admin-1' }
  }
  const res = createResponse()

  await updateStudentApplicationStatus(req, res)

  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.body, {
    message: 'Student applications can only be marked as converted when an account is created from the application.'
  })
})

test('submitStudentIntake upserts the application payload and returns success', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'

  const upsertCalls = []
  const { submitStudentIntake } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => null,
        create: async (payload) => {
          upsertCalls.push(payload)
          return payload
        }
      },
      user: {
        findUnique: async () => null
      }
    }
  }))

  const req = {
    body: {
      fullName: 'Arman Dev',
      email: 'arman@example.com',
      phone: '9800000000',
      fatherName: 'Father Name',
      motherName: 'Mother Name',
      fatherPhone: '9800000001',
      motherPhone: '9800000002',
      bloodGroup: 'A+',
      localGuardianName: 'Guardian Name',
      localGuardianAddress: 'Kathmandu',
      localGuardianPhone: '9800000003',
      permanentAddress: 'Bhaktapur',
      temporaryAddress: 'Lalitpur',
      dateOfBirth: '2005-01-01',
      preferredDepartment: 'BCA'
    }
  }
  const res = createResponse()

  await submitStudentIntake(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.message, 'If this email is eligible, you will receive further instructions.')
  assert.equal(upsertCalls.length, 1)
  assert.equal(upsertCalls[0].data.email, 'arman@example.com')
  assert.equal(upsertCalls[0].data.preferredDepartment, 'BCA')
})

test('submitStudentIntake holds a resubmission over a reviewed application until the email owner confirms it', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  process.env.FRONTEND_URL = 'https://app.example.com'

  const upsertCalls = []
  const sentMail = []
  const { submitStudentIntake } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => ({ id: 'application-1', status: 'REVIEWED', fullName: 'Original Name' }),
        update: async (payload) => {
          upsertCalls.push(payload)
          return payload
        }
      },
      user: {
        findUnique: async () => null
      }
    },
    '../utils/mailer': {
      sendMail: async (message) => { sentMail.push(message) }
    }
  }))

  const req = {
    body: {
      fullName: 'Arman Dev',
      email: 'arman@example.com',
      phone: '9800000000',
      fatherName: 'Father Name',
      motherName: 'Mother Name',
      fatherPhone: '9800000001',
      motherPhone: '9800000002',
      bloodGroup: 'A+',
      localGuardianName: 'Guardian Name',
      localGuardianAddress: 'Kathmandu',
      localGuardianPhone: '9800000003',
      permanentAddress: 'Bhaktapur',
      temporaryAddress: 'Lalitpur',
      dateOfBirth: '2005-01-01',
      preferredDepartment: 'BCA'
    }
  }
  const res = createResponse()

  await submitStudentIntake(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.message, 'If this email is eligible, you will receive further instructions.')
  assert.equal(upsertCalls.length, 1)
  // Only the pending revision is stored: the reviewed record, its status and
  // its reviewer stay as they are.
  assert.deepEqual(Object.keys(upsertCalls[0].data).sort(), ['pendingRevision', 'pendingRevisionExpiresAt', 'pendingRevisionTokenHash'])
  assert.equal(upsertCalls[0].data.pendingRevision.fullName, 'Arman Dev')
  assert.equal(sentMail.length, 1)
  assert.equal(sentMail[0].to, 'arman@example.com')
  assert.match(sentMail[0].text, /^https:\/\/app\.example\.com\/student-intake\/confirm\?token=[0-9a-f]{64}$/)
})

test('a resubmission for a pending application waits for the mailbox owner to confirm it', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  const updates = []
  const mails = []

  const { submitStudentIntake } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/mailer': { sendMail: async (mail) => { mails.push(mail) } },
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => ({ id: 'application-1', status: 'PENDING', fullName: 'Someone Else' }),
        update: async (payload) => { updates.push(payload) },
        upsert: async () => {
          throw new Error('should not upsert')
        }
      },
      user: {
        findUnique: async () => null
      }
    }
  }))

  const req = {
    body: {
      fullName: 'Arman Dev',
      email: 'arman@example.com',
      phone: '9800000000',
      fatherName: 'Father Name',
      motherName: 'Mother Name',
      fatherPhone: '9800000001',
      motherPhone: '9800000002',
      bloodGroup: 'A+',
      localGuardianName: 'Guardian Name',
      localGuardianAddress: 'Kathmandu',
      localGuardianPhone: '9800000003',
      permanentAddress: 'Bhaktapur',
      temporaryAddress: 'Lalitpur',
      dateOfBirth: '2005-01-01',
      preferredDepartment: 'BCA'
    }
  }
  const res = createResponse()

  await submitStudentIntake(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body, {
    message: 'If this email is eligible, you will receive further instructions.'
  })
  // Kept aside, not applied: the details only replace the pending ones once
  // the owner of arman@example.com confirms them.
  assert.equal(updates.length, 1)
  assert.equal(updates[0].data.pendingRevision.fullName, 'Arman Dev')
  assert.equal(updates[0].data.fullName, undefined)
  assert.equal(mails[0].to, 'arman@example.com')
  // The application was never confirmed, so the email asks the owner to
  // confirm it, under the name being confirmed, not the one someone typed first.
  assert.equal(mails[0].subject, 'Confirm application')
})

test('a first application is held until the owner of its email confirms it', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  const creates = []
  const mails = []
  const { submitStudentIntake } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/mailer': { sendMail: async (mail) => { mails.push(mail) } },
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => null,
        create: async (payload) => { creates.push(payload); return { id: 'application-1' } }
      },
      user: { findUnique: async () => null }
    }
  }))
  const res = createResponse()
  await submitStudentIntake({
    body: {
      fullName: 'Arman Dev', email: 'arman@example.com', phone: '9800000000', fatherName: 'Father Name', motherName: 'Mother Name',
      fatherPhone: '9800000001', motherPhone: '9800000002', localGuardianName: 'Guardian Name', localGuardianAddress: 'Kathmandu',
      localGuardianPhone: '9800000003', permanentAddress: 'Bhaktapur', temporaryAddress: 'Lalitpur', dateOfBirth: '2005-01-01', preferredDepartment: 'BCA'
    }
  }, res)

  assert.equal(res.statusCode, 200)
  assert.equal(creates[0].data.emailConfirmedAt, null)
  assert.ok(creates[0].data.pendingRevisionTokenHash)
  assert.equal(mails.length, 1)
  assert.equal(mails[0].to, 'arman@example.com')
  assert.equal(mails[0].subject, 'Confirm application')
  assert.match(mails[0].text, /\/student-intake\/confirm\?token=/)
})

test('toggleUserStatus returns 409 when another request already changed the status', async () => {
  const auditCalls = []
  const { toggleUserStatus } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findFirst: async ({ select } = {}) => {
          if (select?.student || select?.instructor || select?.coordinator) {
            return {
              id: 'user-2',
              role: 'STUDENT',
              isActive: true,
              email: 'student@example.com',
              student: { department: 'BCA' },
              instructor: null,
              coordinator: null
            }
          }

          return {
            id: 'user-2',
            isActive: false
          }
        },
        updateMany: async () => ({ count: 0 })
      }
    },
    'bcryptjs': {
      hash: async () => 'hashed'
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      withEnrollmentLock: async (client, work) => work(client)
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async (payload) => {
        auditCalls.push(payload)
      }
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'user-2' },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await toggleUserStatus(req, res)

  assert.equal(res.statusCode, 409)
  assert.deepEqual(res.body, {
    message: 'User status changed before this request could be applied. Please refresh and try again.'
  })
  assert.equal(auditCalls.length, 0)
})

test('markAttendanceQR creates a present attendance record for eligible students', async () => {
  const createCalls = []
  const { markAttendanceQR } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'qr.controller.js'), {
    './shared': {
      QR_VALIDITY_MINUTES: 15,
      prisma: withTeachingLocks({
        subject: {
          findUnique: async () => ({ id: 'subject-1', name: 'Database Systems' })
        },
        subjectEnrollment: {
          findUnique: async () => ({ id: 'enrollment-1' })
        },
        attendance: {
          findUnique: async () => null,
          create: async (payload) => {
            createCalls.push(payload)
            return {
              id: 'attendance-1',
              status: 'PRESENT',
              date: payload.data.date,
              subject: { name: 'Database Systems', code: 'DBS101' },
              student: { user: { name: 'Arman Dev' } }
            }
          }
        }
      }),
      getDayRange: () => ({
        start: new Date('2026-04-03T00:00:00.000Z'),
        end: new Date('2026-04-04T00:00:00.000Z')
      }),
      getOwnedSubject: async () => ({}),
      createSignedQrPayload: () => 'signed',
      hashQrPayload: (value) => `hashed:${value}`,
      parseQrPayload: () => ({
        subjectId: 'subject-1',
        instructorId: 'instructor-1',
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      }),
      getDailyGateWindows: async () => ({}),
      normalizeSemesterList: () => [],
      getEligibleGateAttendanceForStudent: async () => ({}),
      upsertPresentAttendanceForRoutines: async () => ({}),
      syncClosedRoutineAbsences: async () => {},
      getStudentByIdCardQr: async () => ({}),
      recordAuditLog: async () => {}
    },
    '../../utils/redis': {
      getReadyRedisClient: async () => ({
        set: async () => 'OK',
        exists: async () => 0
      })
    },
    qrcode: {
      toDataURL: async () => 'data:image/png;base64,qr'
    }
  })

  const req = {
    body: { qrData: 'qr-payload' },
    user: { id: 'user-1', role: 'STUDENT' },
    student: { id: 'student-1' }
  }
  const res = createResponse()

  await markAttendanceQR(req, res)

  assert.equal(res.statusCode, 201)
  assert.match(res.body.message, /attendance marked successfully/i)
  assert.equal(createCalls.length, 1)
  assert.equal(createCalls[0].data.studentId, 'student-1')
  assert.equal(createCalls[0].data.subjectId, 'subject-1')
  assert.equal(createCalls[0].data.qrCode, 'hashed:qr-payload')
})

test('markAttendanceQR rejects replay when attendance already exists for the same student and subject', async () => {
  const createCalls = []
  const { markAttendanceQR } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'qr.controller.js'), {
    './shared': {
      QR_VALIDITY_MINUTES: 15,
      prisma: {
        subject: {
          findUnique: async () => ({ id: 'subject-1', name: 'Database Systems' })
        },
        subjectEnrollment: {
          findUnique: async () => ({ id: 'enrollment-1' })
        },
        attendance: {
          findUnique: async () => ({
            id: 'attendance-existing',
            status: 'ABSENT'
          }),
          create: async (payload) => {
            createCalls.push(payload)
            return payload
          }
        }
      },
      getDayRange: () => ({
        start: new Date('2026-04-03T00:00:00.000Z'),
        end: new Date('2026-04-04T00:00:00.000Z')
      }),
      getOwnedSubject: async () => ({}),
      createSignedQrPayload: () => 'signed',
      hashQrPayload: (value) => `hashed:${value}`,
      parseQrPayload: () => ({
        subjectId: 'subject-1',
        instructorId: 'instructor-1',
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      }),
      getDailyGateWindows: async () => ({}),
      normalizeSemesterList: () => [],
      getEligibleGateAttendanceForStudent: async () => ({}),
      upsertPresentAttendanceForRoutines: async () => ({}),
      syncClosedRoutineAbsences: async () => {},
      getStudentByIdCardQr: async () => ({}),
      recordAuditLog: async () => {}
    },
    '../../utils/redis': {
      getReadyRedisClient: async () => ({
        set: async () => 'OK',
        exists: async () => 0
      })
    },
    qrcode: {
      toDataURL: async () => 'data:image/png;base64,qr'
    }
  })

  const req = {
    body: { qrData: 'qr-payload' },
    user: { id: 'user-1', role: 'STUDENT' },
    student: { id: 'student-1' }
  }
  const res = createResponse()

  await markAttendanceQR(req, res)

  assert.equal(res.statusCode, 409)
  assert.deepEqual(res.body, {
    message: 'Attendance has already been recorded for this subject today.'
  })
  assert.equal(createCalls.length, 0)
})

test('markAttendanceQR rejects scans while Redis replay guard is unavailable', async () => {
  const createCalls = []
  const { markAttendanceQR } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'qr.controller.js'), {
    './shared': {
      QR_VALIDITY_MINUTES: 15,
      prisma: {
        subject: {
          findUnique: async () => ({ id: 'subject-1', name: 'Database Systems' })
        },
        subjectEnrollment: {
          findUnique: async () => ({ id: 'enrollment-1' })
        },
        attendance: {
          findUnique: async () => null,
          create: async (payload) => {
            createCalls.push(payload)
            return payload
          }
        }
      },
      getDayRange: () => ({
        start: new Date('2026-04-03T00:00:00.000Z'),
        end: new Date('2026-04-04T00:00:00.000Z')
      }),
      getOwnedSubject: async () => ({}),
      createSignedQrPayload: () => 'signed',
      hashQrPayload: (value) => `hashed:${value}`,
      parseQrPayload: () => ({
        subjectId: 'subject-1',
        instructorId: 'instructor-1',
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      }),
      getDailyGateWindows: async () => ({}),
      normalizeSemesterList: () => [],
      getEligibleGateAttendanceForStudent: async () => ({}),
      upsertPresentAttendanceForRoutines: async () => ({}),
      syncClosedRoutineAbsences: async () => {},
      getStudentByIdCardQr: async () => ({}),
      recordAuditLog: async () => {}
    },
    '../../utils/redis': {
      getReadyRedisClient: async () => null
    },
    qrcode: {
      toDataURL: async () => 'data:image/png;base64,qr'
    }
  })

  const req = {
    body: { qrData: 'qr-payload' },
    user: { id: 'user-1', role: 'STUDENT' },
    student: { id: 'student-1' }
  }
  const res = createResponse()

  await markAttendanceQR(req, res)

  assert.equal(res.statusCode, 503)
  assert.deepEqual(res.body, {
    message: 'Attendance service temporarily unavailable, try again shortly'
  })
  assert.equal(createCalls.length, 0)
})

test('scanStudentIdAttendance requires subjectId for instructor and coordinator scans', async () => {
  let gateEligibilityCalls = 0
  let ownedSubjectCalls = 0

  const { scanStudentIdAttendance } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'qr.controller.js'), {
    './shared': {
      QR_VALIDITY_MINUTES: 15,
      prisma: {
        subjectEnrollment: { findUnique: async () => ({ id: 'enrollment-1' }) },
        attendance: { upsert: async () => ({ id: 'attendance-1' }) }
      },
      getDayRange: () => ({
        start: new Date('2026-04-03T00:00:00.000Z'),
        end: new Date('2026-04-04T00:00:00.000Z')
      }),
      getOwnedSubject: async () => {
        ownedSubjectCalls += 1
        return { subject: { id: 'subject-1', name: 'DBS', code: 'DBS101', instructorId: 'instructor-1' }, instructor: { id: 'instructor-1' } }
      },
      createSignedQrPayload: () => 'signed',
      hashQrPayload: () => 'hashed',
      parseQrPayload: () => ({}),
      getDailyGateWindows: async () => ({}),
      normalizeSemesterList: () => [],
      getEligibleGateAttendanceForStudent: async () => {
        gateEligibilityCalls += 1
        return {}
      },
      upsertPresentAttendanceForRoutines: async () => ({ markedSubjects: [] }),
      getStudentByIdCardQr: async () => ({
        student: {
          id: 'student-1',
          rollNumber: 'BCA-001',
          semester: 4,
          section: 'A',
          user: { name: 'Arman Dev' }
        }
      }),
      recordAuditLog: async () => {}
    },
    qrcode: {
      toDataURL: async () => 'data:image/png;base64,qr'
    }
  })

  const req = {
    body: { qrData: 'student-id-qr' },
    user: { id: 'instructor-user-1', role: 'INSTRUCTOR' }
  }
  const res = createResponse()

  await scanStudentIdAttendance(req, res)

  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.body, { message: 'subjectId is required for instructor/coordinator scans' })
  assert.equal(gateEligibilityCalls, 0)
  assert.equal(ownedSubjectCalls, 0)
})

test('scanStudentIdAttendance allows gatekeeper scans without subjectId', async () => {
  let ownedSubjectCalls = 0
  let upsertCalls = 0
  let eligibilityStudent = null
  const redisSetCalls = []

  const { scanStudentIdAttendance } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'qr.controller.js'), {
    './shared': {
      QR_VALIDITY_MINUTES: 15,
      prisma: {
        subjectEnrollment: { findUnique: async () => ({ id: 'enrollment-1' }) },
        attendance: { upsert: async () => ({ id: 'attendance-1' }) }
      },
      getDayRange: () => ({
        start: new Date('2026-04-03T00:00:00.000Z'),
        end: new Date('2026-04-04T00:00:00.000Z')
      }),
      getOwnedSubject: async () => {
        ownedSubjectCalls += 1
        return {}
      },
      createSignedQrPayload: () => 'signed',
      hashQrPayload: () => 'hashed',
      parseQrPayload: () => ({}),
      getDailyGateWindows: async () => ({}),
      normalizeSemesterList: () => [],
      getEligibleGateAttendanceForStudent: async (student) => {
        eligibilityStudent = student
        return {
          routines: [{ id: 'routine-1', subjectId: 'subject-1' }],
          gateDay: {
            dayRange: {
              start: new Date('2026-04-03T00:00:00.000Z'),
              end: new Date('2026-04-04T00:00:00.000Z')
            }
          }
        }
      },
      upsertPresentAttendanceForRoutines: async () => {
        upsertCalls += 1
        return {
          markedSubjects: [{ subjectId: 'subject-1', status: 'PRESENT' }]
        }
      },
      getStudentByIdCardQr: async () => ({
        parsedQr: {
          expiresAt: new Date(Date.now() + 60_000).toISOString()
        },
        student: {
          id: 'student-1',
          rollNumber: 'BCA-001',
          semester: 4,
          section: 'A',
          department: 'BCA',
          user: { name: 'Arman Dev' }
        }
      }),
      recordAuditLog: async () => {}
    },
    '../../utils/redis': {
      getReadyRedisClient: async () => ({
        set: async (...args) => {
          redisSetCalls.push(args)
          return 'OK'
        }
      })
    },
    qrcode: {
      toDataURL: async () => 'data:image/png;base64,qr'
    }
  })

  const req = {
    body: { qrData: 'student-id-qr' },
    user: {
      id: 'gatekeeper-user-1',
      role: 'GATEKEEPER',
      gatekeeper: { id: 'gatekeeper-1', department: 'Computer Science' }
    },
    gatekeeper: { id: 'gatekeeper-1', department: 'Computer Science' }
  }
  const res = createResponse()

  await scanStudentIdAttendance(req, res)

  assert.equal(res.statusCode, 201)
  assert.equal(res.body.mode, 'GATE_WINDOW')
  assert.equal(upsertCalls, 1)
  assert.equal(ownedSubjectCalls, 0)
  assert.equal(eligibilityStudent.department, 'BCA')
  assert.deepEqual(res.body.markedSubjects, [{ subjectId: 'subject-1', status: 'PRESENT' }])
  assert.equal(redisSetCalls.length, 1)
  assert.match(redisSetCalls[0][0], /^qr-used:student-1:/)
  assert.equal(redisSetCalls[0][2].NX, true)
  assert.ok(redisSetCalls[0][2].EX > 0 && redisSetCalls[0][2].EX <= 60)
})

test('scanStudentIdAttendance rejects reused student ID QR scans when Redis reservation exists', async () => {
  let upsertCalls = 0

  const { scanStudentIdAttendance } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'qr.controller.js'), {
    './shared': {
      QR_VALIDITY_MINUTES: 15,
      prisma: {
        subjectEnrollment: { findUnique: async () => ({ id: 'enrollment-1' }) },
        attendance: { upsert: async () => ({ id: 'attendance-1' }) }
      },
      getDayRange: () => ({
        start: new Date('2026-04-03T00:00:00.000Z'),
        end: new Date('2026-04-04T00:00:00.000Z')
      }),
      getOwnedSubject: async () => ({}),
      createSignedQrPayload: () => 'signed',
      hashQrPayload: () => 'hashed',
      parseQrPayload: () => ({}),
      getDailyGateWindows: async () => ({}),
      normalizeSemesterList: () => [],
      getEligibleGateAttendanceForStudent: async () => ({
        routines: [{ id: 'routine-1', subjectId: 'subject-1' }],
        gateDay: {
          dayRange: {
            start: new Date('2026-04-03T00:00:00.000Z'),
            end: new Date('2026-04-04T00:00:00.000Z')
          }
        }
      }),
      upsertPresentAttendanceForRoutines: async () => {
        upsertCalls += 1
        return {
          markedSubjects: [{ subjectId: 'subject-1', status: 'PRESENT' }]
        }
      },
      getStudentByIdCardQr: async () => ({
        parsedQr: {
          expiresAt: new Date(Date.now() + 60_000).toISOString()
        },
        student: {
          id: 'student-1',
          rollNumber: 'BCA-001',
          semester: 4,
          section: 'A',
          user: { name: 'Arman Dev' }
        }
      }),
      recordAuditLog: async () => {}
    },
    '../../utils/redis': {
      getReadyRedisClient: async () => ({
        set: async () => null
      })
    },
    qrcode: {
      toDataURL: async () => 'data:image/png;base64,qr'
    }
  })

  const req = {
    body: { qrData: 'student-id-qr' },
    user: { id: 'gatekeeper-user-1', role: 'GATEKEEPER' }
  }
  const res = createResponse()

  await scanStudentIdAttendance(req, res)

  assert.equal(res.statusCode, 409)
  assert.deepEqual(res.body, {
    message: 'Student ID QR code has already been used for this scan window'
  })
  assert.equal(upsertCalls, 0)
})

test('getStudentIdQr creates a stable signed student QR payload with identity details', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'
  const encodedPayloads = []

  const { getStudentIdQr } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      user: {
        findUnique: async () => ({
          id: 'user-1',
          name: 'Arman Dev',
          email: 'student@example.com',
          phone: '9800000000',
          role: 'STUDENT',
          student: {
            id: 'student-1',
            rollNumber: 'BCA-001',
            department: 'BCA',
            semester: 4,
            section: 'A'
          }
        })
      }
    },
    qrcode: {
      toDataURL: async (value) => {
        encodedPayloads.push(value)
        return 'data:image/png;base64,qr'
      }
    }
  }))

  const req = {
    user: { id: 'user-1', role: 'STUDENT' }
  }
  const res = createResponse()

  await getStudentIdQr(req, res)
  const secondRes = createResponse()
  await getStudentIdQr(req, secondRes)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.qrCode, 'data:image/png;base64,qr')
  assert.equal(res.body.name, 'Arman Dev')
  assert.equal(res.body.rollNumber, 'BCA-001')
  assert.equal(res.body.semester, 4)
  assert.equal(res.body.section, 'A')
  assert.equal(res.body.expiresAt, undefined)
  assert.equal(res.body.validity, 'Valid until semester or section changes')
  assert.equal(encodedPayloads[0], encodedPayloads[1])

  const parsed = JSON.parse(encodedPayloads[0])
  assert.equal(parsed.kid, 'legacy')
  assert.equal(parsed.payload.type, 'Student')
  assert.equal(parsed.payload.studentId, 'student-1')
  assert.equal(parsed.payload.name, 'Arman Dev')
  assert.equal(parsed.payload.rollNumber, 'BCA-001')
  assert.equal(parsed.payload.semester, 4)
  assert.equal(parsed.payload.section, 'A')
  assert.equal(parsed.payload.email, undefined)
  assert.equal(parsed.payload.phone, undefined)
  assert.equal(parsed.payload.issuedAt, undefined)
  assert.equal(parsed.payload.expiresAt, undefined)
})

test('getStudentByIdCardQr accepts student ID QR payloads without expiry', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'

  const { getStudentByIdCardQr } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'shared.js'), {
    '../../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          rollNumber: 'BCA-001',
          semester: 4,
          section: 'A',
          user: {
            id: 'user-1',
            name: 'Arman Dev',
            email: 'student@example.com',
            isActive: true,
            deletedAt: null
          }
        })
      }
    },
    '../../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../../utils/security': {
      getRequiredSecret: () => 'test-qr-secret'
    }
  })

  const qrData = createSignedStudentIdQr({
    type: 'Student',
    studentId: 'student-1',
    semester: 4,
    rollNumber: 'BCA-001',
    section: 'A'
  })

  const result = await getStudentByIdCardQr(qrData)

  assert.equal(result.student.id, 'student-1')
  assert.equal(result.parsedQr.rollNumber, 'BCA-001')
})

test('getStudentByIdCardQr rejects student ID QR payloads after the semester changes', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'

  const { getStudentByIdCardQr } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'shared.js'), {
    '../../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          semester: 5,
          user: {
            id: 'user-1',
            name: 'Arman Dev',
            email: 'student@example.com',
            isActive: true,
            deletedAt: null
          }
        })
      }
    },
    '../../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../../utils/security': {
      getRequiredSecret: () => 'test-qr-secret'
    }
  })

  const qrData = createSignedStudentIdQr({
    type: 'Student',
    studentId: 'student-1',
    rollNumber: 'BCA-001',
    semester: 4
  })

  const result = await getStudentByIdCardQr(qrData)

  assert.deepEqual(result, {
    error: {
      status: 400,
      message: 'Student ID QR code is no longer valid for the current semester'
    }
  })
})

test('getStudentByIdCardQr refuses a card whose roll number now belongs to another student, and cards without a student ID', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'

  const { getStudentByIdCardQr } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'shared.js'), {
    '../../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-new',
          semester: 4,
          section: 'A',
          user: { id: 'user-new', name: 'New Holder', email: 'new@example.com', isActive: true, deletedAt: null }
        })
      }
    },
    '../../utils/audit': { recordAuditLog: async () => {} },
    '../../utils/security': { getRequiredSecret: () => 'test-qr-secret' }
  })

  const reassigned = await getStudentByIdCardQr(createSignedStudentIdQr({
    type: 'Student', studentId: 'student-old', rollNumber: 'BCA-001', semester: 4, section: 'A'
  }))
  assert.equal(reassigned.error?.status, 400)
  assert.equal(reassigned.student, undefined)

  const legacy = await getStudentByIdCardQr(createSignedStudentIdQr({
    type: 'Student', rollNumber: 'BCA-001', semester: 4, section: 'A'
  }))
  assert.equal(legacy.error?.status, 400)
  assert.match(legacy.error.message, /out of date/)
})

test('getStudentScheduledRoutinesForDay includes general-department routines for department students', async () => {
  const findManyCalls = []

  const { getStudentScheduledRoutinesForDay } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'shared.js'), {
    '../../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          semester: 3,
          department: 'BCA',
          section: 'A'
        })
      },
      routine: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        }
      }
    },
    '../../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../../utils/security': {
      getRequiredSecret: () => 'test-qr-secret'
    }
  })

  await getStudentScheduledRoutinesForDay({ studentId: 'student-1', dayOfWeek: 'SUNDAY' })

  assert.equal(findManyCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where.AND, [
    { OR: [{ department: null }, { department: '' }, { department: 'BCA' }] },
    { OR: [{ section: null }, { section: 'A' }] }
  ])
})

test('getOwnedSubject blocks coordinators from managing attendance outside their department', async () => {
  const { getOwnedSubject } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'shared.js'), {
    '../../utils/prisma': {
      subject: {
        findUnique: async () => ({
          id: 'subject-nursing-1',
          name: 'Clinical Practice',
          department: 'NURSING',
          instructorId: 'instructor-1',
          instructor: null
        })
      }
    },
    '../../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../../utils/security': {
      getRequiredSecret: () => 'test-qr-secret'
    }
  })

  const result = await getOwnedSubject('subject-nursing-1', {
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'CS' }
  })

  assert.deepEqual(result, {
    error: {
      status: 403,
      message: 'You can only manage attendance for subjects in your department'
    }
  })
})

test('exportMyMarksheetPdf streams a semester marksheet for published student results', async () => {
  const docOperations = []
  let rankingQueryCalled = false
  class MockPdfDocument {
    constructor() {
      this.y = 0
    }

    pipe(target) {
      this.target = target
      return this
    }

    fontSize(value) {
      docOperations.push(['fontSize', value])
      return this
    }

    text(value) {
      docOperations.push(['text', value])
      return this
    }

    moveDown() {
      docOperations.push(['moveDown'])
      return this
    }

    addPage() {
      docOperations.push(['addPage'])
      return this
    }

    fillColor(value) {
      docOperations.push(['fillColor', value])
      return this
    }

    end() {
      docOperations.push(['end'])
      return this
    }
  }

  const { exportMyMarksheetPdf } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      $queryRaw: async () => {
        rankingQueryCalled = true
        return [{ studentId: 'student-1', rank: 1, cohortSize: 2 }]
      },
      mark: {
        findMany: async ({ where, distinct } = {}) => {
          if (distinct) {
            return [{ examType: 'FINAL' }]
          }

          if (where?.studentId === 'student-1') {
            return [
              {
                id: 'mark-1',
                studentId: 'student-1',
                subjectId: 'subject-1',
                obtainedMarks: 88,
                totalMarks: 100,
                remarks: 'Great work',
                subject: { name: 'Database Systems', code: 'DBS101', semester: 3 }
              },
              {
                id: 'mark-2',
                studentId: 'student-1',
                subjectId: 'subject-2',
                obtainedMarks: 76,
                totalMarks: 100,
                remarks: '',
                subject: { name: 'Operating Systems', code: 'OS201', semester: 3 }
              }
            ]
          }

          throw new Error('cohort marks should not be loaded into memory')
        },
        count: async () => 2
      },
      student: {
        findUnique: async () => ({
          id: 'student-1',
          rollNumber: 'STU-001',
          semester: 3,
          section: 'A',
          department: 'BCA',
          user: { name: 'Arman Dev', email: 'arman@example.com' }
        })
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 10, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: MockPdfDocument
  })

  const req = {
    query: { examType: 'FINAL' },
    student: { id: 'student-1', semester: 3, department: 'BCA', section: 'A' }
  }
  const res = createResponse()

  await exportMyMarksheetPdf(req, res)

  assert.equal(res.headers['Content-Type'], 'application/pdf')
  assert.match(res.headers['Content-Disposition'], /marksheet-stu-001-sem-3-final\.pdf/i)
  assert.equal(rankingQueryCalled, false)
  assert.ok(docOperations.some((operation) => operation[0] === 'text' && /Semester Marksheet/i.test(operation[1])))
  assert.equal(docOperations.some((operation) => operation[0] === 'text' && /Semester Rank/i.test(operation[1])), false)
  assert.ok(docOperations.some((operation) => operation[0] === 'text' && /Database Systems/i.test(operation[1])))
  assert.ok(docOperations.some((operation) => operation[0] === 'end'))
})

test('getMyMarksSummary returns student rank metrics without peer leaderboard data', async () => {
  let rankingQueryCalled = false
  const { getMyMarksSummary } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      $queryRaw: async () => {
        rankingQueryCalled = true
        return [{ studentId: 'student-1', rank: 1, cohortSize: 2 }]
      },
      mark: {
        findMany: async ({ where, distinct } = {}) => {
          if (distinct) {
            return [{ examType: 'FINAL' }]
          }

          if (where?.studentId === 'student-1') {
            return [
              {
                id: 'mark-1',
                studentId: 'student-1',
                subjectId: 'subject-1',
                obtainedMarks: 88,
                totalMarks: 100,
                remarks: '',
                subject: { name: 'Database Systems', code: 'DBS101', semester: 3 }
              }
            ]
          }

          throw new Error('cohort marks should not be loaded into memory')
        },
        count: async () => 1
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 10, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    query: { examType: 'FINAL' },
    student: { id: 'student-1', semester: 3, department: 'BCA', section: 'A' }
  }
  const res = createResponse()

  await getMyMarksSummary(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(rankingQueryCalled, true)
  assert.equal(res.body.ranking.rank, 1)
  assert.equal(res.body.ranking.cohortSize, 2)
  assert.equal(res.body.ranking.percentile, 100)
  assert.deepEqual(res.body.ranking.scope, {
    semester: 3,
    department: 'BCA',
    section: 'A'
  })
  assert.equal('topStudents' in res.body.ranking, false)
})

test('getDayRange uses the configured attendance timezone for date boundaries', () => {
  const previousTimezone = process.env.ATTENDANCE_TIMEZONE
  process.env.ATTENDANCE_TIMEZONE = 'Asia/Kathmandu'
  try {
    const { getDayRange } = loadWithMocks(resolveFromTest('src', 'controllers', 'attendance', 'shared.js'), {
      '../../utils/prisma': {},
      '../../utils/audit': {
        recordAuditLog: async () => {}
      },
      '../../utils/security': {
        getRequiredSecret: () => 'test-secret'
      }
    })

    const range = getDayRange('2026-04-04')

    assert.equal(range.start.toISOString(), '2026-04-03T18:15:00.000Z')
    assert.equal(range.end.toISOString(), '2026-04-04T18:15:00.000Z')
  } finally {
    if (previousTimezone === undefined) {
      delete process.env.ATTENDANCE_TIMEZONE
    } else {
      process.env.ATTENDANCE_TIMEZONE = previousTimezone
    }
  }
})

test('publishMarks publishes marks for an admin-selected scope and returns count', async () => {
  const updateManyCalls = []
  const countCalls = []
  const notified = []
  const db = {
      mark: {
        count: async (payload) => {
          countCalls.push(payload)
          return 2
        },
        // The students told are read from the rows the update changed.
        updateManyAndReturn: async (payload) => {
          updateManyCalls.push(payload)
          return [
            { studentId: 'student-1', subjectId: 'subject-1' },
            { studentId: 'student-2', subjectId: 'subject-1' }
          ]
        },
        findMany: async () => { throw new Error('recipients come from the update, not a separate read') }
      },
      student: {
        findMany: async ({ where }) => where.id.in.map((id) => ({ userId: `user-${id}` }))
      },
      subject: {
        findMany: async () => [{ name: 'Database Systems' }]
      }
  }
  db.$transaction = async (work) => work(db)
  const { publishMarks } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': db,
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 10, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async (payload) => { notified.push(payload); return { count: 2 } }
    }
  })

  const req = {
    body: {
      subjectId: 'subject-1',
      examType: 'MIDTERM'
    },
    user: { id: 'admin-user-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await publishMarks(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.count, 2)
  assert.equal(countCalls.length, 1)
  assert.equal(updateManyCalls.length, 1)
  assert.equal(updateManyCalls[0].where.subjectId, 'subject-1')
  assert.equal(updateManyCalls[0].where.examType, 'MIDTERM')
  // Only marks not yet published are published, and the notification key
  // carries this publication's time, so a corrected result is announced.
  assert.equal(updateManyCalls[0].where.isPublished, false)
  const publishedAt = updateManyCalls[0].data.publishedAt.toISOString()
  assert.equal(notified[0].dedupeKeyFactory('user-student-1'), `marks-published:user-student-1:MIDTERM:subject-1:${publishedAt}`)
  assert.deepEqual(notified[0].userIds, ['user-student-1', 'user-student-2'])
  assert.match(notified[0].message, /Database Systems/)
})

test('deleteMarks blocks coordinators from deleting marks outside their department', async () => {
  const deleteCalls = []
  const { deleteMarks } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      mark: {
        findUnique: async () => ({
          id: 'mark-1',
          studentId: 'student-1',
          subjectId: 'subject-1',
          examType: 'FINAL'
        }),
        delete: async (payload) => {
          deleteCalls.push(payload)
          return payload
        }
      },
      subject: {
        findUnique: async () => ({
          id: 'subject-1',
          name: 'Accounting',
          code: 'ACC101',
          department: 'BBS',
          instructorId: 'instructor-1',
          instructor: null
        })
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { id: 'mark-1' },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await deleteMarks(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only manage marks for subjects in your department'
  })
  assert.equal(deleteCalls.length, 0)
})

test('getMarksBySubject blocks coordinators from viewing subjects outside their department', async () => {
  const findManyCalls = []
  const { getMarksBySubject } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({
          id: 'subject-1',
          name: 'Accounting',
          code: 'ACC101',
          department: 'BBS',
          instructorId: 'instructor-1',
          instructor: null
        })
      },
      mark: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async () => 0
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { subjectId: 'subject-1' },
    query: {},
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await getMarksBySubject(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only view marks for subjects in your department'
  })
  assert.equal(findManyCalls.length, 0)
})

test('getMarksBySubject blocks instructors from viewing subjects assigned to a different instructor', async () => {
  const findManyCalls = []
  const { getMarksBySubject } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({
          id: 'subject-1',
          name: 'Accounting',
          code: 'ACC101',
          department: 'BCA',
          instructorId: 'instructor-2',
          instructor: null
        })
      },
      mark: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async () => 0
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { subjectId: 'subject-1' },
    query: {},
    user: { id: 'instructor-user-1', role: 'INSTRUCTOR' },
    instructor: { id: 'instructor-1' }
  }
  const res = createResponse()

  await getMarksBySubject(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only view marks for your assigned subjects'
  })
  assert.equal(findManyCalls.length, 0)
})

test('getStudentResultForStaff blocks coordinators from viewing students outside their department', async () => {
  const markFindManyCalls = []
  const { getStudentResultForStaff } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          rollNumber: '23-001',
          semester: 3,
          section: 'A',
          department: 'BBS',
          user: {
            id: 'student-user-1',
            name: 'Student One',
            email: 'student@example.com',
            isActive: true,
            deletedAt: null
          }
        })
      },
      subjectEnrollment: {
        findFirst: async () => {
          throw new Error('coordinator checks should not query enrollments')
        }
      },
      mark: {
        findMany: async (payload) => {
          markFindManyCalls.push(payload)
          return []
        }
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { studentId: 'student-1' },
    query: {},
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await getStudentResultForStaff(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only view marks for students in your department'
  })
  assert.equal(markFindManyCalls.length, 0)
})

test('getStudentResultForStaff blocks instructors from viewing students outside assigned subjects', async () => {
  const markFindManyCalls = []
  const enrollmentFindFirstCalls = []
  const { getStudentResultForStaff } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          rollNumber: '23-001',
          semester: 3,
          section: 'A',
          department: 'BCA',
          user: {
            id: 'student-user-1',
            name: 'Student One',
            email: 'student@example.com',
            isActive: true,
            deletedAt: null
          }
        })
      },
      subjectEnrollment: {
        findFirst: async (payload) => {
          enrollmentFindFirstCalls.push(payload)
          return null
        }
      },
      mark: {
        findMany: async (payload) => {
          markFindManyCalls.push(payload)
          return []
        }
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { studentId: 'student-1' },
    query: {},
    user: { id: 'instructor-user-1', role: 'INSTRUCTOR' },
    instructor: { id: 'instructor-1' }
  }
  const res = createResponse()

  await getStudentResultForStaff(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only view marks for students enrolled in your assigned subjects'
  })
  assert.equal(markFindManyCalls.length, 0)
  assert.deepEqual(enrollmentFindFirstCalls[0].where, {
    studentId: 'student-1',
    subject: {
      instructorId: 'instructor-1'
    }
  })
})

test('getStudentResultForStaff scopes instructor result queries to assigned subjects', async () => {
  const markFindManyCalls = []
  const enrollmentFindFirstCalls = []
  const { getStudentResultForStaff } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          rollNumber: '23-001',
          semester: 3,
          section: 'A',
          department: 'BCA',
          user: {
            id: 'student-user-1',
            name: 'Student One',
            email: 'student@example.com',
            isActive: true,
            deletedAt: null
          }
        })
      },
      subjectEnrollment: {
        findFirst: async (payload) => {
          enrollmentFindFirstCalls.push(payload)
          return { id: 'enrollment-1' }
        }
      },
      mark: {
        findMany: async (payload) => {
          markFindManyCalls.push(payload)
          return []
        }
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    params: { studentId: 'student-1' },
    query: { examType: 'FINAL' },
    user: { id: 'instructor-user-1', role: 'INSTRUCTOR' },
    instructor: { id: 'instructor-1' }
  }
  const res = createResponse()

  await getStudentResultForStaff(req, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(enrollmentFindFirstCalls[0].where, {
    studentId: 'student-1',
    subject: {
      instructorId: 'instructor-1'
    }
  })
  assert.deepEqual(markFindManyCalls[0].where, {
    studentId: 'student-1',
    examType: 'FINAL',
    subject: {
      instructorId: 'instructor-1'
    }
  })
})

test('getMarksReview scopes coordinators to their department', async () => {
  const findManyCalls = []
  const countCalls = []
  const groupByCalls = []
  const { getMarksReview } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({
          id: 'subject-1',
          department: 'BCA',
          instructorId: 'instructor-1'
        })
      },
      mark: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async (payload) => {
          countCalls.push(payload)
          return 0
        },
        groupBy: async (payload) => {
          groupByCalls.push(payload)
          return []
        }
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    query: {
      examType: 'FINAL',
      subjectId: 'subject-1'
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await getMarksReview(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls.length, 1)
  assert.equal(countCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where, {
    subjectId: 'subject-1',
    examType: 'FINAL',
    subject: {
      department: 'BCA'
    }
  })
  assert.deepEqual(countCalls[0].where, findManyCalls[0].where)
  assert.deepEqual(groupByCalls[0].where, findManyCalls[0].where)
})

test('getMarksReview counts published results across every page, not just the current one', async () => {
  const { getMarksReview } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      subject: { findUnique: async () => ({ id: 'subject-1', department: 'BCA' }) },
      mark: {
        // Page 1 holds two unpublished results only.
        findMany: async () => [
          { id: 'm1', examType: 'FINAL', isPublished: false, obtainedMarks: 10, totalMarks: 20 },
          { id: 'm2', examType: 'FINAL', isPublished: false, obtainedMarks: 12, totalMarks: 20 }
        ],
        count: async () => 5,
        groupBy: async () => [
          { examType: 'FINAL', isPublished: false, _count: { _all: 2 } },
          { examType: 'FINAL', isPublished: true, _count: { _all: 2 } },
          { examType: 'MIDTERM', isPublished: true, _count: { _all: 1 } }
        ]
      }
    },
    '../utils/pagination': { getPagination: () => ({ page: 1, limit: 2, skip: 0 }) },
    '../utils/audit': { recordAuditLog: async () => {} },
    '../utils/notifications': { createNotifications: async () => {} },
    pdfkit: class MockPdfDocument {}
  })

  const res = createResponse()
  await getMarksReview({ query: {}, user: { id: 'admin-1', role: 'ADMIN' } }, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.stats.total, 5)
  assert.equal(res.body.stats.published, 3)
  assert.equal(res.body.stats.unpublished, 2)
  assert.deepEqual(res.body.stats.byExamType.find((item) => item.examType === 'FINAL'), { examType: 'FINAL', count: 4, published: 2 })
})

test('updateMarks refuses a score above the stored total', async () => {
  const updates = []
  const marksPrisma = {
    mark: {
      findUnique: async () => ({ id: 'mark-1', subjectId: 'subject-1', totalMarks: 100 }),
      update: async (payload) => { updates.push(payload); return { id: 'mark-1', ...payload.data, totalMarks: 100 } }
    },
    subject: { findUnique: async () => ({ id: 'subject-1', department: 'BCA', instructor: null }) },
    $queryRaw: async () => [{ instructorId: null, department: 'BCA' }]
  }
  marksPrisma.$transaction = async (work) => work(marksPrisma)
  const { updateMarks } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': marksPrisma,
    '../utils/audit': { recordAuditLog: async () => {} },
    '../utils/notifications': { createNotifications: async () => {} },
    pdfkit: class MockPdfDocument {}
  })

  const over = createResponse()
  await updateMarks({ params: { id: 'mark-1' }, body: { obtainedMarks: 101 }, user: { id: 'admin-1', role: 'ADMIN' } }, over)
  assert.equal(over.statusCode, 400)
  assert.equal(updates.length, 0)

  const atMax = createResponse()
  await updateMarks({ params: { id: 'mark-1' }, body: { obtainedMarks: 100 }, user: { id: 'admin-1', role: 'ADMIN' } }, atMax)
  assert.equal(atMax.statusCode, 200)
  assert.equal(updates.length, 1)
})

test('getMarksReview blocks coordinators without a configured department', async () => {
  const findManyCalls = []
  const countCalls = []
  const { getMarksReview } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': {
      mark: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async (payload) => {
          countCalls.push(payload)
          return 0
        }
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    query: {
      examType: 'FINAL',
      subjectId: 'subject-2'
    },
    user: { id: 'coordinator-user-2', role: 'COORDINATOR' },
    coordinator: { department: null }
  }
  const res = createResponse()

  await getMarksReview(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'Coordinator department is not configured yet'
  })
  assert.equal(findManyCalls.length, 0)
  assert.equal(countCalls.length, 0)
})

test('createRoutine blocks instructor double-booking with a specific error', async () => {
  const { createRoutine } = loadWithMocks(resolveFromTest('src', 'controllers', 'routine.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({ id: 'subject-1', semester: 3, department: 'BCA' })
      },
      instructor: {
        findUnique: async () => ({ id: 'instructor-1', department: 'BCA' })
      },
      routine: {
        findFirst: async () => ({
          id: 'routine-2',
          instructorId: 'instructor-1',
          room: 'Room 102'
        })
      }
    }
  })

  const req = {
    body: {
      subjectId: 'subject-1',
      instructorId: 'instructor-1',
      department: 'BCA',
      semester: 3,
      section: 'A',
      dayOfWeek: 'SUNDAY',
      startTime: '10:00',
      endTime: '11:00',
      room: 'Room 101'
    }
  }
  const res = createResponse()

  await createRoutine(req, res)

  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.body, {
    message: 'This instructor already has a class at this time.'
  })
})

test('createRoutine allows combined classes sharing the same room and combinedGroupId', async () => {
  const createCalls = []
  const findFirstCalls = []
  const { createRoutine } = loadWithMocks(resolveFromTest('src', 'controllers', 'routine.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({ id: 'subject-1', semester: 3, department: 'BCA' })
      },
      instructor: {
        findUnique: async () => ({ id: 'instructor-1', department: 'BCA' })
      },
      routine: {
        findFirst: async (payload) => {
          findFirstCalls.push(payload)
          return null
        },
        create: async (payload) => {
          createCalls.push(payload)
          return {
            id: 'routine-1',
            ...payload.data,
            subject: { id: 'subject-1', name: 'DSA', code: 'CSC201', semester: 3, department: 'BCA' },
            instructor: { id: 'instructor-1', user: { name: 'Instructor One' } }
          }
        }
      }
    }
  })

  const req = {
    body: {
      subjectId: 'subject-1',
      instructorId: 'instructor-1',
      department: 'BCA',
      semester: 3,
      section: 'A',
      combinedGroupId: '123e4567-e89b-12d3-a456-426614174000',
      dayOfWeek: 'SUNDAY',
      startTime: '10:00',
      endTime: '11:00',
      room: 'Room 101'
    }
  }
  const res = createResponse()

  await createRoutine(req, res)

  assert.equal(res.statusCode, 201)
  // Only the same group is let through: ordinary classes (NULL group) and other
  // groups still clash on the room and on the instructor.
  const outsideGroup = { OR: [{ combinedGroupId: null }, { combinedGroupId: { not: '123e4567-e89b-12d3-a456-426614174000' } }] }
  const roomBranch = findFirstCalls[0].where.OR.find((/** @type {any} */ branch) => branch.room)
  const instructorBranch = findFirstCalls[0].where.OR.find((/** @type {any} */ branch) => branch.instructorId)
  assert.deepEqual(roomBranch.AND[1], outsideGroup)
  assert.deepEqual(instructorBranch.AND[1], outsideGroup)
  assert.equal(createCalls[0].data.combinedGroupId, '123e4567-e89b-12d3-a456-426614174000')
})

test('getOverlapFilter lets an ordinary class clash with a combined class', () => {
  const { getOverlapFilter } = loadWithMocks(resolveFromTest('src', 'services', 'routine.service.js'), {
    '../utils/prisma': {}
  })
  const filter = getOverlapFilter({
    dayOfWeek: 'SUNDAY', startTime: '10:00', endTime: '11:00', semester: 3, department: 'BCA',
    room: 'Room 101', instructorId: 'instructor-1', combinedGroupId: null
  })
  // No group filter at all: every overlapping class in the room or of the
  // instructor counts, combined or not.
  for (const branch of filter.OR) {
    assert.equal(JSON.stringify(branch).includes('combinedGroupId'), false)
  }
})

test('createRoutine stores workshop class type with laptop note', async () => {
  const createCalls = []
  const { createRoutine } = loadWithMocks(resolveFromTest('src', 'controllers', 'routine.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({ id: 'subject-1', semester: 3, department: 'BCA' })
      },
      instructor: {
        findUnique: async () => ({ id: 'instructor-1', department: 'BCA' })
      },
      routine: {
        findFirst: async () => null,
        create: async (payload) => {
          createCalls.push(payload)
          return {
            id: 'routine-1',
            ...payload.data,
            subject: { id: 'subject-1', name: 'DSA', code: 'CSC201', semester: 3, department: 'BCA' },
            instructor: { id: 'instructor-1', user: { name: 'Instructor One' } }
          }
        }
      }
    }
  })

  const req = {
    body: {
      subjectId: 'subject-1',
      instructorId: 'instructor-1',
      department: 'BCA',
      semester: 3,
      section: 'A',
      dayOfWeek: 'SUNDAY',
      startTime: '10:00',
      endTime: '11:00',
      classType: 'WORKSHOP',
      room: 'Lab 1'
    }
  }
  const res = createResponse()

  await createRoutine(req, res)

  assert.equal(res.statusCode, 201)
  assert.equal(createCalls[0].data.classType, 'WORKSHOP')
  assert.equal(createCalls[0].data.note, 'Laptop is compulsory for workshop.')
})

test('createRoutine returns a friendly error when the database uniqueness guard catches an instructor race', async () => {
  const { createRoutine } = loadWithMocks(resolveFromTest('src', 'controllers', 'routine.controller.js'), {
    '../utils/prisma': {
      subject: {
        findUnique: async () => ({ id: 'subject-1', semester: 3, department: 'BCA' })
      },
      instructor: {
        findUnique: async () => ({ id: 'instructor-1', department: 'BCA' })
      },
      routine: {
        findFirst: async () => null,
        create: async () => {
          const error = new Error('Unique constraint failed')
          error.code = 'P2002'
          throw error
        }
      }
    }
  })

  const req = {
    body: {
      subjectId: 'subject-1',
      instructorId: 'instructor-1',
      department: 'BCA',
      semester: 3,
      section: 'A',
      dayOfWeek: 'SUNDAY',
      startTime: '10:00',
      endTime: '11:00',
      room: 'Room 101'
    }
  }
  const res = createResponse()

  await createRoutine(req, res)

  assert.equal(res.statusCode, 400)
  assert.deepEqual(res.body, {
    message: 'This instructor already has a class at this time.'
  })
})

test('getAllRoutines shows all section routines to students without an assigned section', async () => {
  const findManyCalls = []

  const { getAllRoutines } = loadWithMocks(resolveFromTest('src', 'controllers', 'routine.controller.js'), {
    '../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          semester: 3,
          department: 'BCA',
          section: null
        })
      },
      routine: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        }
      }
    }
  })

  const req = {
    query: {},
    user: { id: 'user-student-1', role: 'STUDENT' }
  }
  const res = createResponse()

  await getAllRoutines(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where.AND, [
    {},
    { semester: 3 },
    { OR: [{ department: null }, { department: '' }, { department: 'BCA' }] }
  ])
})

test('getAllRoutines keeps general routines visible when student section query is present', async () => {
  const findManyCalls = []

  const { getAllRoutines } = loadWithMocks(resolveFromTest('src', 'controllers', 'routine.controller.js'), {
    '../utils/prisma': {
      student: {
        findUnique: async () => ({
          id: 'student-1',
          semester: 3,
          department: 'BCA',
          section: 'A'
        })
      },
      routine: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        }
      }
    }
  })

  const req = {
    query: { department: 'BCA', semester: '3', section: 'A' },
    user: { id: 'user-student-1', role: 'STUDENT' }
  }
  const res = createResponse()

  await getAllRoutines(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where.AND, [
    {},
    { semester: 3 },
    { OR: [{ department: null }, { department: '' }, { department: 'BCA' }] },
    { OR: [{ section: null }, { section: 'A' }] }
  ])
})

test('getAllSubjects scopes coordinator queries to their own department', async () => {
  const findManyCalls = []

  const { getAllSubjects } = loadWithMocks(resolveFromTest('src', 'controllers', 'subject.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async () => ({ name: 'BCA', code: 'BCA' })
      },
      subject: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        },
        count: async () => 0
      }
    },
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 20, skip: 0 })
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/enrollment': {
      enrollMatchingStudentsInSubject: async () => {},
      syncMatchingStudentsForSubject: async () => {}
    }
  })

  const req = {
    query: {},
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await getAllSubjects(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where, {
    AND: [
      {},
      {
        department: {
          in: ['BCA']
        }
      }
    ]
  })
})

test('createSubject blocks coordinators from creating subjects outside their department', async () => {
  const { createSubject } = loadWithMocks(resolveFromTest('src', 'controllers', 'subject.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async ({ where }) => {
          if (where?.OR?.some((entry) => entry.name === 'BCA' || entry.code === 'BCA')) {
            return { name: 'BCA', code: 'BCA' }
          }

          return null
        }
      },
      subject: {
        findUnique: async () => null,
        create: async () => {
          throw new Error('should not create')
        }
      }
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/enrollment': {
      enrollMatchingStudentsInSubject: async () => {},
      syncMatchingStudentsForSubject: async () => {}
    }
  })

  const req = {
    body: {
      name: 'Accounting',
      code: 'ACC101',
      description: '',
      semester: 1,
      department: 'BBS',
      instructorId: ''
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await createSubject(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only manage subjects in your own department'
  })
})

test('getAllRoutines scopes coordinator queries to their own department', async () => {
  const findManyCalls = []

  const { getAllRoutines } = loadWithMocks(resolveFromTest('src', 'controllers', 'routine.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async () => ({ name: 'BCA', code: 'BCA' })
      },
      routine: {
        findMany: async (payload) => {
          findManyCalls.push(payload)
          return []
        }
      }
    }
  })

  const req = {
    query: {},
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await getAllRoutines(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(findManyCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where, {
    AND: [
      {},
      {
        department: {
          in: ['BCA']
        }
      }
    ]
  })
})

test('createRoutine blocks coordinators from creating routines outside their department', async () => {
  const { createRoutine } = loadWithMocks(resolveFromTest('src', 'controllers', 'routine.controller.js'), {
    '../utils/prisma': {
      department: {
        findFirst: async ({ where }) => {
          if (where?.OR?.some((entry) => entry.name === 'BCA' || entry.code === 'BCA')) {
            return { name: 'BCA', code: 'BCA' }
          }

          return null
        }
      },
      subject: {
        findUnique: async () => ({ id: 'subject-1', semester: 3, department: 'BBS' })
      },
      instructor: {
        findUnique: async () => ({ id: 'instructor-1', department: 'BBS' })
      },
      routine: {
        findFirst: async () => null,
        create: async () => {
          throw new Error('should not create')
        }
      }
    }
  })

  const req = {
    body: {
      subjectId: 'subject-1',
      instructorId: 'instructor-1',
      department: 'BBS',
      semester: 3,
      section: 'A',
      dayOfWeek: 'SUNDAY',
      startTime: '10:00',
      endTime: '11:00',
      room: 'Room 101'
    },
    user: { id: 'coordinator-user-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' }
  }
  const res = createResponse()

  await createRoutine(req, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.body, {
    message: 'You can only manage routines in your own department'
  })
})

test('getActivity marks the current session by id without selecting tokenHash in the sessions query', async () => {
  const refreshTokenFindManyCalls = []
  const refreshTokenFindFirstCalls = []

  const { getActivity } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      auditLog: {
        findMany: async () => ([
          {
            id: 'audit-1',
            action: 'LOGIN_SUCCESS',
            entityType: 'AUTH',
            metadata: { ipAddress: '127.0.0.1' },
            createdAt: new Date('2026-04-13T08:00:00.000Z')
          }
        ])
      },
      refreshToken: {
        findFirst: async (payload) => {
          refreshTokenFindFirstCalls.push(payload)
          return { id: 'session-2' }
        },
        findMany: async (payload) => {
          refreshTokenFindManyCalls.push(payload)
          return [
            {
              id: 'session-1',
              ipAddress: '127.0.0.1',
              userAgent: 'Browser A',
              createdAt: new Date('2026-04-13T08:00:00.000Z'),
              lastUsedAt: new Date('2026-04-13T09:00:00.000Z'),
              expiresAt: new Date('2026-04-20T09:00:00.000Z')
            },
            {
              id: 'session-2',
              ipAddress: '127.0.0.2',
              userAgent: 'Browser B',
              createdAt: new Date('2026-04-13T10:00:00.000Z'),
              lastUsedAt: new Date('2026-04-13T11:00:00.000Z'),
              expiresAt: new Date('2026-04-20T11:00:00.000Z')
            }
          ]
        }
      }
    },
    '../utils/token': {
      signAccessToken: () => 'access-token',
      signRefreshToken: () => 'refresh-token',
      verifyRefreshToken: () => ({ id: 'user-1' }),
      hashToken: () => 'current-hash',
      getRefreshTokenExpiry: () => new Date(),
      getCookieSecurity: () => false,
      getRefreshCookieOptions: () => ({}),
      getAccessCookieOptions: () => ({}),
      ACCESS_TOKEN_COOKIE_NAME: 'accessToken'
    }
  }))

  const req = {
    cookies: {
      refreshToken: 'refresh-token'
    },
    user: {
      id: 'user-1'
    }
  }
  const res = createResponse()

  await getActivity(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(refreshTokenFindFirstCalls.length, 1)
  assert.deepEqual(refreshTokenFindFirstCalls[0].select, { id: true })
  assert.equal(refreshTokenFindFirstCalls[0].where.tokenHash, 'current-hash')
  assert.equal(refreshTokenFindManyCalls.length, 1)
  assert.equal(refreshTokenFindManyCalls[0].select.tokenHash, undefined)
  assert.deepEqual(res.body.sessions.map((session) => ({
    id: session.id,
    current: session.current
  })), [
    { id: 'session-1', current: false },
    { id: 'session-2', current: true }
  ])
  assert.equal(Object.prototype.hasOwnProperty.call(res.body.sessions[0], 'tokenHash'), false)
})

test('submitStudentIntake sanitizes profile fields before persisting the application', async () => {
  process.env.QR_SIGNING_SECRET = 'test-qr-secret'

  const upsertCalls = []
  const { submitStudentIntake } = loadWithMocks(resolveFromTest('src', 'controllers', 'auth.controller.js'), authControllerMocks({
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => null,
        create: async (payload) => {
          upsertCalls.push(payload)
          return payload
        }
      },
      user: {
        findUnique: async () => null
      }
    }
  }))

  const req = {
    body: {
      fullName: '<b>Arman Dev</b>',
      email: 'arman@example.com',
      phone: '<i>9800000000</i>',
      fatherName: '<script>alert(1)</script>Father Name',
      motherName: '<div>Mother Name</div>',
      fatherPhone: '<span>9800000001</span>',
      motherPhone: '<span>9800000002</span>',
      bloodGroup: '<b>A+</b>',
      localGuardianName: '<p>Guardian Name</p>',
      localGuardianAddress: '<img src=x onerror=1>Kathmandu',
      localGuardianPhone: '<span>9800000003</span>',
      permanentAddress: '<div>Bhaktapur</div>',
      temporaryAddress: '<div>Lalitpur</div>',
      dateOfBirth: '2005-01-01',
      preferredDepartment: 'BCA'
    }
  }
  const res = createResponse()

  await submitStudentIntake(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(upsertCalls.length, 1)
  const { dateOfBirth, emailConfirmedAt, pendingRevision, pendingRevisionTokenHash, pendingRevisionExpiresAt, ...createPayload } = upsertCalls[0].data
  // A first application waits for the email owner to confirm it.
  assert.equal(emailConfirmedAt, null)
  assert.equal(pendingRevision.fullName, 'Arman Dev')
  assert.ok(pendingRevisionTokenHash)
  assert.ok(pendingRevisionExpiresAt instanceof Date)
  assert.ok(dateOfBirth instanceof Date)
  assert.equal(dateOfBirth.toISOString(), '2005-01-01T00:00:00.000Z')
  assert.deepEqual(createPayload, {
    fullName: 'Arman Dev',
    phone: '9800000000',
    fatherName: 'Father Name',
    motherName: 'Mother Name',
    fatherPhone: '9800000001',
    motherPhone: '9800000002',
    bloodGroup: 'A+',
    localGuardianName: 'Guardian Name',
    localGuardianAddress: 'Kathmandu',
    localGuardianPhone: '9800000003',
    permanentAddress: 'Bhaktapur',
    temporaryAddress: 'Lalitpur',
    email: 'arman@example.com',
    preferredDepartment: 'BCA',
    preferredSemester: 1,
    preferredSection: null
  })
})

test('updateUser sanitizes plain-text profile fields before persisting', async () => {
  const userUpdates = []
  const studentUpdates = []
  const { updateUser } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        findFirst: async () => ({
          id: 'user-1',
          role: 'STUDENT',
          student: {
            id: 'student-1',
            semester: 3,
            section: 'A',
            department: 'BCA'
          },
          instructor: null,
          coordinator: null
        }),
        update: async (payload) => {
          userUpdates.push(payload)
          return {
            id: 'user-1',
            name: payload.data.name
          }
        }
      },
      student: {
        update: async (payload) => {
          studentUpdates.push(payload)
          return {
            id: 'student-1',
            semester: 3,
            section: payload.data.section,
            department: 'BCA'
          }
        }
      }
    },
    '../utils/enrollment': {
      enrollStudentInMatchingSubjects: async () => {},
      syncStudentEnrollmentForSemester: async () => {},
      reconcileStudentCohort: async () => {}
    },
    '../utils/logger': {
      error: () => {}
    },
    '../services/department.service': {
      ensureDepartmentExists: async () => true
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/emailTemplates': {
      welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' })
    }
  })

  const req = {
    params: { id: 'user-1' },
    body: {
      name: '<b>Student One</b>',
      phone: '<span>9800000000</span>',
      address: '<img src=x onerror=1>Kathmandu',
      section: '<i>B</i>'
    },
    user: { id: 'admin-1', role: 'ADMIN' }
  }
  const res = createResponse()

  await updateUser(req, res)

  assert.equal(res.statusCode, 200)
  assert.equal(userUpdates.length, 1)
  assert.deepEqual(userUpdates[0].data, {
    name: 'Student One',
    phone: '9800000000',
    address: 'Kathmandu'
  })
  assert.equal(studentUpdates.length, 1)
  assert.equal(studentUpdates[0].data.section, 'B')
})

test('addMarks sanitizes remarks before storing them', async () => {
  const createCalls = []
  const { addMarks } = loadWithMocks(resolveFromTest('src', 'controllers', 'marks.controller.js'), {
    '../utils/prisma': withTeachingLocks({
      subject: {
        findUnique: async () => ({
          id: 'subject-1',
          instructorId: 'instructor-1',
          instructor: {
            id: 'instructor-1',
            user: { name: 'Instructor One', email: 'instructor@example.com' }
          }
        })
      },
      subjectEnrollment: {
        findUnique: async () => ({ subjectId: 'subject-1', studentId: 'student-1' })
      },
      mark: {
        create: async (payload) => {
          createCalls.push(payload)
          return {
            id: 'mark-1',
            studentId: 'student-1',
            subjectId: 'subject-1',
            obtainedMarks: payload.data.obtainedMarks,
            totalMarks: payload.data.totalMarks,
            remarks: payload.data.remarks,
            student: { user: { name: 'Arman Dev' } },
            subject: { name: 'Database Systems', code: 'DBS101' }
          }
        }
      }
    }),
    '../utils/pagination': {
      getPagination: () => ({ page: 1, limit: 10, skip: 0 })
    },
    '../utils/audit': {
      recordAuditLog: async () => {}
    },
    '../utils/notifications': {
      createNotifications: async () => {}
    },
    pdfkit: class MockPdfDocument {}
  })

  const req = {
    body: {
      studentId: 'student-1',
      subjectId: 'subject-1',
      examType: 'FINAL',
      totalMarks: 100,
      obtainedMarks: 88,
      remarks: '<img src=x onerror=1>Great&nbsp;work'
    },
    user: { id: 'instructor-user-1', role: 'INSTRUCTOR' },
    instructor: { id: 'instructor-1' }
  }
  const res = createResponse()

  await addMarks(req, res)

  assert.equal(res.statusCode, 201)
  assert.equal(createCalls.length, 1)
  assert.equal(createCalls[0].data.remarks, 'Great work')
  assert.equal(createCalls[0].data.grade, 'A')
  assert.equal(createCalls[0].data.gradePoint, 3.6)
  assert.equal(res.body.mark.remarks, 'Great work')
})



test('controller adapter rejects array route parameters before calling a service', async () => {
  const { createController } = require('../src/utils/controllerAdapter');
  let called = false;
  const handler = createController(() => { called = true });
  const res = createResponse();
  await handler({ params: { id: ['unexpected', 'segments'] } }, res);
  assert.equal(called, false);
  assert.equal(res.statusCode, 400);
});

test('controller adapter retains scalar route parameters and request path', async () => {
  const { createController } = require('../src/utils/controllerAdapter');
  const handler = createController((context, result) => result.ok({ id: context.params.id, path: context.originalUrl }));
  const res = createResponse();
  await handler({ params: { id: 'record-1' }, originalUrl: '/api/v1/files/record-1', get: () => undefined }, res);
  assert.deepEqual(res.body, { id: 'record-1', path: '/api/v1/files/record-1' });
});

test('controller adapter handles non-Error integration failures without exposing details', async () => {
  const { createController } = require('../src/utils/controllerAdapter');
  const handler = createController(() => { throw 'private integration failure' });
  const res = createResponse();
  delete res.internalError;
  await handler({ get: () => undefined }, res);
  assert.equal(res.statusCode, 500);
  assert.equal(JSON.stringify(res.body).includes('private integration failure'), false);
});

const loadUpdateUserWith = (prismaOverrides) => loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
  '../utils/prisma': prismaOverrides,
  '../utils/enrollment': { enrollStudentInMatchingSubjects: async () => {}, syncStudentEnrollmentForSemester: async () => {},
      reconcileStudentCohort: async () => {} },
  '../utils/logger': { error: () => {} },
  '../services/department.service': { ensureDepartmentExists: async () => true },
  '../utils/audit': { recordAuditLog: async () => {} },
  '../utils/mailer': { sendMail: async () => {} },
  '../utils/emailTemplates': { welcomeTemplate: () => ({ subject: 'Welcome', html: '<p>Welcome</p>', text: 'Welcome' }) }
}).updateUser

test('updateUser never selects authentication fields for the response', async () => {
  const userUpdates = []
  const updateUser = loadUpdateUserWith({
    user: {
      findFirst: async () => ({ id: 'user-1', role: 'GATEKEEPER', student: null, instructor: null, coordinator: null }),
      update: async (payload) => { userUpdates.push(payload); return { id: 'user-1', name: payload.data.name } }
    }
  })
  const res = createResponse()
  await updateUser({ params: { id: 'user-1' }, body: { name: 'Gate Keeper' }, user: { id: 'admin-1', role: 'ADMIN' } }, res)

  assert.equal(res.statusCode, 200)
  const select = userUpdates[0].select
  assert.ok(select, 'update must use an explicit select')
  for (const field of ['password', 'passwordResetTokenHash', 'emailVerificationToken', 'failedLoginAttempts', 'lockedUntil']) {
    assert.equal(select[field], undefined, `${field} must not be selected`)
  }
})

test('updateUser refuses contact edits on an out-of-department instructor before writing anything', async () => {
  const writes = []
  const updateUser = loadUpdateUserWith({
    user: {
      findFirst: async () => ({
        id: 'instructor-user',
        role: 'INSTRUCTOR',
        student: null,
        coordinator: null,
        instructor: { department: 'EE', departmentMemberships: [] }
      }),
      update: async (payload) => { writes.push(payload); return payload }
    },
    instructor: { update: async (payload) => { writes.push(payload); return { id: 'i' } } },
    department: { findMany: async () => [{ name: 'CS' }, { name: 'EE' }], findFirst: async () => ({ name: 'CS' }) },
    $transaction: async (callback) => callback({ instructor: { update: async () => ({ id: 'i' }) } })
  })
  const res = createResponse()
  await updateUser({
    params: { id: 'instructor-user' },
    body: { phone: '9800000000', departments: ['EE', 'CS'] },
    user: { id: 'coord-user', role: 'COORDINATOR' },
    coordinator: { department: 'CS' }
  }, res)

  assert.equal(res.statusCode, 403)
  assert.deepEqual(writes, [])
})

test('a coordinator reordering the departments of an instructor outside them keeps the primary one', async () => {
  const primaryWrites = []
  const membershipWrites = []
  const tx = {
    $queryRaw: async () => [{ id: 'i', department: 'EE' }],
    instructor: { update: async (payload) => { primaryWrites.push(payload.data.department); return { id: 'i' } } },
    instructorDepartmentMembership: {
      findMany: async () => [{ department: { name: 'EE' } }, { department: { name: 'CS' } }],
      deleteMany: async () => ({ count: 0 }),
      createMany: async (payload) => { membershipWrites.push(payload) },
      create: async (payload) => { membershipWrites.push(payload) }
    },
    department: { findMany: async () => [{ id: 'cs', name: 'CS' }, { id: 'ee', name: 'EE' }] }
  }
  const updateUser = loadUpdateUserWith({
    user: {
      findFirst: async () => ({
        id: 'instructor-user',
        role: 'INSTRUCTOR',
        student: null,
        coordinator: null,
        instructor: { department: 'EE', departmentMemberships: [{ department: { name: 'EE' } }, { department: { name: 'CS' } }] }
      })
    },
    department: { findMany: async () => [{ name: 'CS' }, { name: 'EE' }], findFirst: async ({ where } = {}) => ({ name: where?.name?.equals || where?.name || 'CS' }) },
    $transaction: async (callback) => callback(tx)
  })
  const res = createResponse()
  await updateUser({
    params: { id: 'instructor-user' },
    body: { departments: ['CS', 'EE'] },
    user: { id: 'coord-user', role: 'COORDINATOR' },
    coordinator: { department: 'CS' }
  }, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(primaryWrites, ['EE'])
})

test("a coordinator's department change is refused when an administrator changed them meanwhile", async () => {
  const writes = []
  const tx = {
    // An administrator made CS the primary department after this request read EE.
    $queryRaw: async () => [{ id: 'i', department: 'CS' }],
    instructor: { update: async (payload) => { writes.push(payload); return { id: 'i' } } },
    instructorDepartmentMembership: {
      findMany: async () => [{ department: { name: 'EE' } }, { department: { name: 'CS' } }],
      deleteMany: async (payload) => { writes.push(payload); return { count: 0 } },
      create: async (payload) => { writes.push(payload) }
    }
  }
  const updateUser = loadUpdateUserWith({
    user: {
      findFirst: async () => ({
        id: 'instructor-user',
        role: 'INSTRUCTOR',
        student: null,
        coordinator: null,
        instructor: { department: 'EE', departmentMemberships: [{ department: { name: 'EE' } }, { department: { name: 'CS' } }] }
      }),
      update: async (payload) => { writes.push(payload); return payload }
    },
    department: { findMany: async () => [{ name: 'CS' }, { name: 'EE' }], findFirst: async ({ where } = {}) => ({ name: where?.name?.equals || where?.name || 'CS' }) },
    $transaction: async (callback) => callback(tx)
  })
  const res = createResponse()
  await updateUser({
    params: { id: 'instructor-user' },
    body: { departments: ['CS', 'EE'] },
    user: { id: 'coord-user', role: 'COORDINATOR' },
    coordinator: { department: 'CS' }
  }, res)

  assert.equal(res.statusCode, 409)
  assert.deepEqual(writes, [])
})

test('a coordinator passes the department check when suspending their own gatekeeper', async () => {
  const { toggleUserStatus } = loadWithMocks(resolveFromTest('src', 'controllers', 'admin.controller.js'), {
    '../utils/prisma': {
      user: {
        // The gatekeeper's department is only there when the query asks for it.
        findFirst: async ({ select } = {}) => ({
          id: 'gate-1',
          role: 'GATEKEEPER',
          isActive: true,
          email: 'gate@example.com',
          student: null,
          instructor: null,
          coordinator: null,
          ...(select?.gatekeeper ? { gatekeeper: { department: 'BCA' } } : {})
        }),
        // Another request changed the status first: reaching this proves the
        // scope check let the coordinator through.
        updateMany: async () => ({ count: 0 })
      }
    },
    bcryptjs: { hash: async () => 'hashed' },
    '../utils/enrollment': { enrollStudentInMatchingSubjects: async () => {} },
    '../utils/logger': { error: () => {} },
    '../services/department.service': { ensureDepartmentExists: async () => true },
    '../utils/audit': { recordAuditLog: async () => {} },
    '../utils/mailer': { sendMail: async () => {} },
    '../utils/emailTemplates': { welcomeTemplate: () => ({ subject: 'Welcome', html: '', text: '' }) }
  })
  const res = createResponse()

  await toggleUserStatus({
    params: { id: 'gate-1' },
    user: { id: 'coordinator-1', role: 'COORDINATOR' },
    coordinator: { department: 'BCA', departments: ['BCA'] }
  }, res)

  assert.equal(res.statusCode, 409)
})
