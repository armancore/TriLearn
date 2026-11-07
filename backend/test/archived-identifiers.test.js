const test = require('node:test')
const assert = require('node:assert/strict')
const { releaseArchivedStudentIdentifiers } = require('../src/utils/adminHelpers')

const createClient = (archivedUsers) => {
  const updates = []
  return {
    updates,
    user: {
      findMany: async () => archivedUsers,
      update: async (args) => { updates.push(args); return args },
      deleteMany: async () => { throw new Error('archived accounts must never be deleted') }
    }
  }
}

const archived = [
  { id: 'aaaa-1111', student: { rollNumber: 'CS-001', department: 'CS' } },
  { id: 'bbbb-2222', student: { rollNumber: 'EE-001', department: 'EE' } }
]

test('releases archived identifiers by renaming, never deleting', async () => {
  const client = createClient(archived)
  const released = await releaseArchivedStudentIdentifiers(client, { emails: ['a@x.com'], studentIds: ['cs-001'] })

  assert.equal(released, 2)
  assert.equal(client.updates.length, 2)
  assert.equal(client.updates[0].data.email, 'archived+aaaa-1111@archived.trilearn.invalid')
  assert.match(client.updates[0].data.student.update.rollNumber, /^CS-001-ARCHIVED-/)
})

test('coordinators only release archived students in their own departments', async () => {
  const client = createClient(archived)
  const released = await releaseArchivedStudentIdentifiers(client, { studentIds: ['CS-001', 'EE-001'], allowedDepartments: ['CS'] })

  assert.equal(released, 1)
  assert.deepEqual(client.updates.map((update) => update.where.id), ['aaaa-1111'])
})
