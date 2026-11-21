const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const hasTool = (command, args) => spawnSync(command, args, { stdio: 'ignore' }).status === 0
const canRun = hasTool('sh', ['-c', 'exit 0']) && hasTool('openssl', ['version'])

test('a freshly generated backend .env passes startup validation', { skip: !canRun && 'sh or openssl not available' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trilearn-env-'))
  const envFile = path.join(dir, '.env')
  const snapshot = { ...process.env }

  try {
    const run = spawnSync('sh', [path.resolve(__dirname, '../scripts/gen-env.sh')], {
      env: { ...process.env, ENV_FILE: envFile },
      encoding: 'utf8'
    })
    assert.equal(run.status, 0, run.stderr)

    const generated = Object.fromEntries(fs.readFileSync(envFile, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith('#') && line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))

    assert.ok(generated.CSRF_SECRET && generated.CSRF_SECRET.length >= 32, 'CSRF_SECRET is generated')
    const secrets = ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'LOGIN_CAPTCHA_SECRET', 'CSRF_SECRET', 'QR_SIGNING_SECRET'].map((key) => generated[key])
    assert.equal(new Set(secrets).size, secrets.length, 'each secret is distinct')

    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, generated)
    const validateEnv = require('../src/utils/validateEnv')
    assert.doesNotThrow(() => validateEnv())
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, snapshot)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
