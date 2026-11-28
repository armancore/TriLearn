const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

test('only admins can change gate scan windows and holidays; coordinators can still view them', () => {
  const authPath = require.resolve('../src/middleware/auth.middleware')
  const routesPath = path.resolve(__dirname, '../src/routes/attendance.routes.js')
  const previousAuth = require.cache[authPath]
  require.cache[authPath] = {
    id: authPath,
    filename: authPath,
    loaded: true,
    exports: {
      protect: (_req, _res, next) => next(),
      allowRoles: (...roles) => Object.assign((_req, _res, next) => next(), { roles })
    }
  }
  delete require.cache[routesPath]

  try {
    const router = require(routesPath)
    const rolesFor = (method, routePath) => {
      const layer = router.stack.find((entry) => entry.route?.path === routePath && entry.route.methods[method])
      assert.ok(layer, `${method.toUpperCase()} ${routePath} is registered`)
      return layer.route.stack.map((entry) => entry.handle.roles).find(Boolean)
    }

    assert.deepEqual(rolesFor('post', '/gate-settings/windows'), ['ADMIN'])
    assert.deepEqual(rolesFor('put', '/gate-settings/windows/:id'), ['ADMIN'])
    assert.deepEqual(rolesFor('delete', '/gate-settings/windows/:id'), ['ADMIN'])
    assert.deepEqual(rolesFor('post', '/gate-settings/holidays'), ['ADMIN'])
    assert.deepEqual(rolesFor('delete', '/gate-settings/holidays/:id'), ['ADMIN'])
    assert.ok(rolesFor('get', '/gate-settings').includes('COORDINATOR'))
  } finally {
    delete require.cache[routesPath]
    if (previousAuth) require.cache[authPath] = previousAuth
    else delete require.cache[authPath]
  }
})
