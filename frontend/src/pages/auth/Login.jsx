import { useEffect, useState } from 'react'
import { ArrowRight, Building2, Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router'
import Alert from '../../components/Alert'
import AuthSplitLayout from '../../components/AuthSplitLayout'
import { useAuth } from '../../context/AuthContext'
import useForm from '../../hooks/useForm'
import api from '../../utils/api'
import { requestSignOut } from '../../utils/signOut'
import { getHomeRouteForUser } from '../../utils/auth'
import { getFriendlyErrorMessage, getRetryAfterSeconds } from '../../utils/errors'

const validateLogin = (values) => {
  const errors = {}

  if (!values.email.trim()) {
    errors.email = 'Email is required'
  } else if (!/\S+@\S+\.\S+/.test(values.email)) {
    errors.email = 'Enter a valid email address'
  }

  if (!values.password) {
    errors.password = 'Password is required'
  }

  if (values.captchaToken && !values.captchaAnswer.trim()) {
    errors.captchaAnswer = 'Complete the security check'
  }

  return errors
}

const Login = () => {
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [retryCountdown, setRetryCountdown] = useState(0)
  const [showPassword, setShowPassword] = useState(false)
  const [captchaChallenge, setCaptchaChallenge] = useState(null)
  const { login } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [logoutNotice, setLogoutNotice] = useState(location.state?.logoutNotice || '')
  const [logoutPending, setLogoutPending] = useState(Boolean(location.state?.logoutPending))
  const [retryingLogout, setRetryingLogout] = useState(false)

  // Logout opens this page before the server answers, then navigates here
  // again with the warning if it failed. The page is already mounted by then,
  // so pick up the new navigation state instead of only the first one.
  const stateNotice = location.state?.logoutNotice
  const statePending = Boolean(location.state?.logoutPending)
  useEffect(() => {
    if (stateNotice) {
      setLogoutNotice(stateNotice)
      setLogoutPending(statePending)
    }
  }, [location.key, stateNotice, statePending])

  // The refresh cookie is still in this browser, so posting logout again
  // revokes it once the server is reachable.
  const retryLogout = async () => {
    setRetryingLogout(true)
    try {
      await requestSignOut()
      setLogoutPending(false)
      setLogoutNotice('You are signed out. The session has ended on the server.')
      navigate(location.pathname, { replace: true, state: null })
    } catch {
      setLogoutNotice('Sign-out is still not confirmed. Check your connection and try again.')
    } finally {
      setRetryingLogout(false)
    }
  }

  useEffect(() => {
    if (!logoutPending) return undefined
    const retryWhenOnline = () => { void retryLogout() }
    window.addEventListener('online', retryWhenOnline)
    return () => window.removeEventListener('online', retryWhenOnline)
    // retryLogout only reads values that change with logoutPending.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logoutPending])
  const { values, errors, handleChange, handleSubmit, setValues } = useForm({
    email: '',
    password: '',
    captchaToken: '',
    captchaAnswer: ''
  }, validateLogin)
  const features = [
    {
      icon: ShieldCheck,
      title: 'Secure academic access',
      description: 'Role-based dashboards stay focused for administrators, coordinators, instructors, and students.'
    },
    {
      icon: Building2,
      title: 'Cleaner daily workflow',
      description: 'Open notices, attendance, assignments, results, and routine planning from one academic workspace.'
    },
    {
      icon: KeyRound,
      title: 'Institution-first sign in',
      description: 'Your dashboard opens automatically based on your assigned role and account permissions.'
    }
  ]

  useEffect(() => {
    if (retryCountdown <= 0) {
      return undefined
    }

    const timeoutId = window.setTimeout(() => {
      setRetryCountdown((current) => Math.max(0, current - 1))
    }, 1000)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [retryCountdown])

  const handleLogin = async (formValues) => {
    if (loading || retryCountdown > 0) {
      return
    }

    setLoading(true)
    setError('')

    try {
      const loginPayload = {
        email: formValues.email,
        password: formValues.password,
        ...(formValues.captchaToken ? { captchaToken: formValues.captchaToken } : {}),
        ...(formValues.captchaAnswer.trim() ? { captchaAnswer: formValues.captchaAnswer.trim() } : {})
      }
      const res = await api.post('/auth/login', loginPayload)
      const { user } = res.data
      setCaptchaChallenge(null)
      setValues((current) => ({ ...current, captchaToken: '', captchaAnswer: '' }))
      login(user)
      navigate(getHomeRouteForUser(user))
    } catch (err) {
      if (err?.response?.status === 429) {
        setRetryCountdown(getRetryAfterSeconds(err, 60))
      }

      if (err?.response?.data?.requiresCaptcha && err?.response?.data?.captchaChallenge) {
        setCaptchaChallenge(err.response.data.captchaChallenge)
        setValues((current) => ({
          ...current,
          captchaToken: err.response.data.captchaChallenge.token,
          captchaAnswer: ''
        }))
      }

      setError(getFriendlyErrorMessage(err, 'Login failed. Please try again.'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthSplitLayout
      title="Sign in to the academic workspace without the clutter."
      subtitle="TriLearn brings routine planning, notices, attendance, assignments, and results into one focused system for administrators, instructors, coordinators, and students."
      formTitle="Welcome back"
      formSubtitle="Use your institutional credentials to continue into your workspace."
      features={features}
      contentWidthClassName="max-w-xl"
      cardClassName="rounded-[2rem]"
    >
      <div className="rounded-[1.4rem] border border-[var(--color-card-border)] bg-[var(--color-surface-muted)] px-4 py-4">
        <p className="text-sm font-medium text-[var(--color-page-text)]">Institution access only</p>
        <p className="mt-1 text-sm leading-6 text-[var(--color-text-muted)]">
          Your dashboard will open automatically based on your assigned role and account permissions.
        </p>
      </div>

      <div className="mt-6">
        <Alert type={logoutPending ? 'error' : 'info'} message={logoutNotice} />
        {logoutPending ? (
          <button
            type="button"
            onClick={retryLogout}
            disabled={retryingLogout}
            className="mb-4 inline-flex items-center gap-2 rounded-lg border border-[var(--color-card-border)] bg-[var(--color-card-surface)] px-4 py-2 text-sm font-medium text-[var(--color-heading)] hover:bg-[var(--color-surface-muted)] disabled:opacity-60"
          >
            {retryingLogout ? 'Signing out…' : 'Try sign-out again'}
          </button>
        ) : null}
        <Alert type="error" message={error} />
        {retryCountdown > 0 ? (
          <Alert
            type="info"
            message={`Login is temporarily rate-limited. Please wait ${retryCountdown} second${retryCountdown === 1 ? '' : 's'} before trying again.`}
          />
        ) : null}
      </div>

      <form onSubmit={handleSubmit(handleLogin)} className="mt-6 space-y-5">
        <div>
          <label htmlFor="login-email" className="ui-form-label">Email</label>
          <div className="relative">
            <Building2 className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-text-soft)]" />
            <input
              id="login-email"
              name="email"
              type="email"
              value={values.email}
              onChange={handleChange}
              placeholder="Enter your email"
              required
              className={`ui-form-input pl-11 ${errors.email ? 'ui-form-input-error' : ''}`}
            />
          </div>
          {errors.email && <p className="ui-form-helper-error" role="alert">{errors.email}</p>}
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between gap-3">
            <label htmlFor="login-password" className="ui-form-label mb-0">Password</label>
            <button
              type="button"
              onClick={() => navigate('/forgot-password')}
              className="text-xs font-medium text-primary transition hover:text-primary"
            >
              Forgot password?
            </button>
          </div>
          <div className="relative">
            <KeyRound className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-text-soft)]" />
            <input
              id="login-password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              value={values.password}
              onChange={handleChange}
              placeholder="Enter your password"
              required
              className={`ui-form-input px-11 ${errors.password ? 'ui-form-input-error' : ''}`}
            />
            <button
              type="button"
              onClick={() => setShowPassword((current) => !current)}
              className="absolute right-3 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-xl text-[var(--color-text-soft)] transition hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-text-muted)]"
              aria-label={showPassword ? 'Hide password' : 'Show password'}
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          {errors.password && <p className="ui-form-helper-error" role="alert">{errors.password}</p>}
        </div>

        {captchaChallenge ? (
          <div>
            <label htmlFor="login-captcha-answer" className="ui-form-label">Security check</label>
            <p className="mb-2 text-sm text-[var(--color-text-muted)]">
              Too many failed sign-in attempts. {captchaChallenge.prompt}
            </p>
            <input
              id="login-captcha-answer"
              name="captchaAnswer"
              type="text"
              value={values.captchaAnswer}
              onChange={handleChange}
              placeholder="Enter the answer"
              required
              className={`ui-form-input ${errors.captchaAnswer ? 'ui-form-input-error' : ''}`}
            />
            {errors.captchaAnswer && <p className="ui-form-helper-error" role="alert">{errors.captchaAnswer}</p>}
          </div>
        ) : null}

        <button
          type="submit"
          disabled={loading || retryCountdown > 0}
          className="ui-auth-primary-button"
          aria-live="polite"
        >
          {loading ? <span className="ui-auth-spinner" aria-hidden="true" /> : <ArrowRight className="h-4 w-4" />}
          <span>
            {loading
              ? 'Signing you in...'
              : retryCountdown > 0
                ? `Try again in ${retryCountdown}s`
                : 'Login to TriLearn'}
          </span>
        </button>
      </form>
    </AuthSplitLayout>
  )
}

export default Login
