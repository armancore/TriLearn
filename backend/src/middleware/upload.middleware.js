const { errorInfo } = require('../utils/errorInfo')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { TextDecoder } = require('util')
const multer = require('multer')
const sharp = require('sharp')
const { fileTypeFromBuffer } = require('file-type')
const { PDFDocument, PDFName } = require('pdf-lib')
const logger = require('../utils/logger')
const fileStorage = require('../utils/fileStorage')
const prisma = require('../utils/prisma')

const {
  uploadPath,
  uploadFile,
  deleteFile
} = fileStorage
const isS3Configured = fileStorage.isS3Configured || (() => false)

/** @type {Record<string, number>} */
const DEFAULT_ROLE_LIMITS = {
  ADMIN: 15 * 1024 * 1024,
  COORDINATOR: 15 * 1024 * 1024,
  INSTRUCTOR: 15 * 1024 * 1024,
  STUDENT: 10 * 1024 * 1024
}

const parseUploadLimit = (/** @type {string} */ envKey, /** @type {number} */ fallback) => {
  const rawValue = process.env[envKey]
  if (!rawValue) {
    return fallback
  }

  const parsedValue = Number.parseInt(rawValue, 10)
  return Number.isFinite(parsedValue) && parsedValue > 0 ? parsedValue : fallback
}

const getUploadLimitForRole = (/** @type {string} */ role) => {
  const resolvedRole = role || 'STUDENT'
  const fallbackLimit = DEFAULT_ROLE_LIMITS[resolvedRole] || DEFAULT_ROLE_LIMITS.STUDENT
  return parseUploadLimit(`MAX_PDF_UPLOAD_BYTES_${resolvedRole}`, fallbackLimit)
}

