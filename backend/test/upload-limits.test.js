const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const request = require('supertest')
const { uploadPdf } = require('../src/middleware/upload.middleware')

const createApp = () => {
  const app = express()
  app.use((req, _res, next) => { req.user = { id: 'u', role: 'STUDENT' }; next() })
  app.post('/upload', uploadPdf.single('answerPdf'), (req, res) => res.json({ fields: Object.keys(req.body).length }))
  return app
}

test('multipart uploads reject an unbounded number of text fields', async () => {
  let pending = request(createApp()).post('/upload')
  for (let index = 0; index < 50; index += 1) {
    pending = pending.field(`field${index}`, 'x')
  }
  const response = await pending

  assert.equal(response.status, 400)
})

test('multipart uploads reject oversized text fields', async () => {
  const response = await request(createApp()).post('/upload').field('note', 'x'.repeat(100 * 1024))

  assert.equal(response.status, 400)
})

test('multipart uploads with a few normal fields still pass', async () => {
  const response = await request(createApp()).post('/upload').field('note', 'hello').field('subjectId', 'abc')

  assert.equal(response.status, 200)
  assert.equal(response.body.fields, 2)
})
