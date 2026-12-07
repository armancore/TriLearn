import api from './api'

const PAGE_SIZE = 100

/**
 * Loads every page of a paginated list, so nothing falls behind the first
 * page: a list sorted by deadline would otherwise hide new items once older
 * ones fill it. It reads until the server's total is reached, or a page comes
 * back short or empty; there is no page cap, which would drop the last items
 * of a long list without a word.
 * @param {string} url
 * @param {string} key the response field holding the items
 * @param {{ signal?: AbortSignal, params?: Record<string, unknown> }} [options]
 */
export const fetchAllPages = async (url, key, { signal, params = {} } = {}) => {
  const items = []
  for (let page = 1; ; page += 1) {
    const response = await api.get(url, { signal, params: { ...params, page, limit: PAGE_SIZE } })
    const pageItems = response.data?.[key] || []
    items.push(...pageItems)
    const total = Number(response.data?.total)
    if (pageItems.length < PAGE_SIZE || (Number.isFinite(total) && items.length >= total)) return items
  }
}
