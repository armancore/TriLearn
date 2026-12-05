const path = require('path')
const prisma = require('./prisma')

// Files replaced on their record keep it here, so they are no longer served
// to anyone who could see the record (only admins can still open them).
const RETIRED_ENTITY_TYPE = 'RETIRED'

/**
 * Attaches an uploaded file to the record it belongs to. Each record holds one
 * file, so a file it held before is retired: a student who kept the old link
 * cannot download a withdrawn question paper.
 */
const attachUploadedFileToEntity = async (/** @type {{filename?: string} | null | undefined} */ file, /** @type {string} */ entityType, /** @type {string} */ entityId) => {
  if (!file?.filename || !entityType || !entityId || !prisma.uploadedFile?.updateMany) {
    return
  }

  const fileName = path.basename(String(file.filename))

  await prisma.uploadedFile.updateMany({
    where: { entityType, entityId, fileName: { not: fileName } },
    data: { entityType: RETIRED_ENTITY_TYPE }
  })

  await prisma.uploadedFile.updateMany({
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
