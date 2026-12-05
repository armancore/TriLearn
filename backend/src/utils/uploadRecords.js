const path = require('path')
const prisma = require('./prisma')

// Files replaced on their record keep it here, so they are no longer served
// to anyone who could see the record (only admins can still open them).
const RETIRED_ENTITY_TYPE = 'RETIRED'

/**
 * Attaches an uploaded file to the record it belongs to. Each record holds one
 * file, so a file it held before is retired: a student who kept the old link
 * cannot download a withdrawn question paper. Pass the transaction that
 * updates the record as client, after that update: the record's row lock then
 * orders overlapping replacements, and an interruption keeps nothing half done.
 */
const attachUploadedFileToEntity = async (/** @type {{filename?: string} | null | undefined} */ file, /** @type {string} */ entityType, /** @type {string} */ entityId, /** @type {import('@prisma/client').Prisma.TransactionClient} */ client = prisma) => {
  if (!file?.filename || !entityType || !entityId || !client.uploadedFile?.updateMany) {
    return
  }

  const fileName = path.basename(String(file.filename))

  await client.uploadedFile.updateMany({
    where: { entityType, entityId, fileName: { not: fileName } },
    data: { entityType: RETIRED_ENTITY_TYPE }
  })

  await client.uploadedFile.updateMany({
    where: { fileName },
    data: {
      entityType,
      entityId
    }
  })
}

module.exports = {
  RETIRED_ENTITY_TYPE,
  attachUploadedFileToEntity
}