const formatBytesInMb = (/** @type {number} */ bytes) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`
const sanitizeUploadedOriginalName = (/** @type {string} */ originalname, fallback = 'upload.pdf') => {
  const normalized = String(originalname || fallback).replace(/\\/g, '/')
  const baseName = normalized.split('/').pop() || fallback
  const safeName = baseName.replace(/[^a-zA-Z0-9.-]/g, '_')
  return safeName || fallback
}

const generateUploadedFileName = (/** @type {string} */ originalname) => {
  const safeName = sanitizeUploadedOriginalName(originalname)
  return `${crypto.randomUUID()}-${safeName}`
}

const generateReencodedImageFileName = (/** @type {string} */ originalname) => {
  const baseName = sanitizeUploadedOriginalName(originalname, 'upload-image')
    .replace(/\.[^.]*$/, '')
  return `${crypto.randomUUID()}-${baseName || 'upload-image'}.png`
}

const storeValidatedUpload = async (/** @type {Buffer} */ buffer, /** @type {string} */ fileName, /** @type {string} */ mimeType) => {
  const localPath = path.join(uploadPath, fileName)
  if (typeof uploadFile !== 'function') {
    await fs.promises.writeFile(localPath, buffer)
    return { path: localPath, url: localPath }
  }

  const storedFile = await uploadFile(buffer, fileName, mimeType)
  if (!storedFile.url) throw new Error("Storage returned no file URL")
  return {
    path: isS3Configured() ? storedFile.url : localPath,
    url: storedFile.url
  }
}

const registerUploadedFile = async (/** @type {import('express').Request} */ req) => {
  if (!req.user?.id || !req.file?.filename || !req.file?.url) {
    return
  }

  if (!prisma.uploadedFile?.upsert) {
    return
  }

  await prisma.uploadedFile.upsert({
    where: { fileName: req.file.filename },
    create: {
      fileName: req.file.filename,
      fileUrl: req.file.url,
      mimeType: req.file.mimetype || null,
      storage: isS3Configured() ? 'S3' : 'LOCAL',
      uploadedById: req.user.id
    },
    update: {
      fileUrl: req.file.url,
      mimeType: req.file.mimetype || null,
      storage: isS3Configured() ? 'S3' : 'LOCAL',
      uploadedById: req.user.id
    }
  })
}
const getUploadedFileName = (/** @type {string | null | undefined} */ fileUrl) => {
  const rawValue = String(fileUrl || '').trim()
  if (!rawValue) return ''

  try {
    const parsedUrl = new URL(rawValue, 'http://local.upload')
    return path.basename(decodeURIComponent(parsedUrl.pathname))
  } catch {
    return path.basename(rawValue)
  }
}
// Uploads are stored before the route handler runs its own checks (enrollment,
// duplicates, deadlines). When the handler then rejects the request, remove the
// stored object unless something already claimed it, so rejected submissions do
// not leave private documents behind.
const discardUploadIfRequestFails = (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res) => {
  const fileName = req.file?.filename
  const fileUrl = req.file?.url
  if (!fileName || !fileUrl || typeof res?.once !== 'function') {
    return
  }

  res.once('finish', () => {
    if (res.statusCode < 400) {
      return
    }

    void (async () => {
      const record = prisma.uploadedFile?.findUnique
        ? await prisma.uploadedFile.findUnique({
            where: { fileName },
            select: { entityType: true, entityId: true }
          })
        : null

      if (record?.entityType || record?.entityId) {
        return
      }

      await removeUploadedFile(fileUrl)
    })().catch((error) => {
      logger.error(errorInfo(error).message, { stack: errorInfo(error).stack })
    })
  })
}

/** @param {import('pdf-lib').PDFObject | undefined} object @returns {object is import('pdf-lib').PDFDict} */
const isPdfDictionary = (object) => Boolean(object && typeof object === 'object' && 'entries' in object && typeof object.entries === 'function')
/** @param {import('pdf-lib').PDFObject | undefined} object @returns {object is import('pdf-lib').PDFArray} */
const isPdfArray = (object) => Boolean(object && typeof object === 'object' && 'asArray' in object && typeof object.asArray === 'function')
const lookupPdfObject = (/** @type {import('pdf-lib').PDFDocument} */ pdfDoc, /** @type {import("pdf-lib").PDFObject | undefined} */ object) => {
  if (!object || !pdfDoc?.context?.lookup) {
    return object
  }

  return pdfDoc.context.lookup(object)
}

const buildPdfNameMap = (/** @type {string[]} */ names) => Object.fromEntries(names.map((/** @type {string} */ name) => [name, PDFName.of(name)]))

const deletePdfDictionaryKeys = (/** @type {import("pdf-lib").PDFDict | undefined} */ dictionary, /** @type {PDFName[]} */ keys) => {
  if (!dictionary?.delete) {
    return
  }

  keys.forEach((key) => {
    dictionary.delete(key)
  })
}

// Upper bound on objects the sanitizer visits in one upload. It runs on the
// request thread, so an upload that would take longer is refused.
const MAX_PDF_OBJECTS_TO_SANITIZE = Number.parseInt(process.env.MAX_PDF_OBJECTS_TO_SANITIZE || '', 10) || 50000

/**
 * Walks the objects reachable from `object`, removing active-content keys.
 * Every call for one document shares `state`, so each object is visited at
 * most once per upload no matter how many entry points reach it. The walk
 * uses an explicit stack, so deeply nested objects cannot overflow the call
 * stack.
 * @param {import('pdf-lib').PDFDocument} pdfDoc
 * @param {import("pdf-lib").PDFObject | undefined} object
 * @param {PDFName[]} activeContentKeys
 * @param {{ visited: Set<unknown>, budget: number }} [state]
 */
const sanitizePdfObject = (pdfDoc, object, activeContentKeys, state = getPdfSanitizeState(pdfDoc)) => {
  /** @type {any[]} */
  const stack = [object]
  /** @type {any[]} */
  const dictionaries = []

  while (stack.length > 0) {
    const resolvedObject = lookupPdfObject(pdfDoc, stack.pop())
    if (!resolvedObject || state.visited.has(resolvedObject)) {
      continue
    }

    state.visited.add(resolvedObject)
    state.budget -= 1
    if (state.budget < 0) {
      throw new Error('PDF has too many objects to check')
    }

    if (isPdfDictionary(resolvedObject)) {
      for (const [, value] of Array.from(resolvedObject.entries())) {
        stack.push(value)
      }
      dictionaries.push(resolvedObject)
    }

    if (isPdfArray(resolvedObject)) {
      for (const value of resolvedObject.asArray()) {
        stack.push(value)
      }
    }
  }

  for (const dictionary of dictionaries) {
    deletePdfDictionaryKeys(dictionary, activeContentKeys)
  }
}

/** @type {WeakMap<object, { visited: Set<unknown>, budget: number }>} */
const pdfSanitizeStates = new WeakMap()

/** @param {import('pdf-lib').PDFDocument} pdfDoc */
const getPdfSanitizeState = (pdfDoc) => {
  let state = pdfSanitizeStates.get(pdfDoc)
  if (!state) {
    state = { visited: new Set(), budget: MAX_PDF_OBJECTS_TO_SANITIZE }
    pdfSanitizeStates.set(pdfDoc, state)
  }
  return state
}

const sanitizePdfAnnotations = (/** @type {import('pdf-lib').PDFDocument} */ pdfDoc, /** @type {Record<string, PDFName>} */ pdfNames, /** @type {PDFName[]} */ activeContentKeys) => {
  for (const page of pdfDoc.getPages()) {
    deletePdfDictionaryKeys(page.node, [pdfNames.AA])

    const annotations = lookupPdfObject(pdfDoc, page.node.get(pdfNames.Annots))

    if (!isPdfArray(annotations)) {
      continue
    }

    for (let index = 0; index < annotations.asArray().length; index += 1) {
      const annotation = lookupPdfObject(pdfDoc, annotations.lookup?.(index) || annotations.get?.(index))
      sanitizePdfObject(pdfDoc, annotation, activeContentKeys)
    }
  }
}

const sanitizePdfCatalog = (/** @type {import('pdf-lib').PDFDocument} */ pdfDoc, /** @type {Record<string, PDFName>} */ pdfNames, /** @type {PDFName[]} */ activeContentKeys) => {
  if (!pdfDoc.catalog) {
    return
  }

  sanitizePdfObject(pdfDoc, pdfDoc.catalog.get?.(pdfNames.OpenAction), activeContentKeys)
  sanitizePdfObject(pdfDoc, pdfDoc.catalog.get?.(pdfNames.AA), activeContentKeys)
  sanitizePdfObject(pdfDoc, pdfDoc.catalog.get?.(pdfNames.AF), activeContentKeys)
  sanitizePdfObject(pdfDoc, pdfDoc.catalog.get?.(pdfNames.AcroForm), activeContentKeys)

  const names = lookupPdfObject(pdfDoc, pdfDoc.catalog.get?.(pdfNames.Names))
  if (isPdfDictionary(names)) {
    sanitizePdfObject(pdfDoc, names.get?.(pdfNames.JavaScript), activeContentKeys)
    sanitizePdfObject(pdfDoc, names.get?.(pdfNames.EmbeddedFiles), activeContentKeys)
    deletePdfDictionaryKeys(names, [
      pdfNames.JavaScript,
      pdfNames.EmbeddedFiles
    ])
  }

  deletePdfDictionaryKeys(pdfDoc.catalog, [
    pdfNames.OpenAction,
    pdfNames.AA,
    pdfNames.AF,
    pdfNames.XFA
  ])

  sanitizePdfObject(pdfDoc, pdfDoc.catalog, activeContentKeys)
}

const sanitizePdfForm = (/** @type {import('pdf-lib').PDFDocument} */ pdfDoc, /** @type {Record<string, PDFName>} */ pdfNames, /** @type {PDFName[]} */ activeContentKeys) => {
  if (!pdfDoc.getForm) {
    return
  }

  const form = pdfDoc.getForm()
  deletePdfDictionaryKeys(form.acroForm?.dict, [
    pdfNames.XFA,
    ...activeContentKeys
  ])

  if (form.getFields) {
    form.getFields().forEach((field) => {
      sanitizePdfObject(pdfDoc, field.acroField?.dict, activeContentKeys)
    })
  }

  form.flatten()
}

const sanitizePdfIndirectObjects = (/** @type {import('pdf-lib').PDFDocument} */ pdfDoc, /** @type {PDFName[]} */ activeContentKeys) => {
  if (!pdfDoc.context?.enumerateIndirectObjects) {
    return
  }

  for (const [, object] of pdfDoc.context.enumerateIndirectObjects()) {
    sanitizePdfObject(pdfDoc, object, activeContentKeys)
  }
}

const sanitizePdfActiveContent = async (/** @type {PDFDocument} */ pdfDoc) => {
  if (!PDFName || !pdfDoc?.getPages) {
    return null
  }

  const pdfNames = buildPdfNameMap([
    'A',
    'AA',
    'AcroForm',
    'AF',
    'Action',
    'Annots',
    'EmbeddedFiles',
    'JavaScript',
    'JS',
    'Names',
    'OpenAction',
    'XFA'
  ])
  const activeContentKeys = [
    pdfNames.A,
    pdfNames.Action,
    pdfNames.AA,
    pdfNames.JS,
    pdfNames.XFA
  ]

  sanitizePdfAnnotations(pdfDoc, /** @type {Record<string, PDFName>} */ pdfNames, /** @type {PDFName[]} */ activeContentKeys)
  sanitizePdfCatalog(pdfDoc, /** @type {Record<string, PDFName>} */ pdfNames, /** @type {PDFName[]} */ activeContentKeys)
  sanitizePdfForm(pdfDoc, /** @type {Record<string, PDFName>} */ pdfNames, /** @type {PDFName[]} */ activeContentKeys)
  sanitizePdfIndirectObjects(pdfDoc, /** @type {PDFName[]} */ activeContentKeys)

  if (!pdfDoc.save) {
    return null
  }

  return Buffer.from(await pdfDoc.save())
}

const pdfOnly = (/** @type {import('express').Request} */ _req, /** @type {Express.Multer.File} */ file, /** @type {import("multer").FileFilterCallback} */ cb) => {
  file.originalname = sanitizeUploadedOriginalName(file.originalname)
  const isPdf = String(file.mimetype || '').toLowerCase() === 'application/pdf'

  if (!isPdf) {
    return cb(new Error('Only PDF files are allowed'))
  }

  cb(null, true)
}

const spreadsheetOnly = (/** @type {import('express').Request} */ _req, /** @type {Express.Multer.File} */ file, /** @type {import("multer").FileFilterCallback} */ cb) => {
  file.originalname = sanitizeUploadedOriginalName(file.originalname, 'upload.csv')
  const mimeType = String(file.mimetype || '').toLowerCase()
  const fileName = String(file.originalname || '').toLowerCase()
  const isSpreadsheet = (
    mimeType === 'text/csv' ||
    mimeType === 'application/csv' ||
    mimeType === 'application/vnd.ms-excel' ||
    mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    fileName.endsWith('.csv') ||
    fileName.endsWith('.xlsx')
  )

  if (!isSpreadsheet) {
    return cb(new Error('Only CSV or XLSX files are allowed'))
  }

  cb(null, true)
}

const imageOnly = (/** @type {import('express').Request} */ _req, /** @type {Express.Multer.File} */ file, /** @type {import("multer").FileFilterCallback} */ cb) => {
  file.originalname = sanitizeUploadedOriginalName(file.originalname, 'upload-image')
  const mimeType = String(file.mimetype || '').toLowerCase()
  const isImage = mimeType.startsWith('image/')

  if (!isImage) {
    return cb(new Error('Only image files are allowed'))
  }

  cb(null, true)
}

const getImageSignatureFlags = (/** @type {Buffer} */ buffer) => {
  const signatureBuffer = Buffer.from(buffer || []).subarray(0, 12)
  const header = signatureBuffer.toString('hex')

  return {
    isPng: header.startsWith('89504e470d0a1a0a'),
    isJpeg: header.startsWith('ffd8ff'),
    isGif: signatureBuffer.toString('ascii', 0, 6) === 'GIF87a' || signatureBuffer.toString('ascii', 0, 6) === 'GIF89a',
    isWebp: signatureBuffer.toString('ascii', 0, 4) === 'RIFF' && signatureBuffer.toString('ascii', 8, 12) === 'WEBP'
  }
}

// Every upload route takes one file and a handful of short text fields. Bound
// the rest of the multipart body too: multer otherwise allows any number of
// text fields of up to 1 MB each, all buffered in memory.
const MULTIPART_LIMITS = Object.freeze({
  files: 1,
  fields: 20,
  parts: 21,
  fieldNameSize: 100,
  fieldSize: 64 * 1024
})

const createUploadMiddleware = (/** @type {string} */ role) => multer({
  storage: multer.memoryStorage(),
  fileFilter: pdfOnly,
  limits: {
    ...MULTIPART_LIMITS,
    fileSize: getUploadLimitForRole(role)
  }
})

const createImageUploadMiddleware = (maxBytes = 3 * 1024 * 1024) => multer({
  storage: multer.memoryStorage(),
  fileFilter: imageOnly,
  limits: {
    ...MULTIPART_LIMITS,
    fileSize: maxBytes
  }
})

const createSpreadsheetUploadMiddleware = (maxBytes = 5 * 1024 * 1024) => multer({
  storage: multer.memoryStorage(),
  fileFilter: spreadsheetOnly,
  limits: {
    ...MULTIPART_LIMITS,
    fileSize: maxBytes
  }
})

const uploadPdf = {
  single: (/** @type {string} */ fieldName) => (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
    const uploadLimit = getUploadLimitForRole(req.user?.role)

    createUploadMiddleware(req.user?.role).single(fieldName)(req, res, (error) => {
      if (!error) {
        return next()
      }

      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          message: `Uploaded PDF exceeds the ${formatBytesInMb(uploadLimit)} limit for ${String(req.user?.role || 'STUDENT').toLowerCase()} uploads`
        })
      }

      if (error instanceof Error) {
        return res.status(400).json({ message: error.message || 'Unable to upload PDF' })
      }

      next(error)
    })
  }
}

const uploadImage = {
  single: (/** @type {string} */ fieldName, { maxBytes = 3 * 1024 * 1024 } = {}) => (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
    createImageUploadMiddleware(maxBytes).single(fieldName)(req, res, (error) => {
      if (!error) {
        return next()
      }

      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          message: `Uploaded image exceeds the ${formatBytesInMb(maxBytes)} limit`
        })
      }

      if (error instanceof Error) {
        return res.status(400).json({ message: error.message || 'Unable to upload image' })
      }

      next(error)
    })
  }
}

const uploadSpreadsheet = {
  single: (/** @type {string} */ fieldName, { maxBytes = 5 * 1024 * 1024 } = {}) => (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
    createSpreadsheetUploadMiddleware(maxBytes).single(fieldName)(req, res, (error) => {
      if (!error) {
        return next()
      }

      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          message: `Uploaded spreadsheet exceeds the ${formatBytesInMb(maxBytes)} limit`
        })
      }

      if (error instanceof Error) {
        return res.status(400).json({ message: error.message || 'Unable to upload spreadsheet' })
      }

      next(error)
    })
  }
}

const validateUploadedPdf = async (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  if (!req.file?.buffer) {
    return next()
  }

  try {
    req.file.originalname = sanitizeUploadedOriginalName(req.file.originalname)
    const signatureBuffer = req.file.buffer.subarray(0, 5)

    if (signatureBuffer.toString() !== '%PDF-') {
      return res.status(400).json({ message: 'Uploaded file content is not a valid PDF' })
    }

    const pdfDoc = await PDFDocument.load(req.file.buffer)
    const sanitizedBuffer = await sanitizePdfActiveContent(pdfDoc)
    if (sanitizedBuffer) {
      req.file.buffer = sanitizedBuffer
    }

    const fileName = generateUploadedFileName(req.file.originalname)
    const storedFile = await storeValidatedUpload(req.file.buffer, fileName, req.file.mimetype)

    req.file.filename = fileName
    req.file.path = storedFile.path
    req.file.url = storedFile.url
    await registerUploadedFile(req)
    discardUploadIfRequestFails(req, res)

    next()
  } catch (error) {
    logger.error(errorInfo(error).message, { stack: errorInfo(error).stack })
    res.status(400).json({ message: 'Unable to validate uploaded file' })
  }
}

const validateUploadedImage = async (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  if (!req.file?.buffer) {
    return next()
  }

  try {
    req.file.originalname = sanitizeUploadedOriginalName(req.file.originalname, 'upload-image')
    const { isPng, isJpeg, isGif, isWebp } = getImageSignatureFlags(req.file.buffer)

    if (!isPng && !isJpeg && !isGif && !isWebp) {
      return res.status(400).json({ message: 'Uploaded file content is not a valid image' })
    }

    const fileName = generateReencodedImageFileName(req.file.originalname)
    let processedBuffer = Buffer.alloc(0)

    try {
      const processor = sharp(req.file.buffer).rotate().png()
      if (typeof uploadFile === 'function') {
        processedBuffer = await processor.toBuffer()
      } else {
        await processor.toFile(path.join(uploadPath, fileName))
      }
    } catch (sharpError) {
      logger.error(errorInfo(sharpError).message, { stack: errorInfo(sharpError).stack })
      return res.status(400).json({ message: 'Could not process uploaded image' })
    }

    const storedFile = typeof uploadFile === 'function'
      ? await storeValidatedUpload(processedBuffer, fileName, 'image/png')
      : { path: path.join(uploadPath, fileName), url: path.join(uploadPath, fileName) }

    req.file.filename = fileName
    req.file.path = storedFile.path
    req.file.url = storedFile.url
    req.file.mimetype = 'image/png'
    await registerUploadedFile(req)
    discardUploadIfRequestFails(req, res)

    next()
  } catch (error) {
    logger.error(errorInfo(error).message, { stack: errorInfo(error).stack })
    if (req.file?.path) {
      await deleteFile(req.file.path).catch(() => {})
    }
    res.status(400).json({ message: 'Unable to validate uploaded image' })
  }
}

const SPREADSHEET_MIME_ALLOWLIST = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel'
])

const hasLegacyXlsSignature = (/** @type {Buffer} */ buffer) => (
  Buffer.from(buffer || []).subarray(0, 8).toString('hex').toLowerCase() === 'd0cf11e0a1b11ae1'
)

const csvUtf8Decoder = new TextDecoder('utf-8', { fatal: true })
const isUtf8TextBuffer = (/** @type {Buffer} */ buffer) => {
  try {
    csvUtf8Decoder.decode(buffer)
    return true
  } catch {
    return false
  }
}

const isLikelyCsvUpload = (/** @type {Express.Multer.File} */ file, /** @type {import("file-type").FileTypeResult | undefined} */ detectedType) => {
  if (detectedType) {
    return false
  }

  const mimeType = String(file?.mimetype || '').toLowerCase()
  const fileName = String(file?.originalname || '').toLowerCase()
  const declaredAsCsv = mimeType === 'text/csv' || mimeType === 'application/csv' || fileName.endsWith('.csv')

  if (!declaredAsCsv) {
    return false
  }

  const content = Buffer.from(file?.buffer || [])
  if (content.includes(0)) {
    return false
  }

  return isUtf8TextBuffer(content)
}

const validateUploadedSpreadsheet = async (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  if (!req.file?.buffer) {
    return next()
  }

  try {
    req.file.originalname = sanitizeUploadedOriginalName(req.file.originalname, 'upload.xlsx')
    const detectedType = await fileTypeFromBuffer(req.file.buffer)

    const isAllowedSpreadsheetType = Boolean(detectedType && SPREADSHEET_MIME_ALLOWLIST.has(detectedType.mime))
    const isLegacyXls = hasLegacyXlsSignature(req.file.buffer)
    const isCsv = isLikelyCsvUpload(req.file, detectedType)

    if (isLegacyXls) {
      return res.status(400).json({
        message: 'Legacy .xls files are not supported. Please save/export the sheet as .xlsx or CSV and upload it again.'
      })
    }

    if (!isAllowedSpreadsheetType && !isLegacyXls && !isCsv) {
      return res.status(400).json({
        message: 'Invalid file: content does not match a valid spreadsheet format'
      })
    }

    const fileName = generateUploadedFileName(req.file.originalname)
    const storedFile = await storeValidatedUpload(req.file.buffer, fileName, req.file.mimetype)

    req.file.filename = fileName
    req.file.path = storedFile.path
    req.file.url = storedFile.url
    await registerUploadedFile(req)

    return next()
  } catch (error) {
    logger.error(errorInfo(error).message, { stack: errorInfo(error).stack })
    if (req.file?.path) {
      await deleteFile(req.file.path).catch(() => {})
    }
    return res.status(400).json({ message: 'Unable to validate uploaded spreadsheet' })
  }
}

const removeUploadedFile = async (/** @type {string | null | undefined} */ fileUrl) => {
  if (!fileUrl) return

  try {
    const fileName = getUploadedFileName(fileUrl)
    if (!fileName) return

    if (typeof deleteFile === 'function') {
      await deleteFile(fileName)
    } else {
      await fs.promises.unlink(path.resolve(path.join(uploadPath, fileName))).catch(() => {})
    }

    if (prisma.uploadedFile?.deleteMany) {
      await prisma.uploadedFile.deleteMany({
        where: { fileName }
      })
    }
  } catch (error) {
    logger.error(errorInfo(error).message, { stack: errorInfo(error).stack })
  }
}

module.exports = {
  uploadPdf,
  uploadImage,
  uploadSpreadsheet,
  uploadPath,
  validateUploadedPdf,
  validateUploadedImage,
  validateUploadedSpreadsheet,
  removeUploadedFile,
  discardUploadIfRequestFails
}

