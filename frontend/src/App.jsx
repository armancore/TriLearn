import { BrowserRouter, Routes, Route, Navigate } from 'react-router'
import { AuthProvider, useAuth } from './context/AuthContext'
import { ReferenceDataProvider } from './context/ReferenceDataContext'
import { ThemeProvider } from './context/ThemeContext'
import Login from './pages/auth/Login'
import ForgotPassword from './pages/auth/ForgotPassword'
import ResetPassword from './pages/auth/ResetPassword'
import ChangePassword from './pages/auth/ChangePassword'
import StudentIntakeForm from './pages/auth/StudentIntakeForm'
import StudentIntakeConfirm from './pages/auth/StudentIntakeConfirm'
import VerifyEmail from './pages/auth/VerifyEmail'
import HomePage from './pages/shared/HomePage'

// Admin pages
import AdminDashboard from './pages/admin/Dashboard'
import CoordinatorDashboard from './pages/coordinator/Dashboard'
import Users from './pages/admin/Users'
import Students from './pages/admin/Students'
import StudentApplications from './pages/admin/StudentApplications'
import Departments from './pages/admin/Departments'
import Subjects from './pages/admin/Subjects'
import Notices from './pages/admin/Notices'
import AdminRoutine from './pages/admin/Routine'
import RoutineViewer from './pages/admin/RoutineViewer'
import StudentQrSettings from './pages/admin/StudentQrSettings'
import GateDashboard from './pages/gate/Dashboard'

// Instructor pages
import InstructorDashboard from './pages/instructor/Dashboard'
import InstructorSubjects from './pages/instructor/Subjects'
import Attendance from './pages/instructor/Attendance'
import Assignments from './pages/instructor/Assignments'
import InstructorTasks from './pages/instructor/Tasks'
import Marks from './pages/instructor/Marks'
import InstructorNotices from './pages/instructor/Notices'
import InstructorMaterials from './pages/instructor/Materials'
import InstructorRoutine from './pages/instructor/Routine'
import InstructorRequests from './pages/instructor/Requests'
import InstructorStudentStats from './pages/instructor/StudentStats'

// Student pages
import StudentDashboard from './pages/student/Dashboard'
import StudentSubjects from './pages/student/Subjects'
import StudentAttendance from './pages/student/Attendance'
import StudentTickets from './pages/student/Tickets'
import StudentAssignments from './pages/student/Assignments'
import StudentTasks from './pages/student/Tasks'
import StudentMarks from './pages/student/Marks'
import StudentNotices from './pages/student/Notices'
import StudentMaterials from './pages/student/Materials'
import StudentRoutine from './pages/student/Routine'
import StudentIdCard from './pages/student/IdCard'
import StudentLearnings from './pages/Learnings'
import ProfilePage from './pages/shared/ProfilePage'
import StudentProfile from './pages/shared/StudentProfile'
import NotFound from './pages/shared/NotFound'
import { getHomeRouteForUser } from './utils/auth'
import { ROLES } from './constants/roles'
import LoadingSkeleton from './components/LoadingSkeleton'
import { ToastProvider } from './components/Toast'
import ErrorBoundary from './components/ErrorBoundary'
import ProtectedRoute from './components/ProtectedRoute'

const withRouteBoundary = (element) => <ErrorBoundary>{element}</ErrorBoundary>

