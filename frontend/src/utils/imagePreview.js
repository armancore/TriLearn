// Draws a chosen image onto a canvas and returns the canvas as a new PNG.
// The preview then shows pixels the browser decoded, never the uploaded
// bytes themselves.
export const renderImagePreviewBlob = async (file, maxSize = 512) => {
  const bitmap = await createImageBitmap(file)
  try {
    const scale = Math.min(1, maxSize / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Unable to render the image preview'))), 'image/png')
    })
  } finally {
    bitmap.close()
  }
}
