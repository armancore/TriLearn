const { Readable } = require('stream')
const ExcelJS = require('exceljs')
const { assertZipWithinLimits } = require('./zipLimits')

const WORKSHEET_ENTRY = /^xl\/worksheets\/sheet\d+\.xml$/
const ROW_TAG = /<row\b[^>]*>/g
const CELL_TAG = /<c\b[^>]*>/g
const ROW_NUMBER = /\br="(\d+)"/
const CELL_COLUMN = /\br="([A-Z]+)\d+"/

const createSheetLimitError = (/** @type {string} */ message) => Object.assign(new Error(message), { code: 'SHEET_LIMIT_EXCEEDED' })

const columnNumber = (/** @type {string} */ letters) => [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0)

/**
 * Measures a worksheet's XML without building it: the last row number and the
 * right-most column any cell uses, plus how many cells it holds.
 * @param {Buffer} xml
 */
const measureWorksheetXml = (xml) => {
  const text = xml.toString('latin1')
  let lastRow = 0
  for (const match of text.matchAll(ROW_TAG)) {
    const rowNumber = match[0].match(ROW_NUMBER)?.[1]
    // A row without r= follows the one before it.
    lastRow = rowNumber ? Math.max(lastRow, Number(rowNumber)) : lastRow + 1
  }
  let lastColumn = 0
  let cells = 0
  for (const match of text.matchAll(CELL_TAG)) {
    cells += 1
    const letters = match[0].match(CELL_COLUMN)?.[1]
    if (letters) lastColumn = Math.max(lastColumn, columnNumber(letters))
  }
  return { lastRow, lastColumn, cells }
}

const COMMA = 0x2c
const QUOTE = 0x22
const LF = 0x0a
const CR = 0x0d

/**
 * Measures a CSV file without parsing it into cells: how many non-blank rows
 * it has and the most fields any row has. Quoted fields may hold commas and
 * line breaks; those are not counted. Stops as soon as either limit is
 * passed.
 * @param {Buffer} buffer
 * @param {{ maxRows: number, maxColumns: number }} limits
 */
const measureCsv = (buffer, { maxRows, maxColumns }) => {
  let rows = 0
  let widest = 0
  let fields = 1
  let rowHasContent = false
  let inQuotes = false

  const endRow = () => {
    if (rowHasContent) {
      rows += 1
      widest = Math.max(widest, fields)
    }
    fields = 1
    rowHasContent = false
  }

  for (let index = 0; index < buffer.length; index += 1) {
    const byte = buffer[index]
    if (inQuotes) {
      // A doubled quote inside a quoted field toggles twice: still quoted.
      if (byte === QUOTE) inQuotes = false
      continue
    }
    if (byte === QUOTE) {
      inQuotes = true
      rowHasContent = true
    } else if (byte === COMMA) {
      fields += 1
      rowHasContent = true
      if (fields > maxColumns) return { rows, widest: fields }
    } else if (byte === LF) {
      endRow()
      if (rows > maxRows) return { rows, widest }
    } else if (byte !== CR) {
      rowHasContent = true
    }
  }
  endRow()
  return { rows, widest }
}

/**
 * The first worksheet of an uploaded CSV or XLSX file, with its size checked
 * before it is built.
 *
 * Loading a workbook builds a cell model for every row and cell, so a sheet
 * with a few hundred thousand rows, or one stray cell far down or far to the
 * right, costs that memory before any count can be taken from it. Here an
 * XLSX file's worksheet XML is measured while the ZIP limits are checked, and
 * the workbook is only loaded once every sheet is within `maxRows` data rows
 * and `maxColumns` columns. A CSV file is measured from its bytes the same
 * way before it is parsed, and parsed with a row ceiling as well.
 *
 * @param {{ buffer: Buffer, extension: string, maxRows: number, maxColumns: number, messages: { rows: string, columns: string } }} options
 * @returns {Promise<ExcelJS.Worksheet | null>}
 */
const readBoundedFirstSheet = async ({ buffer, extension, maxRows, maxColumns, messages }) => {
  const workbook = new ExcelJS.Workbook()

  if (extension === '.csv') {
    // The file is measured first, so a row too wide or a file too long is
    // refused before a single cell is built.
    const { rows, widest } = measureCsv(buffer, { maxRows: maxRows + 1, maxColumns })
    if (widest > maxColumns) throw createSheetLimitError(messages.columns)
    if (rows > maxRows + 1) throw createSheetLimitError(messages.rows)
    // fast-csv also stops after maxRows rows: the header, the limit, and one
    // more, in case its idea of a row differs.
    await workbook.csv.read(Readable.from([buffer]), { parserOptions: { maxRows: maxRows + 2 } })
    return workbook.worksheets[0] || null
  }

  assertZipWithinLimits(buffer, {
    inspectEntry: (name, data) => {
      if (!WORKSHEET_ENTRY.test(name)) return
      const { lastRow, lastColumn, cells } = measureWorksheetXml(data)
      // The header row is allowed on top of maxRows data rows.
      if (lastRow > maxRows + 1) throw createSheetLimitError(messages.rows)
      if (lastColumn > maxColumns || cells > (maxRows + 1) * maxColumns) throw createSheetLimitError(messages.columns)
    }
  })

  await workbook.xlsx.load(/** @type {ArrayBuffer} */ (Uint8Array.from(buffer).buffer))
  return workbook.worksheets[0] || null
}

/** @param {unknown} error */
const isSheetLimitError = (error) => ['SHEET_LIMIT_EXCEEDED', 'ZIP_LIMIT_EXCEEDED'].includes(/** @type {{ code?: string }} */ (error)?.code || '')

module.exports = { readBoundedFirstSheet, isSheetLimitError, measureWorksheetXml, measureCsv }
