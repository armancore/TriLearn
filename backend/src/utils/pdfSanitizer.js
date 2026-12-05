const { PDFDocument, PDFName } = require('pdf-lib')
// Every pdf-lib decoder (Flate, LZW, ASCII85, ...) grows its output through
// this one method, so it is where decoded bytes can be counted.
const DecodeStream = require('pdf-lib/cjs/core/streams/DecodeStream').default
/** @type {{ ensureBuffer: (requested: number) => Uint8Array }} */
const decodeStreamPrototype = /** @type {any} */ (DecodeStream.prototype)

// Decoded bytes allowed for one PDF. A few kilobytes of compressed data can
// decode to gigabytes, held in buffers that a worker's heap limit does not
// cover, so the decoders themselves stop at this budget.
const getMaxDecodedBytes = () => Number.parseInt(process.env.PDF_MAX_DECODED_BYTES || '', 10) || 64 * 1024 * 1024

/** @type {{ used: number, limit: number, exceeded: boolean } | null} */
let decodeBudget = null
const counted = new WeakMap()
const ensureBuffer = decodeStreamPrototype.ensureBuffer
decodeStreamPrototype.ensureBuffer = function ensureBufferWithinBudget (/** @type {number} */ requested) {
  if (decodeBudget) {
    const previous = counted.get(this) || 0
    if (requested > previous) {
      decodeBudget.used += requested - previous
      counted.set(this, requested)
      if (decodeBudget.used > decodeBudget.limit) {
        decodeBudget.exceeded = true
        throw new Error('PDF expands to more data than uploads may contain')
      }
    }
  }
  return ensureBuffer.call(this, requested)
}

// Removes JavaScript, actions, embedded files and XFA from an uploaded PDF.
// It is loaded by the PDF worker, so it must stay free of app dependencies.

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

// Upper bound on objects the sanitizer visits in one upload; an upload that
// would take longer is refused.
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

/**
 * Parses a PDF and returns it with active content removed.
 * @param {Uint8Array} buffer
 * @returns {Promise<Buffer | null>}
 */
const sanitizePdfBuffer = async (buffer) => {
  const budget = { used: 0, limit: getMaxDecodedBytes(), exceeded: false }
  decodeBudget = budget
  try {
    const result = await sanitizePdfActiveContent(await PDFDocument.load(buffer))
    // pdf-lib skips an object it fails to decode, so the budget is checked
    // here too: a PDF that hit it is refused even if loading carried on.
    if (budget.exceeded) throw new Error('PDF expands to more data than uploads may contain')
    return result
  } catch (error) {
    if (budget.exceeded) throw new Error('PDF expands to more data than uploads may contain')
    throw error
  } finally {
    decodeBudget = null
  }
}

module.exports = { sanitizePdfActiveContent, sanitizePdfBuffer }
