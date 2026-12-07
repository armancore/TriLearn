import { api } from '@/src/services/api';

const PAGE_SIZE = 100;
// A safety stop: no list here comes near this many pages.
const MAX_PAGES = 50;

/**
 * Loads every page of a paginated list. A screen that shows only the first
 * page hides items past it: a newer assignment behind older deadlines, or
 * the stored grade or attendance of a student past the hundredth record.
 */
export const fetchAllPages = async <T>(
  url: string,
  key: string,
  params: Record<string, unknown> = {},
): Promise<T[]> => {
  const items: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await api.get<Record<string, unknown>>(url, { params: { ...params, page, limit: PAGE_SIZE } });
    const pageItems = (response.data?.[key] as T[] | undefined) ?? [];
    items.push(...pageItems);
    const total = Number(response.data?.total);
    if (pageItems.length === 0 || !Number.isFinite(total) || items.length >= total) break;
  }
  return items;
};
