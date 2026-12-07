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
// A spreadsheet handed to a queued import job is claimed by it, so a backlog
// longer than the sweep's grace period cannot cost a waiting job its input.
const STUDENT_IMPORT_UPLOAD = 'STUDENT_IMPORT'
const LIVE_JOB_STATES = new Set(['waiting', 'active', 'delayed', 'prioritized', 'waiting-children'])

/** Temporary uploads: not yet attached to a record, or held by an import job. */
const temporaryUploadWhere = (/** @type {string} */ fileName) => ({
  fileName,
  OR: [{ entityType: null }, { entityType: STUDENT_IMPORT_UPLOAD }]
})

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
      await prisma.uploadedFile.deleteMany({ where: temporaryUploadWhere(fileName) })
    }
    return true
  } catch (error) {
    logger.warn('Failed to dispose of a temporary upload', { fileName, message: errorInfo(error).message })
    return false
  }
}

/**
 * Whether the import job holding an upload may still read it. When the queue
 * cannot be asked, the upload is kept.
 * @param {string | null} jobId
 */
const isImportJobLive = async (jobId) => {
  if (!jobId) return false
  try {
    const { notificationQueue } = require('../jobs/notificationQueue')
    const job = await notificationQueue.getJob(jobId)
    if (!job) return false
    return LIVE_JOB_STATES.has(await job.getState())
  } catch (error) {
    logger.warn('Could not check an import job before removing its upload', { jobId, message: errorInfo(error).message })
    return true
  }
}

/**
 * Removes uploads older than `staleAfterMs` that nothing uses: files never
 * attached to a record (every upload is attached in the request that sent it,
 * so these were left by a failed or interrupted request) and import inputs
 * whose job has finished or gone.
 * @param {{ staleAfterMs?: number }} [options]
 */
const sweepStaleTemporaryUploads = async ({ staleAfterMs = DEFAULT_STALE_AFTER_MS } = {}) => {
  if (!prisma.uploadedFile?.findMany) return 0

  const stale = await prisma.uploadedFile.findMany({
    where: {
      OR: [{ entityType: null }, { entityType: STUDENT_IMPORT_UPLOAD }],
      createdAt: { lt: new Date(Date.now() - staleAfterMs) }
    },
    select: { fileName: true, entityType: true, entityId: true },
    take: SWEEP_BATCH_SIZE
  })

  // Count only what was actually removed. A file whose deletion failed is
  // still on disk or in storage, and is reported so it is not missed.
  let removed = 0
  let failed = 0
  for (const { fileName, entityType, entityId } of stale) {
    if (entityType === STUDENT_IMPORT_UPLOAD && await isImportJobLive(entityId ?? null)) continue
    if (await disposeTemporaryUpload({ filename: fileName })) removed += 1
    else failed += 1
  }

  if (removed > 0) {
    logger.info('Removed stale temporary uploads', { count: removed })
  }
  if (failed > 0) {
    logger.error('Some stale temporary uploads could not be removed', { failed })
  }
  return removed
}

module.exports = {
  STUDENT_IMPORT_UPLOAD,
  disposeTemporaryUpload,
  sweepStaleTemporaryUploads,
  SPREADSHEET_MIME_TYPES
}
