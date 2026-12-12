import { parseTeraboxShare } from '~/utils/teraboxShare'

interface SavedShare {
  url: string
  title: string
  savedAt: number
  bookmarked: boolean
}

const HISTORY_KEY = 'rj-terabox:history:v1'

export function useTeraboxHistory() {
  const history = ref<SavedShare[]>([])

  function persist(items: SavedShare[]) {
    const pinned = items.filter(item => item.bookmarked).slice(0, 10)
    const recent = items.filter(item => !item.bookmarked).slice(0, 10)
    history.value = [...pinned, ...recent]
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history.value))
    } catch {
      // Private browsing may disable storage.
    }
  }

  onMounted(() => {
    try {
      const items: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]')
      if (!Array.isArray(items)) return
      const valid: SavedShare[] = []
      for (const item of items.slice(0, 20)) {
        const url = parseTeraboxShare(item?.url)?.url
        if (!url || typeof item.title !== 'string' || !Number.isFinite(item.savedAt)) continue
        if (valid.some(entry => entry.url === url)) continue
        valid.push({ url, title: item.title, savedAt: item.savedAt, bookmarked: item.bookmarked === true })
      }
      persist(valid)
    } catch {
      history.value = []
    }
  })

  function recordHistory(input: string, title: string) {
    const url = parseTeraboxShare(input)?.url
    if (!url) return
    const bookmarked = history.value.some(item => item.url === url && item.bookmarked)
    persist([{ url, title, savedAt: Date.now(), bookmarked }, ...history.value.filter(item => item.url !== url)])
  }

  function toggleBookmark(url: string, title?: string) {
    if (title && !history.value.some(entry => entry.url === url)) recordHistory(url, title)
    const item = history.value.find(entry => entry.url === url)
    if (item) persist([{ ...item, bookmarked: !item.bookmarked }, ...history.value.filter(entry => entry !== item)])
  }

  function clearHistory() {
    persist(history.value.filter(item => item.bookmarked))
  }

  return { history, recordHistory, toggleBookmark, clearHistory }
}
