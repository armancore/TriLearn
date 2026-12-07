import { api } from '@/src/services/api';

const PAGE_SIZE = 100;

/**
 * Loads every page of a paginated list. A screen that shows only the first
 * page hides items past it: a newer assignment behind older deadlines, or
 * the stored grade or attendance of a student past the hundredth record. It
 * reads until the server's total is reached, or a page comes back short or
 * empty; there is no page cap, which would drop the last items of a long list
 * without a word.
 */
export const fetchAllPages = async <T>(
  url: string,
  key: string,
  params: Record<string, unknown> = {},
): Promise<T[]> => {
  const items: T[] = [];
  for (let page = 1; ; page += 1) {
    const response = await api.get<Record<string, unknown>>(url, { params: { ...params, page, limit: PAGE_SIZE } });
    const pageItems = (response.data?.[key] as T[] | undefined) ?? [];
    items.push(...pageItems);
    const total = Number(response.data?.total);
    if (pageItems.length < PAGE_SIZE || (Number.isFinite(total) && items.length >= total)) return items;
  }
};
