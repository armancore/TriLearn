const { createServiceResponder } = require('../utils/serviceResult')
const prisma = require('../utils/prisma')
const { getPagination } = require('../utils/pagination')
const { buildUploadedFileUrl } = require('../utils/fileStorage')
const { attachUploadedFileToEntity } = require('../utils/uploadRecords')
const { sanitizePlainText } = require('../utils/sanitize')
const { lockSubjectAuthority, stillManagesSubject } = require('../utils/subjectLock')

const resolveMaterialManager = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {string} */ subjectId) => {
  const { user, instructor } = context
  const subject = await prisma.subject.findUnique({
    where: { id: subjectId }
  })

  if (!subject) {
    return { error: { status: 404, message: 'Subject not found' } }
  }

  if (user.role === 'COORDINATOR' &&
    (!context.coordinator?.department || subject.department !== context.coordinator.department)) {
    return { error: { status: 403, message: 'You can only manage materials in your own department' } }
  }

  if (user.role === 'COORDINATOR' || user.role === 'ADMIN') {
    if (!subject.instructorId) {
      return { error: { status: 400, message: 'Assign an instructor to this subject before uploading materials' } }
    }

    return { subject, instructorId: subject.instructorId }
  }

  if (!instructor) {
    return { error: { status: 403, message: 'Instructor profile not found' } }
  }

  if (!subject.instructorId) {
    return { error: { status: 403, message: 'No instructor assigned to this subject' } }
  }

  if (subject.instructorId !== instructor.id) {
    return { error: { status: 403, message: 'You can only upload materials for your assigned subjects' } }
  }

  return { subject, instructorId: instructor.id }
}

// ================================
// CREATE STUDY MATERIAL
// ================================
/**
 * Handles create material business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const createMaterial = async (context, result = createServiceResponder()) => {
    const { title, description, fileUrl, subjectId } = context.body
  const uploadedFileUrl = buildUploadedFileUrl(context.file)
  const finalFileUrl = uploadedFileUrl || fileUrl

  const access = await resolveMaterialManager(context, subjectId)
  if (access.error) {
    return result.withStatus(access.error.status, { message: access.error.message })
  }

  if (!finalFileUrl) {
    return result.withStatus(400, { message: 'Please upload a PDF or provide a file URL' })
  }

  const sanitizedTitle = sanitizePlainText(title)
  const sanitizedDescription = sanitizePlainText(description)

  // The record and its file's link to it are stored together, so a failed
  // link cannot leave a record pointing at an upload that gets removed. The
  // subject is read again under a share lock in the same transaction: a
  // handover that committed after the check above is seen, and one still
  // running waits for this material.
  const material = await prisma.$transaction(async (tx) => {
    // The uploader must still manage the subject, and the instructor the
    // material is credited to must still teach it.
    const locked = await lockSubjectAuthority(tx, subjectId)
    if (!locked || locked.instructorId !== access.instructorId || !(await stillManagesSubject(tx, context, subjectId))) return null
    const saved = await tx.studyMaterial.create({
      data: {
        title: sanitizedTitle,
        description: sanitizedDescription,
        fileUrl: finalFileUrl,
        subjectId,
        instructorId: access.instructorId
      },
      include: {
        subject: { select: { name: true, code: true } },
        instructor: { include: { user: { select: { name: true } } } }
      }
    })
    await attachUploadedFileToEntity(context.file, 'STUDY_MATERIAL', saved.id, tx)
    return saved
  })
  if (!material) {
    return result.withStatus(403, { message: 'You can only upload materials for your assigned subjects' })
  }

  result.withStatus(201, {
    message: 'Study material uploaded successfully!',
    material
  })
}

// ================================
// GET MATERIALS BY SUBJECT
// ================================
/**
 * Handles get materials by subject business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getMaterialsBySubject = async (context, result = createServiceResponder()) => {
    const { subjectId } = context.params
  /** @type {import('@prisma/client').Prisma.StudyMaterialWhereInput} */
  const where = { subjectId }

  if (context.user.role === 'COORDINATOR') {
    if (!context.coordinator?.department) return result.withStatus(403, { message: 'Coordinator department is not configured yet' })
    where.subject = { department: context.coordinator.department }
  }

  if (context.user.role === 'INSTRUCTOR') {
    where.subject = { instructorId: context.instructor?.id || '__no_materials__' }
  }

  if (context.user.role === 'STUDENT') {
    const student = context.student
    if (!student) {
      return result.withStatus(403, { message: 'Student profile not found' })
    }

    where.subject = {
      enrollments: {
        some: {
          studentId: student.id
        }
      }
    }
  }

  const materials = await prisma.studyMaterial.findMany({
    where,
    include: {
      instructor: { include: { user: { select: { name: true } } } },
      subject: { select: { name: true, code: true } }
    },
    orderBy: { createdAt: 'desc' }
  })

  result.ok({ total: materials.length, materials })
}

// ================================
// GET ALL MATERIALS
// ================================
/**
 * Handles get all materials business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getAllMaterials = async (context, result = createServiceResponder()) => {
    const { page, limit, skip } = getPagination(context.query)
  const where = {}

  if (context.user.role === 'COORDINATOR') {
    if (!context.coordinator?.department) return result.withStatus(403, { message: 'Coordinator department is not configured yet' })
    where.subject = { department: context.coordinator.department }
  }

  if (context.user.role === 'INSTRUCTOR') {
    where.subject = { instructorId: context.instructor?.id || '__no_materials__' }
  }

  if (context.user.role === 'STUDENT') {
    const student = context.student
    if (!student) {
      return result.withStatus(403, { message: 'Student profile not found' })
    }

    where.subject = {
      enrollments: {
        some: {
          studentId: student.id
        }
      }
    }
  }

  const [materials, total] = await Promise.all([
    prisma.studyMaterial.findMany({
      where,
      include: {
        instructor: { include: { user: { select: { name: true } } } },
        subject: { select: { name: true, code: true } }
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: limit
    }),
    prisma.studyMaterial.count({ where })
  ])

  result.ok({ total, page, limit, materials })
}

// ================================
// DELETE MATERIAL
// ================================
/**
 * Handles delete material business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const deleteMaterial = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const material = await prisma.studyMaterial.findUnique({ where: { id }, include: { subject: { select: { department: true, instructorId: true } } } })
  if (!material) {
    return result.withStatus(404, { message: 'Material not found' })
  }

  if (context.user.role === 'COORDINATOR' &&
    (!context.coordinator?.department || material.subject?.department !== context.coordinator.department)) {
    return result.withStatus(403, { message: 'You can only delete materials in your own department' })
  }

  if (context.user.role === 'INSTRUCTOR') {
    if (!context.instructor?.id || material.subject?.instructorId !== context.instructor.id) {
      return result.withStatus(403, { message: 'You can only delete materials for subjects you teach' })
    }
  }

  // Rechecked under the subject lock, so a reassignment that commits after
  // the check above cannot let the former instructor delete the material.
  const deleted = await prisma.$transaction(async (tx) => {
    if (!await stillManagesSubject(tx, context, material.subjectId)) return false
    await tx.studyMaterial.delete({ where: { id } })
    return true
  })
  if (!deleted) {
    return result.withStatus(403, { message: 'You can no longer manage materials for this subject' })
  }

  result.ok({ message: 'Material deleted successfully!' })
}

module.exports = {
  createMaterial,
  getMaterialsBySubject,
  getAllMaterials,
  deleteMaterial
}
