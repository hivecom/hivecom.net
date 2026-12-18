import type { Tables, TablesInsert } from '@/types/database.overrides'
import type { Database } from '@/types/database.types'
import { useRsvpBus } from '@/composables/useRsvpBus'
import { planSeriesFork } from '@/lib/utils/rrule'

/**
 * The host starts out attending their own event. Recurring events get a
 * series-scoped row so the host counts for every occurrence.
 *
 * The event is already saved by now, so a failure only gets logged. A missing
 * RSVP is one click to fix. RLS refuses the insert when the event's date is in
 * the past.
 */
export async function rsvpEventOrganizer(eventId: number, userId: string, isRecurring: boolean): Promise<void> {
  const supabase = useSupabaseClient()

  const { error } = await supabase.from('event_rsvps').insert({
    event_id: eventId,
    user_id: userId,
    rsvp: 'yes',
    scope: isRecurring ? 'series' : 'occurrence',
    created_by: userId,
  })

  if (error) {
    console.error('Failed to RSVP the event organizer:', error)
    return
  }

  // Cached RSVP maps (home dashboard, RSVP buttons) only refresh off the bus.
  useRsvpBus().dispatch({ eventId, newStatus: 'yes' })
}

/**
 * Saves an edit to a recurring event that has already run. The existing series
 * ends at its last past occurrence, keeping its history and RSVPs, and `edited`
 * continues as a new one.
 *
 * Both writes go through the fork_event RPC. Done as two requests, a failed
 * insert left the old series capped with nothing to replace it.
 */
export async function forkEventSeries(
  event: Pick<Tables<'events'>, 'id' | 'date' | 'recurrence_rule' | 'excluded_dates'>,
  edited: TablesInsert<'events'>,
  userId: string | null,
): Promise<void> {
  const supabase = useSupabaseClient<Database>()

  const plan = planSeriesFork(event, {
    date: edited.date,
    recurrence_rule: edited.recurrence_rule ?? null,
    excluded_dates: edited.excluded_dates,
  })

  if (plan == null)
    throw new Error('This series has nothing to split: it has not run yet or has already ended.')

  const { data: forkedId, error } = await supabase.rpc('fork_event', {
    p_event_id: event.id,
    p_until: plan.until.toISOString(),
    p_new_event: { ...edited, date: plan.start.toISOString() },
  })

  if (error)
    throw error

  // Same default as a fresh create: the organizer attends the new series.
  if (userId != null)
    await rsvpEventOrganizer(forkedId, userId, edited.recurrence_rule != null)
}
