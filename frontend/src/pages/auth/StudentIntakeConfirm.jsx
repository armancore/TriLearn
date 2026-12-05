import { useMemo, useState } from 'react'
import { CheckCircle2, MailCheck, ShieldCheck, Sparkles } from 'lucide-react'
import { useNavigate, useSearchParams } from 'react-router'
import Alert from '../../components/Alert'
import AuthSplitLayout from '../../components/AuthSplitLayout'
import api from '../../utils/api'
import { getFriendlyErrorMessage } from '../../utils/errors'

const features = [
  {
    icon: MailCheck,
    title: 'Confirmed from your inbox',
    description: 'Changes to a reviewed application apply only after the owner of its email confirms them.'
  },
  {
    icon: ShieldCheck,
    title: 'Nothing changes until you confirm',
    description: 'If you did not submit new details, close this page and your application stays as it is.'
  },
  {
    icon: Sparkles,
    title: 'Reviewed again',
    description: 'Once confirmed, the admissions team reviews your updated application.'
  }
]

// Applying the changes needs a click, so an email scanner that opens the link
// cannot confirm them on the applicant's behalf.
const StudentIntakeConfirm = () => {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const token = useMemo(() => searchParams.get('token') || '', [searchParams])
  const [error, setError] = useState(token ? '' : 'This confirmation link is invalid.')
  const [success, setSuccess] = useState('')
  const [loading, setLoading] = useState(false)

  const confirm = async () => {
    setLoading(true)
    setError('')
    try {
      const response = await api.post('/auth/student-intake/confirm', { token })
      setSuccess(response.data.message || 'Your application has been updated.')
    } catch (requestError) {
      setError(getFriendlyErrorMessage(requestError, 'Unable to confirm these changes.'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthSplitLayout
      title="Confirm your application changes."
      subtitle="New details were submitted for your TriLearn application."
      formTitle="Confirm changes"
      formSubtitle="Apply the details submitted with the student application form."
      features={features}
      footer={(
        <button
          type="button"
          onClick={() => navigate('/')}
          className="font-medium text-[var(--color-text-muted)] transition hover:text-[var(--color-heading)]"
        >
          Back to home
        </button>
      )}
    >
      <Alert type="success" message={success} />
      <Alert type="error" message={error} />

      {!success && token ? (
        <button
          type="button"
          onClick={confirm}
          disabled={loading}
          className="ui-auth-primary-button"
        >
          {loading ? <span className="ui-auth-spinner" aria-hidden="true" /> : <CheckCircle2 className="h-4 w-4" />}
          <span>{loading ? 'Confirming...' : 'Confirm the new details'}</span>
        </button>
      ) : null}
    </AuthSplitLayout>
  )
}

export default StudentIntakeConfirm
