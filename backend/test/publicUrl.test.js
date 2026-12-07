const test = require('node:test')
const assert = require('node:assert/strict')

const { buildPublicAppLink, assertPublicAppUrl } = require('../src/utils/publicUrl')

const withEnv = (t, values) => {
  const previous = {}
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

test('account links use one origin when FRONTEND_URL lists several', (t) => {
  withEnv(t, { PUBLIC_APP_URL: undefined, FRONTEND_URL: 'https://app.example.edu/, https://admin.example.edu' })
  assert.equal(buildPublicAppLink('/reset-password', { token: 'abc' }), 'https://app.example.edu/reset-password?token=abc')
})

test('PUBLIC_APP_URL names the link origin', (t) => {
  withEnv(t, { PUBLIC_APP_URL: 'https://portal.example.edu', FRONTEND_URL: 'https://a.example.edu,https://b.example.edu' })
  assert.equal(buildPublicAppLink('/verify-email', { token: 'a b' }), 'https://portal.example.edu/verify-email?token=a+b')
})

test('an unusable link origin is refused at startup', (t) => {
  withEnv(t, { PUBLIC_APP_URL: 'app.example.edu', NODE_ENV: 'development' })
  assert.throws(() => assertPublicAppUrl(), /full web app address/)
  process.env.PUBLIC_APP_URL = 'http://app.example.edu'
  process.env.NODE_ENV = 'production'
  assert.throws(() => assertPublicAppUrl(), /https in production/)
})

test('an app address with a query or fragment is refused, and links keep a base path', () => {
  const previous = process.env.PUBLIC_APP_URL
  try {
    for (const value of ['https://app.example.edu/?tenant=1', 'https://app.example.edu/#/', 'https://user:pass@app.example.edu']) {
      process.env.PUBLIC_APP_URL = value
      assert.throws(() => assertPublicAppUrl(), /without a query string, fragment or credentials/, value)
    }
    process.env.PUBLIC_APP_URL = 'https://app.example.edu/portal/'
    assert.equal(assertPublicAppUrl(), 'https://app.example.edu/portal')
    assert.equal(buildPublicAppLink('/reset-password', { token: 'a&b' }), 'https://app.example.edu/portal/reset-password?token=a%26b')
  } finally {
    if (previous === undefined) delete process.env.PUBLIC_APP_URL
    else process.env.PUBLIC_APP_URL = previous
  }
})
