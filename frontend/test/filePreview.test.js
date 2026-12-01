import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const apiClient = {
  get: vi.fn(),
  post: vi.fn(),
  interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } }
}

vi.mock('axios', () => ({
  default: { create: vi.fn(() => apiClient) }
}))

describe('loadFilePreview', () => {
  let openSpy
  let fetchSpy

  beforeEach(() => {
    apiClient.get.mockReset()
    openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('external files must not be fetched') })
    window.URL.createObjectURL = vi.fn(() => 'blob:preview')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opens external material on its own origin without fetching it into a blob', async () => {
    const { loadFilePreview } = await import('../src/utils/api')

    const preview = await loadFilePreview('https://cdn.example.com/notes.html')

    expect(preview).toBeNull()
    expect(openSpy).toHaveBeenCalledWith('https://cdn.example.com/notes.html', '_blank', 'noopener,noreferrer')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(window.URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('refuses to preview a protected upload that is not really a PDF', async () => {
    const { loadFilePreview, API_ORIGIN } = await import('../src/utils/api')
    apiClient.get.mockResolvedValue({ data: new Blob(['<script>alert(1)</script>'], { type: 'application/pdf' }) })

    await expect(loadFilePreview(`${API_ORIGIN}/uploads/fake.pdf`)).rejects.toThrow(/Only PDF/)
    expect(window.URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('previews a protected PDF as a PDF-typed blob', async () => {
    const { loadFilePreview, API_ORIGIN } = await import('../src/utils/api')
    apiClient.get.mockResolvedValue({ data: new Blob(['%PDF-1.7 body'], { type: 'text/html' }) })

    const preview = await loadFilePreview(`${API_ORIGIN}/uploads/real.pdf`)

    expect(preview).toEqual({ objectUrl: 'blob:preview' })
    expect(window.URL.createObjectURL.mock.calls[0][0].type).toBe('application/pdf')
  })
})
