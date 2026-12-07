import { describe, expect, it, jest } from '@jest/globals';

import { fetchAllPages } from '@/src/utils/fetchAllPages';

const mockGet = jest.fn<(url: string, config: { params: Record<string, unknown> }) => Promise<{ data: Record<string, unknown> }>>();
jest.mock('@/src/services/api', () => ({ api: { get: (url: string, config: { params: Record<string, unknown> }) => mockGet(url, config) } }));

describe('fetchAllPages', () => {
  it('reads every page until the total is reached, keeping the filters', async () => {
    const records = Array.from({ length: 230 }, (_, index) => ({ id: index }));
    mockGet.mockImplementation(async (_url, { params }) => {
      const page = Number(params.page);
      return { data: { total: records.length, attendance: records.slice((page - 1) * 100, page * 100) } };
    });

    const all = await fetchAllPages<{ id: number }>('/attendance/subject/s1', 'attendance', { date: '2026-12-07' });

    expect(all).toHaveLength(230);
    expect(mockGet).toHaveBeenCalledTimes(3);
    expect(mockGet.mock.calls[2][1].params).toEqual({ date: '2026-12-07', page: 3, limit: 100 });
  });

  it('reads past 5,000 records without dropping the last one', async () => {
    mockGet.mockReset();
    const records = Array.from({ length: 5001 }, (_, index) => ({ id: index }));
    mockGet.mockImplementation(async (_url, { params }) => {
      const page = Number(params.page);
      return { data: { total: records.length, marks: records.slice((page - 1) * 100, page * 100) } };
    });

    const all = await fetchAllPages<{ id: number }>('/marks', 'marks');

    expect(all).toHaveLength(5001);
    expect(all[5000]).toEqual({ id: 5000 });
  });
});
