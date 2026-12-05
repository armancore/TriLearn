const { parentPort, workerData } = require('worker_threads')
const { sanitizePdfBuffer } = require('./pdfSanitizer')

sanitizePdfBuffer(workerData.buffer)
  .then((sanitized) => {
    parentPort?.postMessage({ ok: true, buffer: sanitized })
  })
  .catch((error) => {
    parentPort?.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) })
  })
