import type { Database } from '@/types/database.types'
import { ref } from 'vue'
import { useCache } from '@/composables/useCache'
import { CACHE_NAMESPACES } from '@/lib/cache/namespaces'
import { messageFromError } from '@/lib/utils/common'

const CACHE_KEY = 'supporters:ids'
const CACHE_TTL = 5 * 60 * 1000

// Module-level cache instance for external invalidation.
const _supportersCache = useCache(CACHE_NAMESPACES.community)

export function invalidateSupportersCache(): void {
  _supportersCache.delete(CACHE_KEY)
}

export function useDataSupporters() {
  const cache = useCache(CACHE_NAMESPACES.community)
  const supabase = useSupabaseClient<Database>()

  // Pre-populate synchronously from cache to avoid loading flash on warm nav.
  const _initialCached = cache.getInitial<string[]>(CACHE_KEY)
  const supporterIds = ref<string[]>(_initialCached ?? [])
  const loading = ref(_initialCached === null)
  const error = ref<string | null>(null)

  async function fetch(force = false): Promise<void> {
    if (!force) {
      const cached = cache.get<string[]>(CACHE_KEY)
      if (cached !== null) {
        supporterIds.value = cached
        loading.value = false
        return
      }
    }

    loading.value = true
    error.value = null

    try {
      const { data, error: fetchError } = await supabase
        .from('profiles')
        .select('id')
        .or('supporter_lifetime.eq.true,supporter_patreon.eq.true')
        .eq('banned', false)
        .order('created_at', { ascending: true })

      if (fetchError)
        throw fetchError

      const ids = (data ?? []).map(r => r.id)
      supporterIds.value = ids
      cache.set(CACHE_KEY, ids, CACHE_TTL)
    }
    catch (err) {
      error.value = messageFromError(err, 'Failed to load supporters')
    }
    finally {
      loading.value = false
    }
  }

  function invalidate(): void {
    cache.delete(CACHE_KEY)
  }

  async function refresh(): Promise<void> {
    await fetch(true)
  }

  onMounted(() => {
    void fetch()
  })

  return {
    supporterIds,
    loading,
    error,
    refresh,
    invalidate,
  }
}
