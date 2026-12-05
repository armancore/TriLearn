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

  const linked = await client.uploadedFile.updateMany({
    where: { fileName },
    data: {
      entityType,
      entityId
    }
  })
  // No registered upload by that name means the record would point at a file
  // that cleanup is free to delete, so the caller's transaction is undone.
  if (linked?.count !== 1) {
    throw new Error(`Uploaded file ${fileName} is not registered and cannot be attached`)
  }
}

module.exports = {
  RETIRED_ENTITY_TYPE,
  attachUploadedFileToEntity
}
