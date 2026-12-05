const path = require('path')
const { Worker } = require('worker_threads')

const WORKER_PATH = path.join(__dirname, 'pdfSanitizer.worker.js')

const readPositiveInt = (/** @type {string | undefined} */ value, /** @type {number} */ fallback) => {
  const parsed = Number.parseInt(value || '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Parses and sanitizes an uploaded PDF in a worker thread. The worker has its
 * own heap limit and is stopped after a time limit, so a PDF that expands
 * enormously while it is decoded fails that upload instead of the API process.
 * @param {Buffer} buffer
 * @param {{ workerPath?: string }} [options] - `workerPath` lets tests run a stand-in worker.
 * @returns {Promise<Buffer | null>}
 */
const sanitizePdfInIsolation = (buffer, { workerPath = WORKER_PATH } = {}) => new Promise((resolve, reject) => {
  const timeoutMs = readPositiveInt(process.env.PDF_SANITIZE_TIMEOUT_MS, 20_000)
  const worker = new Worker(workerPath, {
    workerData: { buffer },
    resourceLimits: {
      maxOldGenerationSizeMb: readPositiveInt(process.env.PDF_SANITIZE_MAX_HEAP_MB, 256),
      maxYoungGenerationSizeMb: 32,
      stackSizeMb: 4
    }
  })
  let settled = false
  const finish = (/** @type {() => void} */ action) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    void worker.terminate()
    action()
  }
  const timer = setTimeout(() => {
    finish(() => reject(new Error('PDF took too long to check')))
  }, timeoutMs)

  worker.once('message', (/** @type {{ ok: boolean, buffer?: Uint8Array | null, message?: string }} */ message) => {
    finish(() => {
      if (!message.ok) return reject(new Error(message.message || 'Unable to check PDF'))
      resolve(message.buffer ? Buffer.from(message.buffer) : null)
    })
  })
  worker.once('error', (error) => finish(() => reject(error)))
  worker.once('exit', (code) => finish(() => reject(new Error(`PDF check stopped (exit code ${code})`))))
})

module.exports = { sanitizePdfInIsolation }
