const prisma = require('../../utils/prisma')
const { parseQrPayload } = require('./qr-payload.helpers')

const getStudentByIdCardQr = async (/** @type {string} */ qrData) => {
  const parsedQr = parseQrPayload(qrData)
  const rollNumber = String(parsedQr?.rollNumber || '').trim()
  const isStudentIdQr = parsedQr?.type === 'Student' || parsedQr?.type === 'STUDENT_ID_CARD'
  if (!parsedQr || !isStudentIdQr || !rollNumber) {
    return { error: { status: 400, message: 'Invalid student ID QR code' } }
  }

  const student = await prisma.student.findUnique({
    where: { rollNumber },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          isActive: true,
          deletedAt: true
        }
      }
    }
  })

  if (!student || !student.user?.isActive || student.user.deletedAt) {
    return { error: { status: 404, message: 'Student was not found or is inactive' } }
  }

  // The card names a student record, not just a roll number: if the number has
  // since been given to someone else, the old card must not identify them.
  // Cards issued before this check carry no studentId; the app issues a new
  // one whenever the student opens their ID card.
  if (typeof parsedQr.studentId !== 'string' || parsedQr.studentId !== student.id) {
    return { error: { status: 400, message: 'This student ID QR code is out of date. Ask the student to reopen their ID card in the app.' } }
  }

  if (parsedQr.semester !== student.semester) {
    return { error: { status: 400, message: 'Student ID QR code is no longer valid for the current semester' } }
  }

  if ((parsedQr.section || '') !== (student.section || '')) {
    return { error: { status: 400, message: 'Student ID QR code is no longer valid for the current section' } }
  }

  return { student, parsedQr }
}

const getStudentByRollNumber = async (/** @type {string} */ rollNumber) => {
  const normalizedRollNumber = String(rollNumber || '').trim()
  if (!normalizedRollNumber) {
    return { error: { status: 400, message: 'Roll number is required' } }
  }

  const student = await prisma.student.findUnique({
    where: { rollNumber: normalizedRollNumber },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          isActive: true
        }
      }
    }
  })

  if (!student || !student.user?.isActive) {
    return { error: { status: 404, message: 'Student was not found or is inactive' } }
  }

  return { student }
}

module.exports = {
  getStudentByIdCardQr,
  getStudentByRollNumber
}
