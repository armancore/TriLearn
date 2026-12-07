import { beforeEach, describe, expect, it, vi } from 'vitest'

const get = vi.fn()
vi.mock('../src/utils/api', () => ({ default: { get: (...args) => get(...args) } }))

const { fetchAllPages } = await import('../src/utils/fetchAllPages')

describe('fetchAllPages', () => {
  beforeEach(() => { get.mockReset() })

  it('reads past 5,000 records without dropping the last one', async () => {
    const records = Array.from({ length: 5001 }, (_, index) => ({ id: index }))
    get.mockImplementation(async (_url, { params }) => ({
      data: { total: records.length, assignments: records.slice((params.page - 1) * 100, params.page * 100) }
    }))

    const all = await fetchAllPages('/assignments', 'assignments', { params: { status: 'open' } })

    expect(all).toHaveLength(5001)
    expect(all[5000]).toEqual({ id: 5000 })
    expect(get.mock.calls[0][1].params).toEqual({ status: 'open', page: 1, limit: 100 })
  })

  it('stops at a short page when the server gives no total', async () => {
    get.mockResolvedValueOnce({ data: { tasks: [{ id: 1 }] } })
    expect(await fetchAllPages('/tasks', 'tasks')).toEqual([{ id: 1 }])
    expect(get).toHaveBeenCalledTimes(1)
  })
})
