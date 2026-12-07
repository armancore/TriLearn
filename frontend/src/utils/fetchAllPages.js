import api from './api'

const PAGE_SIZE = 100
// A safety stop: no list a student sees comes near this many pages.
const MAX_PAGES = 50

/**
 * Loads every page of a paginated list, so nothing falls behind the first
 * page: a list sorted by deadline would otherwise hide new items once older
 * ones fill it.
 * @param {string} url
 * @param {string} key the response field holding the items
 * @param {{ signal?: AbortSignal, params?: Record<string, unknown> }} [options]
 */
export const fetchAllPages = async (url, key, { signal, params = {} } = {}) => {
  const items = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await api.get(url, { signal, params: { ...params, page, limit: PAGE_SIZE } })
    const pageItems = response.data?.[key] || []
    items.push(...pageItems)
    const total = Number(response.data?.total)
    if (!pageItems.length || !Number.isFinite(total) || items.length >= total) break
  }
  return items
}
