const zlib = require('zlib')

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_HEADER_SIGNATURE = 0x02014b50
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const EOCD_MIN_SIZE = 22
const MAX_EOCD_COMMENT = 0xffff

const createLimitError = (/** @type {string} */ message) => Object.assign(new Error(message), { code: 'ZIP_LIMIT_EXCEEDED' })

const findEndOfCentralDirectory = (/** @type {Buffer} */ buffer) => {
  const lowestOffset = Math.max(0, buffer.length - EOCD_MIN_SIZE - MAX_EOCD_COMMENT)
  for (let offset = buffer.length - EOCD_MIN_SIZE; offset >= lowestOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset
    }
  }
  return -1
}

/**
 * Checks a ZIP container (such as an .xlsx workbook) before any parser
 * materializes it. Entries are actually inflated with a hard output cap, so a
 * compression bomb is rejected even if its headers under-report sizes.
 *
 * `inspectEntry`, when given, sees each entry's name and inflated bytes as
 * they are checked, so a caller can look inside without inflating twice.
 *
 * @param {Buffer} buffer
 * @param {{maxEntries?: number, maxTotalUncompressedBytes?: number, inspectEntry?: (name: string, data: Buffer) => void}} [limits]
 */
const assertZipWithinLimits = (buffer, { maxEntries = 500, maxTotalUncompressedBytes = 50 * 1024 * 1024, inspectEntry } = {}) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < EOCD_MIN_SIZE) {
    throw createLimitError('The uploaded workbook is not a valid ZIP archive')
  }

  const eocdOffset = findEndOfCentralDirectory(buffer)
  if (eocdOffset < 0) {
    throw createLimitError('The uploaded workbook is not a valid ZIP archive')
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4)
  const centralDirectoryDisk = buffer.readUInt16LE(eocdOffset + 6)
  const entriesOnThisDisk = buffer.readUInt16LE(eocdOffset + 8)
  const entryCount = buffer.readUInt16LE(eocdOffset + 10)
  const centralDirectorySize = buffer.readUInt32LE(eocdOffset + 12)
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16)
  if (entryCount === 0xffff || centralDirectoryOffset === 0xffffffff || centralDirectorySize === 0xffffffff) {
    throw createLimitError('ZIP64 workbooks are not supported')
  }
  // The workbook reader (JSZip) walks central-directory records until the
  // signature stops matching, not until the declared count, and it tolerates a
  // directory placed away from the end record. Require one exact, contiguous
  // layout so the entries checked here are the entries the parser will read.
  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entriesOnThisDisk !== entryCount ||
    centralDirectoryOffset + centralDirectorySize !== eocdOffset
  ) {
    throw createLimitError('The uploaded workbook is not a valid ZIP archive')
  }
  if (entryCount > maxEntries) {
    throw createLimitError('The uploaded workbook contains too many parts')
  }

  let remainingBytes = maxTotalUncompressedBytes
  let cursor = centralDirectoryOffset

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_HEADER_SIGNATURE) {
      throw createLimitError('The uploaded workbook is not a valid ZIP archive')
    }

    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42)

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE) {
      throw createLimitError('The uploaded workbook is not a valid ZIP archive')
    }

    const dataStart = localHeaderOffset + 30 +
      buffer.readUInt16LE(localHeaderOffset + 26) +
      buffer.readUInt16LE(localHeaderOffset + 28)
    const data = buffer.subarray(dataStart, dataStart + compressedSize)

    /** @type {Buffer} */
    let inflated
    if (method === 0) {
      inflated = data
    } else if (method === 8) {
      try {
        inflated = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, remainingBytes) })
      } catch (error) {
        if (error instanceof RangeError || /** @type {NodeJS.ErrnoException} */ (error).code === 'ERR_BUFFER_TOO_LARGE') {
          throw createLimitError('The uploaded workbook is too large once decompressed')
        }
        throw createLimitError('The uploaded workbook is not a valid ZIP archive')
      }
    } else {
      throw createLimitError('The uploaded workbook uses an unsupported compression method')
    }

    remainingBytes -= inflated.length
    if (remainingBytes < 0) {
      throw createLimitError('The uploaded workbook is too large once decompressed')
    }
    inspectEntry?.(buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength), inflated)

    cursor += 46 + nameLength + extraLength + commentLength
  }

  if (cursor !== eocdOffset) {
    throw createLimitError('The uploaded workbook is not a valid ZIP archive')
  }
}

module.exports = {
  assertZipWithinLimits
}
