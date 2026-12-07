const path = require('path')
const { Readable } = require('stream')
const ExcelJS = require('exceljs')
const { assertZipWithinLimits } = require('./zipLimits')

// The entries ExcelJS loads as worksheets: it matches this pattern anywhere
// in the entry name, so the check does too.
const WORKSHEET_ENTRY = /xl\/worksheets\/sheet(\d+)[.]xml/
const ADDRESS = /^\$?([A-Za-z]{1,3})\$?(\d+)$/
// The widest sheet a spreadsheet can have (XFD). Column definitions may reach
// it legitimately (formatting a whole row), and ExcelJS builds one column
// object per defined column, so this many is affordable and more is not.
const MAX_DEFINED_COLUMNS = 16384

const createSheetLimitError = (/** @type {string} */ message) => Object.assign(new Error(message), { code: 'SHEET_LIMIT_EXCEEDED' })

const columnNumber = (/** @type {string} */ letters) => [...letters.toUpperCase()].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0)

// The XML parser ExcelJS itself uses, loaded from where ExcelJS loads it, so
// elements and attributes are read exactly as the workbook reader reads them
// (any quoting, spacing or entity form), not matched as text.
// eslint-disable-next-line n/no-extraneous-require
const { SaxesParser } = require(require.resolve('saxes', { paths: [path.dirname(require.resolve('exceljs/package.json'))] }))

/**
 * A cell address or range as ExcelJS reads one ("B2", "$A$1:$C$4"), as its
 * bottom row and right column and the number of cells it covers. A range
 * that does not parse, such as a whole column, counts as unbounded.
 * @param {string} reference
 */
const measureRange = (reference) => {
  const [from, to = from] = String(reference || '').split(':')
  const start = from.match(ADDRESS)
  const end = to.match(ADDRESS)
  if (!start || !end) return { bottom: Infinity, right: Infinity, area: Infinity }
  const rows = [Number(start[2]), Number(end[2])]
  const columns = [columnNumber(start[1]), columnNumber(end[1])]
  const bottom = Math.max(...rows)
  const right = Math.max(...columns)
  return { bottom, right, area: (bottom - Math.min(...rows) + 1) * (right - Math.min(...columns) + 1) }
}

/**
 * Measures a worksheet's XML without building it, with the parser ExcelJS
 * uses: the last row and right-most column any row or cell uses, how many
 * cells it holds, how many cells its merged ranges and data validations
 * cover, and the right-most column its column definitions (`<col>`) reach.
 * ExcelJS builds a cell for every one of those, and a column object for every
 * defined column, when it loads the sheet, so each is bounded before it does.
 * @param {Buffer} xml
 */
const measureWorksheetXml = (xml) => {
  let lastRow = 0
  let lastColumn = 0
  let cells = 0
  let expandedCells = 0
  let definedColumns = 0
  /** @param {{ bottom: number, right: number }} range */
  const reach = ({ bottom, right }) => {
    lastRow = Math.max(lastRow, bottom)
    lastColumn = Math.max(lastColumn, right)
  }
  const parser = new SaxesParser()
  parser.on('opentag', (/** @type {{ name: string, attributes: Record<string, string> }} */ node) => {
    const { attributes } = node
    switch (node.name) {
      case 'row': {
        const number = Number.parseInt(attributes.r, 10)
        // A row without a number follows the one before it.
        lastRow = Number.isInteger(number) ? Math.max(lastRow, number) : lastRow + 1
        break
      }
      case 'c':
        cells += 1
        if (attributes.r) reach(measureRange(attributes.r))
        break
      case 'col': {
        // Read as ExcelJS reads it; its column list runs up to the largest max.
        const max = Number.parseInt(attributes.max || '0', 10)
        const min = Number.parseInt(attributes.min || '0', 10)
        definedColumns = Math.max(definedColumns, Number.isNaN(max) ? 0 : max, Number.isNaN(min) ? 0 : min)
        break
      }
      case 'mergeCell': {
        const range = measureRange(attributes.ref)
        reach(range)
        expandedCells += range.area
        break
      }
      case 'dataValidation':
        for (const reference of String(attributes.sqref || '').split(/\s+/).filter(Boolean)) {
          const range = measureRange(reference)
          reach(range)
          expandedCells += range.area
        }
        break
      default:
    }
  })
  parser.write(xml.toString('utf8')).close()
  return { lastRow, lastColumn, cells, expandedCells, definedColumns }
}

// The ZIP reader ExcelJS itself uses, loaded from where ExcelJS loads it. The
// worksheets are found by the names it gives the entries: it resolves "." and
// ".." in a name and prefers a name stored in the Unicode path field, so the
// raw names in the archive's directory are not what ExcelJS goes by.
// eslint-disable-next-line n/no-extraneous-require
const JSZip = require(require.resolve('jszip', { paths: [path.dirname(require.resolve('exceljs/package.json'))] }))

