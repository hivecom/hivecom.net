import type { MaybeRefOrGetter } from 'vue'
import type { Database } from '@/types/database.types'
import { useCache } from '@/composables/useCache'
import { useRsvpBus } from '@/composables/useRsvpBus'
import { CACHE_NAMESPACES } from '@/lib/cache/namespaces'

// Module-level so every card on a page shares one cache entry per event and
// one in-flight request, instead of each card querying for itself.
const _attendeeCache = useCache(CACHE_NAMESPACES.rsvps)

type Supabase = ReturnType<typeof useSupabaseClient<Database>>

// Signed-out visitors get the number and no ids.
interface Attendance { userIds: string[], count: number }

function cacheKey(eventId: number): string {
  return `rsvp:attendees:${eventId}`
}

// Guests cache under their own key. A member entry holds user ids, and
// localStorage outlives a sign-out.
function guestCacheKey(eventId: number): string {
  return `rsvp:attendee-count:${eventId}`
}

// Ids requested during the current tick, waiting to go out as one query.
const _queue = new Map<number, Array<(attendance: Attendance) => void>>()
let _flushing = false

async function enqueue(supabase: Supabase, eventId: number, signedIn: boolean): Promise<Attendance> {
  return new Promise((resolve) => {
    const waiters = _queue.get(eventId)
    if (waiters != null) {
      waiters.push(resolve)
      return
    }

    _queue.set(eventId, [resolve])

    // A list renders all its cards in the same tick, so batching here turns
    // twenty queries into one.
    if (!_flushing) {
      _flushing = true
      queueMicrotask(() => void flush(supabase, signedIn))
    }
  })
}

async function fetchAttendees(supabase: Supabase, eventIds: number[]): Promise<Map<number, Attendance> | null> {
  const { data, error } = await supabase
    .from('event_rsvps')
    .select('event_id, user_id')
    .eq('rsvp', 'yes')
    .in('event_id', eventIds)

  if (error) {
    console.error('Failed to fetch event attendees:', error)
    return null
  }

  // Deduplicate: an event can carry both a series and an occurrence row for
  // the same person.
  const idsByEvent = new Map<number, Set<string>>()
  for (const row of data) {
    const set = idsByEvent.get(row.event_id) ?? new Set<string>()
    set.add(row.user_id)
    idsByEvent.set(row.event_id, set)
  }

  const byEvent = new Map<number, Attendance>()
  for (const [eventId, ids] of idsByEvent)
    byEvent.set(eventId, { userIds: [...ids], count: ids.size })

  return byEvent
}

// Signed-out visitors can't read event_rsvps. The RPC counts for them and
// applies the same per-person deduplication.
async function fetchCounts(supabase: Supabase, eventIds: number[]): Promise<Map<number, Attendance> | null> {
  const { data, error } = await supabase.rpc('get_event_rsvp_counts', { p_event_ids: eventIds })

  if (error) {
    console.error('Failed to fetch event attendee counts:', error)
    return null
  }

  return new Map(data.map(row => [row.event_id, { userIds: [], count: row.attendees }]))
}

async function flush(supabase: Supabase, signedIn: boolean): Promise<void> {
  const batch = new Map(_queue)
  _queue.clear()
  _flushing = false

  const ids = [...batch.keys()]
  const byEvent = signedIn ? await fetchAttendees(supabase, ids) : await fetchCounts(supabase, ids)

  for (const [eventId, waiters] of batch) {
    const resolved = byEvent?.get(eventId) ?? { userIds: [], count: 0 }

    // An event nobody answered still caches, otherwise every render re-queries
    // to learn the same nothing.
    if (byEvent != null) {
      if (signedIn)
        _attendeeCache.set(cacheKey(eventId), resolved.userIds)
      else
        _attendeeCache.set(guestCacheKey(eventId), resolved.count)
    }

    waiters.forEach(resolve => resolve(resolved))
  }
}

/**
 * Who is attending an event, for the avatar cluster on event cards. Signed-out
 * visitors get `count` and an empty `userIds`.
 *
 * Reads from cache synchronously so a revisit paints with the faces already in
 * place, and batches the misses across every card rendering in the same tick.
 * Refreshes when anything announces an RSVP write for this event.
 */
export function useDataEventAttendees(eventSource: MaybeRefOrGetter<number | null | undefined>) {
  const supabase = useSupabaseClient<Database>()

  const user = useSupabaseUser()
  const signedIn = computed(() => user.value != null)

  const userIds = ref<string[]>([])
  const guestCount = ref(0)
  const count = computed(() => signedIn.value ? userIds.value.length : guestCount.value)
  const loading = ref(false)

  function primeFromCache(eventId: number): boolean {
    if (!signedIn.value) {
      const cachedCount = _attendeeCache.get<number>(guestCacheKey(eventId))
      if (cachedCount === null)
        return false

      userIds.value = []
      guestCount.value = cachedCount

      return true
    }

    const cached = _attendeeCache.get<string[]>(cacheKey(eventId))
    if (cached === null)
      return false

    userIds.value = cached

    return true
  }

  async function fetch(force = false): Promise<void> {
    const eventId = toValue(eventSource)
    if (eventId == null)
      return

    if (force)
      _attendeeCache.delete(signedIn.value ? cacheKey(eventId) : guestCacheKey(eventId))
    else if (primeFromCache(eventId))
      return

    loading.value = true

    const attendance = await enqueue(supabase, eventId, signedIn.value)
    userIds.value = attendance.userIds
    guestCount.value = attendance.count

    loading.value = false
  }

  // Prime before the first paint so a warm cache never flashes a skeleton.
  const _initialId = toValue(eventSource)
  if (_initialId != null)
    primeFromCache(_initialId)

  onBeforeMount(() => {
    void fetch()
  })

  // Signing in or out changes what the caller may see, not just which event.
  watch([() => toValue(eventSource), signedIn], () => {
    void fetch()
  })

  useRsvpBus().onRsvpUpdated(({ eventId: updatedId }) => {
    if (updatedId === toValue(eventSource))
      void fetch(true)
  })

  return { userIds, count, loading }
}
