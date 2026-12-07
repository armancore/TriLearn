import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import Attendance from '../src/pages/instructor/Attendance'

const getMock = vi.fn()
const postMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  default: {
    get: (...args) => getMock(...args),
    post: (...args) => postMock(...args)
  }
}))

let mockRole = 'INSTRUCTOR'
vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'inst-1', role: mockRole, name: 'Staff' } })
}))

vi.mock('../src/layouts/InstructorLayout', () => ({
  default: ({ children }) => <div>{children}</div>
}))

vi.mock('../src/layouts/CoordinatorLayout', () => ({
  default: ({ children }) => <div>{children}</div>
}))

vi.mock('../src/components/QrScanPanel', () => ({
  default: ({ onSubmit }) => <button type="button" onClick={() => onSubmit('student-qr')}>Scan test card</button>
}))

vi.mock('../src/utils/logger', () => ({
  default: { error: vi.fn() }
}))

const roster = [
  {
    id: 'student-1',
    name: 'Asha Student',
    rollNumber: 'BIT-001',
    email: 'asha@example.com',
    semester: 1,
    department: 'BIT',
    section: 'A',
    status: 'PRESENT'
  },
  {
    id: 'student-2',
    name: 'Bikram Student',
    rollNumber: 'BIT-002',
    email: 'bikram@example.com',
    semester: 1,
    department: 'BIT',
    section: 'A',
    status: 'PRESENT'
  }
]

const mockWorkspaceRequests = () => {
  getMock.mockImplementation((url) => {
    if (url === '/subjects') {
      return Promise.resolve({ data: { subjects: [{ id: 'sub-1', name: 'Math', code: 'MTH101', semester: 1 }] } })
    }

    if (url === '/attendance/subject/sub-1/roster') {
      return Promise.resolve({ data: { roster } })
    }

    if (url === '/attendance/subject/sub-1') {
      return Promise.resolve({ data: { attendance: [], summary: { total: 2, present: 2, absent: 0, late: 0 } } })
    }

    if (url === '/attendance/coordinator/department-report') {
      return Promise.resolve({ data: { students: [], records: [], monthLabel: 'December', totalStudents: 0, department: 'BIT', semester: 1, section: '', summary: { total: 0, present: 0, absent: 0, late: 0 } } })
    }

    return Promise.resolve({ data: {} })
  })
}

const renderAttendance = () => render(
  <MemoryRouter initialEntries={['/instructor/attendance?subject=sub-1&semester=1&section=A']}>
    <Attendance />
  </MemoryRouter>
)

describe('Attendance marking flow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRole = 'INSTRUCTOR'
    mockWorkspaceRequests()
    postMock.mockResolvedValue({ data: { message: 'Saved' } })
  })

  test('renders the student list for the selected subject', async () => {
    renderAttendance()

    expect(await screen.findByText('Asha Student')).toBeInTheDocument()
    expect(screen.getByText('Bikram Student')).toBeInTheDocument()
  })

  test('clicking Present or Absent updates local state', async () => {
    renderAttendance()

    const studentCard = (await screen.findByText('Asha Student')).closest('.border')
    fireEvent.click(within(studentCard).getByRole('button', { name: 'ABSENT' }))

    expect(within(studentCard).getByRole('button', { name: 'ABSENT' })).toHaveClass('status-absent')
  })

  test('submitting calls the attendance endpoint with the selected payload', async () => {
    renderAttendance()

    const studentCard = (await screen.findByText('Bikram Student')).closest('.border')
    fireEvent.click(within(studentCard).getByRole('button', { name: 'ABSENT' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save Attendance' }))

    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith('/attendance/manual', {
        subjectId: 'sub-1',
        attendanceDate: expect.any(String),
        semester: 1,
        section: 'A',
        attendanceList: [
          { studentId: 'student-1', status: 'PRESENT' },
          { studentId: 'student-2', status: 'ABSENT' }
        ]
      })
    })
  })

  test('displays an error message when the API save fails', async () => {
    postMock.mockRejectedValueOnce({ response: { data: { message: 'Unable to save attendance' } } })
    renderAttendance()

    await screen.findByText('Asha Student')
    fireEvent.click(screen.getByRole('button', { name: 'Save Attendance' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to save attendance')
  })

  test('Save waits for the class list of a newly chosen section', async () => {
    renderAttendance()
    await screen.findByText('Asha Student')
    expect(screen.getByRole('button', { name: 'Save Attendance' })).toBeEnabled()

    // Section B's list never arrives: section A's list stays on screen but
    // must not be saved as section B.
    getMock.mockImplementation((url, config) => (
      config?.params?.section === 'B' ? new Promise(() => {}) : Promise.resolve({ data: { subjects: [] } })
    ))
    fireEvent.change(screen.getByPlaceholderText('A / B / C'), { target: { value: 'B' } })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Attendance' })).toBeDisabled())
    expect(postMock).not.toHaveBeenCalled()
  })

  test('a coordinator scan sends the chosen subject and date', async () => {
    mockRole = 'COORDINATOR'
    render(
      <MemoryRouter initialEntries={['/coordinator/attendance']}>
        <Attendance />
      </MemoryRouter>
    )

    const subjectSelect = await screen.findByLabelText('Subject for ID card scans')
    await screen.findByRole('option', { name: 'Math - MTH101' })
    fireEvent.change(subjectSelect, { target: { value: 'sub-1' } })
    fireEvent.change(screen.getByLabelText('Attendance Date'), { target: { value: '2026-12-06' } })
    fireEvent.click(screen.getByRole('button', { name: 'Scan test card' }))

    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith('/attendance/scan-student-id', {
        qrData: 'student-qr',
        subjectId: 'sub-1',
        attendanceDate: '2026-12-06'
      })
    })
  })

  test('a coordinator scan without a subject is not sent', async () => {
    mockRole = 'COORDINATOR'
    render(
      <MemoryRouter initialEntries={['/coordinator/attendance']}>
        <Attendance />
      </MemoryRouter>
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Scan test card' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('select a subject')
    expect(postMock).not.toHaveBeenCalled()
  })
})