// The CSV parser ExcelJS itself uses, loaded from where ExcelJS loads it, so
// the size check reads every file exactly as the workbook reader will. It is
// ExcelJS's dependency, not ours, on purpose: a copy of our own could differ.
// eslint-disable-next-line n/no-extraneous-require
const fastCsv = require(require.resolve('fast-csv', {
  paths: [path.join(path.dirname(require.resolve('exceljs/package.json')), 'lib', 'csv')]
}))

/**
 * Reads a CSV file with ExcelJS's parser and its default options, one row at
 * a time and without building any cells, and stops at the first row past
 * `maxRows` or wider than `maxColumns`. Resolves to the row count and the
 * widest row seen.
 * @param {Buffer} buffer
 * @param {{ maxRows: number, maxColumns: number }} limits
 * @returns {Promise<{ rows: number, widest: number }>}
 */
const measureCsv = (buffer, { maxRows, maxColumns }) => new Promise((resolve, reject) => {
  let rows = 0
  let widest = 0
  let done = false
  const parser = fastCsv.parse()
  const finish = () => {
    if (done) return
    done = true
    parser.destroy()
    resolve({ rows, widest })
  }
  parser.on('data', (/** @type {unknown[]} */ row) => {
    if (done) return
    rows += 1
    widest = Math.max(widest, row.length)
    if (row.length > maxColumns || rows > maxRows) finish()
  })
  parser.on('end', finish)
  parser.on('error', (/** @type {Error} */ error) => {
    if (done) return
    done = true
    reject(error)
  })
  parser.end(buffer)
})

/**
 * The first worksheet of an uploaded CSV or XLSX file, with its size checked
 * before it is built.
 *
 * Loading a workbook builds a cell model for every row and cell, so a sheet
 * with a few hundred thousand rows, or one stray cell far down or far to the
 * right, costs that memory before any count can be taken from it. Here an
 * XLSX file's worksheets, found by the names ExcelJS reads them under, are measured once the ZIP limits are checked, and
 * the workbook is only loaded once every sheet is within `maxRows` data rows
 * and `maxColumns` columns. A CSV file is first read row by row with the
 * same parser ExcelJS uses, building no cells, and only then loaded.
 *
 * @param {{ buffer: Buffer, extension: string, maxRows: number, maxColumns: number, messages: { rows: string, columns: string } }} options
 * @returns {Promise<ExcelJS.Worksheet | null>}
 */
const readBoundedFirstSheet = async ({ buffer, extension, maxRows, maxColumns, messages }) => {
  const workbook = new ExcelJS.Workbook()

  if (extension === '.csv') {
    // The file is measured first, so a row too wide or a file too long is
    // refused before a single cell is built.
    const { rows, widest } = await measureCsv(buffer, { maxRows: maxRows + 1, maxColumns })
    if (widest > maxColumns) throw createSheetLimitError(messages.columns)
    if (rows > maxRows + 1) throw createSheetLimitError(messages.rows)
    // fast-csv also stops after maxRows rows: the header, the limit, and one
    // more, in case its idea of a row differs.
    await workbook.csv.read(Readable.from([buffer]), { parserOptions: { maxRows: maxRows + 2 } })
    return workbook.worksheets[0] || null
  }

  // The entry count and inflated size of the whole archive come first, so
  // reading any entry below stays within them.
  assertZipWithinLimits(buffer)

  // Then every entry ExcelJS will load as a worksheet, by the name ExcelJS
  // will give it, is measured. Opening the archive inflates nothing until an
  // entry is read.
  const zip = await JSZip.loadAsync(buffer)
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !WORKSHEET_ENTRY.test(entry.name)) continue
    const { lastRow, lastColumn, cells, expandedCells, definedColumns } = measureWorksheetXml(await entry.async('nodebuffer'))
    // The header row is allowed on top of maxRows data rows.
    if (lastRow > maxRows + 1) throw createSheetLimitError(messages.rows)
    const cellBudget = (maxRows + 1) * maxColumns
    if (lastColumn > maxColumns || cells > cellBudget || expandedCells > cellBudget || definedColumns > MAX_DEFINED_COLUMNS) {
      throw createSheetLimitError(messages.columns)
    }
  }

  await workbook.xlsx.load(/** @type {ArrayBuffer} */ (Uint8Array.from(buffer).buffer))
  return workbook.worksheets[0] || null
}

/** @param {unknown} error */
const isSheetLimitError = (error) => ['SHEET_LIMIT_EXCEEDED', 'ZIP_LIMIT_EXCEEDED'].includes(/** @type {{ code?: string }} */ (error)?.code || '')

module.exports = { readBoundedFirstSheet, isSheetLimitError, measureWorksheetXml, measureCsv }