const AppRoutes = () => {
  const { user, loading } = useAuth()
  const homeRoute = getHomeRouteForUser(user)

  if (loading) {
    return (
      <div className="min-h-screen px-4 py-10">
        <div className="mx-auto max-w-5xl">
          <LoadingSkeleton rows={4} itemClassName="h-24" />
        </div>
      </div>
    )
  }

  return (
    <Routes>
      <Route path="/" element={user ? <Navigate to={homeRoute} /> : withRouteBoundary(<HomePage />)} />
      <Route path="/login" element={!user ? withRouteBoundary(<Login />) : <Navigate to={homeRoute} />} />
      <Route path="/student-intake" element={withRouteBoundary(<StudentIntakeForm />)} />
      <Route path="/student-intake/confirm" element={withRouteBoundary(<StudentIntakeConfirm />)} />
      <Route path="/forgot-password" element={!user ? withRouteBoundary(<ForgotPassword />) : <Navigate to={homeRoute} />} />
      <Route path="/reset-password" element={!user ? withRouteBoundary(<ResetPassword />) : <Navigate to={homeRoute} />} />
      <Route path="/verify-email" element={withRouteBoundary(<VerifyEmail />)} />
      <Route path="/change-password" element={<ProtectedRoute><ChangePassword /></ProtectedRoute>} />

      {/* Admin Routes */}
      <Route path="/admin" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN]}><AdminDashboard /></ProtectedRoute>} />
      <Route path="/admin/users" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}><Users /></ProtectedRoute>} />
      <Route path="/admin/students" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN]}><Students /></ProtectedRoute>} />
      <Route
        path="/admin/students/:studentId/profile"
        element={
          <ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}>
            <StudentProfile />
          </ProtectedRoute>
        }
      />
      <Route path="/admin/applications" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}><StudentApplications /></ProtectedRoute>} />
      <Route path="/admin/departments" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}><Departments /></ProtectedRoute>} />
      <Route path="/admin/subjects" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}><Subjects /></ProtectedRoute>} />
      <Route path="/admin/assignments" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN]}><Assignments /></ProtectedRoute>} />
      <Route path="/admin/marks" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN]}><Marks /></ProtectedRoute>} />
      <Route path="/admin/notices" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}><Notices /></ProtectedRoute>} />
      <Route path="/admin/routine" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}><AdminRoutine /></ProtectedRoute>} />
      <Route path="/admin/routine/view" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}><RoutineViewer /></ProtectedRoute>} />
      <Route path="/admin/student-qr" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN, ROLES.COORDINATOR]}><StudentQrSettings /></ProtectedRoute>} />

      {/* Coordinator Routes */}
      <Route path="/coordinator" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><CoordinatorDashboard /></ProtectedRoute>} />
      <Route path="/coordinator/users" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><Users /></ProtectedRoute>} />
      <Route path="/coordinator/students" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><Students /></ProtectedRoute>} />
      <Route
        path="/coordinator/students/:studentId/profile"
        element={
          <ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}>
            <StudentProfile />
          </ProtectedRoute>
        }
      />
      <Route path="/coordinator/applications" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><StudentApplications /></ProtectedRoute>} />
      <Route path="/coordinator/departments" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><Departments /></ProtectedRoute>} />
      <Route path="/coordinator/subjects" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><Subjects /></ProtectedRoute>} />
      <Route path="/coordinator/notices" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><Notices /></ProtectedRoute>} />
      <Route path="/coordinator/routine" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><AdminRoutine /></ProtectedRoute>} />
      <Route path="/coordinator/routine/view" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><RoutineViewer /></ProtectedRoute>} />
      <Route path="/coordinator/student-qr" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><StudentQrSettings /></ProtectedRoute>} />
      <Route path="/coordinator/attendance" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><Attendance /></ProtectedRoute>} />
      <Route path="/coordinator/assignments" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><Assignments /></ProtectedRoute>} />
      <Route path="/coordinator/marks" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><Marks /></ProtectedRoute>} />
      <Route path="/coordinator/materials" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><InstructorMaterials /></ProtectedRoute>} />
      <Route path="/coordinator/requests" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><InstructorRequests /></ProtectedRoute>} />
      <Route path="/coordinator/profile" element={<ProtectedRoute allowedRoles={[ROLES.COORDINATOR]}><ProfilePage /></ProtectedRoute>} />

      {/* Gatekeeper Routes */}
      <Route path="/gatekeeper" element={<ProtectedRoute allowedRoles={[ROLES.GATEKEEPER]}><GateDashboard /></ProtectedRoute>} />
      <Route path="/gate" element={<ProtectedRoute allowedRoles={[ROLES.GATEKEEPER]}><GateDashboard /></ProtectedRoute>} />

      {/* Instructor Routes */}
      <Route path="/instructor" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><InstructorDashboard /></ProtectedRoute>} />
      <Route path="/instructor/subjects" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><InstructorSubjects /></ProtectedRoute>} />
      <Route path="/instructor/students" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><InstructorStudentStats /></ProtectedRoute>} />
      <Route path="/instructor/attendance" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><Attendance /></ProtectedRoute>} />
      <Route path="/instructor/assignments" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><Assignments /></ProtectedRoute>} />
      <Route path="/instructor/tasks" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><InstructorTasks /></ProtectedRoute>} />
      <Route path="/instructor/marks" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><Marks /></ProtectedRoute>} />
      <Route path="/instructor/notices" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><InstructorNotices /></ProtectedRoute>} />
      <Route path="/instructor/materials" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><InstructorMaterials /></ProtectedRoute>} />
      <Route path="/instructor/routine" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><InstructorRoutine /></ProtectedRoute>} />
      <Route path="/instructor/requests" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><InstructorRequests /></ProtectedRoute>} />
      <Route path="/instructor/profile" element={<ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}><ProfilePage /></ProtectedRoute>} />
      <Route
        path="/instructor/students/:studentId/profile"
        element={
          <ProtectedRoute allowedRoles={[ROLES.INSTRUCTOR]}>
            <StudentProfile />
          </ProtectedRoute>
        }
      />

      {/* Student Routes */}
      <Route path="/student" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentDashboard /></ProtectedRoute>} />
      <Route path="/student/profile" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><ProfilePage /></ProtectedRoute>} />
      <Route path="/student/id-card" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentIdCard /></ProtectedRoute>} />
      <Route path="/student/scan" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><Navigate to="/student/attendance?scan=1" replace /></ProtectedRoute>} />
      <Route path="/student/subjects" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentSubjects /></ProtectedRoute>} />
      <Route path="/student/attendance" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentAttendance /></ProtectedRoute>} />
      <Route path="/student/requests" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentTickets /></ProtectedRoute>} />
      <Route path="/student/tickets" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentTickets /></ProtectedRoute>} />
      <Route path="/student/assignments" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentAssignments /></ProtectedRoute>} />
      <Route path="/student/tasks" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentTasks /></ProtectedRoute>} />
      <Route path="/student/marks" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentMarks /></ProtectedRoute>} />
      <Route path="/student/notices" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentNotices /></ProtectedRoute>} />
      <Route path="/student/materials" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentMaterials /></ProtectedRoute>} />
      <Route path="/student/routine" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentRoutine /></ProtectedRoute>} />
      <Route path="/student/subjects/:subjectId/learnings" element={<ProtectedRoute allowedRoles={[ROLES.STUDENT]}><StudentLearnings /></ProtectedRoute>} />
      <Route path="/admin/profile" element={<ProtectedRoute allowedRoles={[ROLES.ADMIN]}><ProfilePage /></ProtectedRoute>} />
      
      <Route path="*" element={withRouteBoundary(<NotFound />)} />
    </Routes>
  )
}

const App = () => (
  <BrowserRouter>
    <ThemeProvider>
      <AuthProvider>
        <ReferenceDataProvider>
        <ToastProvider>
          <ErrorBoundary>
            <AppRoutes />
          </ErrorBoundary>
        </ToastProvider>
        </ReferenceDataProvider>
      </AuthProvider>
    </ThemeProvider>
  </BrowserRouter>
)

export default App
