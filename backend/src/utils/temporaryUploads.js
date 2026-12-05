const fs = require('fs')
const path = require('path')
const prisma = require('./prisma')
const logger = require('./logger')
const { errorInfo } = require('./errorInfo')
const { deleteFile } = require('./fileStorage')

// Spreadsheets uploaded for imports and Student ID updates are only inputs:
// they hold student identifiers and must not outlive the work that reads them.
const SPREADSHEET_MIME_TYPES = [
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]
const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000
const SWEEP_BATCH_SIZE = 200

/**
 * Deletes a temporary upload from whichever storage holds it (local disk or
 * S3) and removes its registry row. Safe to call more than once.
 * @param {{ path?: string | null, filename?: string | null } | null | undefined} file
 * @returns {Promise<boolean>} Whether the file is gone; false when deleting it failed.
 */
const disposeTemporaryUpload = async (file) => {
  if (!file) return true
  const fileName = file.filename || (file.path ? path.basename(String(file.path)) : '')
  if (!fileName) return true

  try {
    await deleteFile(fileName)
    if (file.path && !/^https?:\/\//i.test(String(file.path))) {
      await fs.promises.unlink(file.path).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    if (prisma.uploadedFile?.deleteMany) {
      await prisma.uploadedFile.deleteMany({ where: { fileName, entityType: null } })
    }
    return true
  } catch (error) {
    logger.warn('Failed to dispose of a temporary upload', { fileName, message: errorInfo(error).message })
    return false
  }
}

/**
 * Removes spreadsheet uploads that were never attached to anything and are
 * older than `staleAfterMs`, such as inputs left behind by an interrupted
 * request or a crashed worker.
 * @param {{ staleAfterMs?: number }} [options]
 */
const sweepStaleTemporaryUploads = async ({ staleAfterMs = DEFAULT_STALE_AFTER_MS } = {}) => {
  if (!prisma.uploadedFile?.findMany) return 0

  const stale = await prisma.uploadedFile.findMany({
    where: {
      entityType: null,
      mimeType: { in: SPREADSHEET_MIME_TYPES },
      createdAt: { lt: new Date(Date.now() - staleAfterMs) }
    },
    select: { fileName: true },
    take: SWEEP_BATCH_SIZE
  })

  // Count only what was actually removed. A file whose deletion failed is
  // still on disk or in storage, and is reported so it is not missed.
  let removed = 0
  for (const { fileName } of stale) {
    if (await disposeTemporaryUpload({ filename: fileName })) removed += 1
  }

  if (removed > 0) {
    logger.info('Removed stale temporary spreadsheet uploads', { count: removed })
  }
  if (removed < stale.length) {
    logger.error('Some stale temporary spreadsheet uploads could not be removed', { failed: stale.length - removed })
  }
  return removed
}

module.exports = {
  disposeTemporaryUpload,
  sweepStaleTemporaryUploads,
  SPREADSHEET_MIME_TYPES
}
