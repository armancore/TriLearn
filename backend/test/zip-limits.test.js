const test = require('node:test')
const assert = require('node:assert/strict')
const ExcelJS = require('exceljs')
const zlib = require('node:zlib')

// Minimal ZIP writer (deflate, no CRC) so the tests need no extra dependency.
const createZip = (entries) => {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of entries) {
    const nameBuffer = Buffer.from(name)
    const data = zlib.deflateRawSync(Buffer.isBuffer(content) ? content : Buffer.from(content), { level: 9 })
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt16LE(nameBuffer.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt16LE(nameBuffer.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBuffer, data)
    centrals.push(central, nameBuffer)
    offset += local.length + nameBuffer.length + data.length
  }
  const centralDirectory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, end])
}
const { assertZipWithinLimits } = require('../src/utils/zipLimits')

test('a real workbook passes the zip limits', async () => {
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('Students').addRow(['Name', 'Email'])
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer())

  assert.doesNotThrow(() => assertZipWithinLimits(buffer))
})

test('a compression bomb is rejected before parsing', () => {
  const bomb = createZip([['xl/worksheets/sheet1.xml', Buffer.alloc(80 * 1024 * 1024, 0x41)]])

  assert.ok(bomb.length < 1024 * 1024, 'bomb should be small on disk')
  assert.throws(() => assertZipWithinLimits(bomb), { code: 'ZIP_LIMIT_EXCEEDED' })
})

test('archives with too many entries are rejected', () => {
  const buffer = createZip(Array.from({ length: 20 }, (_, index) => [`part${index}.xml`, 'x']))

  assert.throws(() => assertZipWithinLimits(buffer, { maxEntries: 10 }), { code: 'ZIP_LIMIT_EXCEEDED' })
})

test('non-zip input is rejected', () => {
  assert.throws(() => assertZipWithinLimits(Buffer.from('name,email\n')), { code: 'ZIP_LIMIT_EXCEEDED' })
})

test('entries beyond the declared count are rejected instead of skipped', () => {
  const smallEntry = ['docProps/app.xml', 'x']
  const bombEntry = ['xl/worksheets/sheet1.xml', Buffer.alloc(80 * 1024 * 1024, 0x41)]
  const buffer = createZip([smallEntry, bombEntry])
  // Declare only the first entry; JSZip would still read the second record.
  const eocd = buffer.length - 22
  buffer.writeUInt16LE(1, eocd + 8)
  buffer.writeUInt16LE(1, eocd + 10)

  assert.throws(() => assertZipWithinLimits(buffer), { code: 'ZIP_LIMIT_EXCEEDED' })
})

test('a central directory detached from the end record is rejected', () => {
  const buffer = createZip([['a.xml', 'x']])
  const eocd = buffer.length - 22
  buffer.writeUInt32LE(buffer.readUInt32LE(eocd + 12) - 1, eocd + 12)

  assert.throws(() => assertZipWithinLimits(buffer), { code: 'ZIP_LIMIT_EXCEEDED' })
})
