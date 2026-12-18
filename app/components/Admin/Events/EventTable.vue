<script setup lang="ts">
import type { Ref } from 'vue'
import type { Tables, TablesInsert, TablesUpdate } from '@/types/database.overrides'
import { Alert, Badge, Button, defineTable, DropdownItem, Flex, paginate, Pagination, pushToast, Table } from '@dolanske/vui'
import { watchDebounced } from '@vueuse/core'
import { computed, inject, onBeforeMount, ref, watch } from 'vue'
import AdminActions from '@/components/Admin/Shared/AdminActions.vue'
import TableSkeleton from '@/components/Admin/Shared/TableSkeleton.vue'
import CalendarButtons from '@/components/Events/CalendarButtons.vue'
import ConfirmModal from '@/components/Shared/ConfirmModal.vue'
import GameIcon from '@/components/Shared/GameIcon.vue'
import SelectedRowsActions from '@/components/Shared/SelectedRowsActions.vue'
import TableContainer from '@/components/Shared/TableContainer.vue'
import TimestampDate from '@/components/Shared/TimestampDate.vue'
import { invalidateEventsCache } from '@/composables/useDataEvents'
import { useDataGames } from '@/composables/useDataGames'
import { useDiscussionSubscriptionsCache } from '@/composables/useDiscussionSubscriptionsCache'
import { useTableActions } from '@/composables/useTableActions'
import { forkEventSeries, rsvpEventOrganizer } from '@/lib/events'
import { useBreakpoint } from '@/lib/mediaQuery'
import { messageFromError } from '@/lib/utils/common'
import { nextOccurrenceDate } from '@/lib/utils/rrule'
import EventDetails from './EventDetails.vue'
import EventFilters from './EventFilters.vue'
import EventForm from './EventForm.vue'

// ─── RPC return shape ─────────────────────────────────────────────────────────

interface RpcEvent {
  id: number
  title: string
  description: string
  note: string | null
  markdown: string | null
  date: string
  location: string | null
  link: string | null
  duration_minutes: number | null
  games: number[] | null
  google_event_id: string | null
  google_last_synced_at: string | null
  discord_event_id: string | null
  discord_last_synced_at: string | null
  created_at: string
  created_by: string | null
  modified_at: string | null
  modified_by: string | null
  total_count: number
  is_official: boolean
  recurrence_rule: string | null
  recurrence_parent_id: number | null
  recurrence_exception: boolean
  excluded_dates: string[]
  timezone: string
}

// ─── Signals & routing ────────────────────────────────────────────────────────

// Unused here, but declared so the parent's v-model binding still resolves.
const _refreshSignal = defineModel<number>('refreshSignal', { default: 0 })

type Event = Tables<'events'>

const supabase = useSupabaseClient()
const userId = useUserId()
const subscriptionsCache = useDiscussionSubscriptionsCache()
const route = useRoute()
const router = useRouter()

// ─── Permissions ──────────────────────────────────────────────────────────────

const { canManageResource, canCreate } = useTableActions('events')

// ─── Layout ───────────────────────────────────────────────────────────────────

const isBelowMedium = useBreakpoint('<m')

// ─── Games ─────────────────────────────────────────────────────────────────────

const { games, getByIds: getGamesByIds } = useDataGames()

// ─── State ────────────────────────────────────────────────────────────────────

const loading = ref(false)
const initialLoad = ref(true)
const errorMessage = ref('')
const items = ref<RpcEvent[]>([])

const search = ref('')

// ─── Pagination & sort ────────────────────────────────────────────────────────

const page = ref(1)
const adminTablePerPage = inject<Ref<number>>('adminTablePerPage', computed(() => 10))
const totalCount = ref(0)

const sortCol = ref('date')
const sortDir = ref<'asc' | 'desc'>('desc')

const paginationState = computed(() => paginate(totalCount.value, page.value, adminTablePerPage.value))
const shouldShowPagination = computed(() => totalCount.value > adminTablePerPage.value)

// ─── Detail / form state ──────────────────────────────────────────────────────

const selectedEvent = ref<Event | null>(null)
const showEventDetails = ref(false)
const showEventForm = ref(false)
const isEditMode = ref(false)
const saveLoading = ref(false)
const showBulkDeleteConfirm = ref(false)

// ─── Per-row action loading ───────────────────────────────────────────────────

const actionLoadingMap = ref<Record<number, Record<string, boolean>>>({})

function isActionLoading(id: number, action: string): boolean {
  return actionLoadingMap.value[id]?.[action] ?? false
}

function setActionLoading(id: number, action: string, value: boolean): void {
  actionLoadingMap.value[id] ??= {}
  actionLoadingMap.value[id][action] = value
}

// ─── VUI defineTable (for TableSelectionProvideSymbol context) ───────────────

const { rows, selectedRows, deselectAllRows } = defineTable(items, { pagination: { enabled: false }, select: true })

// ─── Sorting ─────────────────────────────────────────────────────────────────

const sortColMap: Record<string, string> = {
  Title: 'title',
  Date: 'date',
  Official: 'is_official',
  Recurrence: 'recurrence_rule',
}

function handleSort(label: string) {
  const col = sortColMap[label]
  if (!col)
    return

  if (sortCol.value === col) {
    sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  }
  else {
    sortCol.value = col
    sortDir.value = 'desc'
  }
  page.value = 1
}

function sortIcon(label: string): string {
  const col = sortColMap[label]
  if (!col || sortCol.value !== col)
    return 'ph:arrows-down-up'

  return sortDir.value === 'asc' ? 'ph:arrow-up' : 'ph:arrow-down'
}

// ─── Fetch ────────────────────────────────────────────────────────────────────

const isOfficialFilter = ref<boolean | null>(null)
const isRecurringFilter = ref<boolean | null>(null)
const gameFilter = ref<number[]>([])

// ─── Derived counts ───────────────────────────────────────────────────────────

const isFiltered = computed(() => search.value.trim() !== '' || isOfficialFilter.value !== null || isRecurringFilter.value !== null || gameFilter.value.length > 0)

const eventGames = computed(() => {
  const ids = new Set(items.value.flatMap(e => e.games ?? []))
  return games.value
    .filter(g => ids.has(g.id))
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
})

async function fetchEvents() {
  loading.value = true
  errorMessage.value = ''

  try {
    const { data, error } = await supabase.rpc('get_admin_events_paginated', {
      p_search: search.value,
      p_sort_col: sortCol.value,
      p_sort_dir: sortDir.value,
      p_limit: adminTablePerPage.value,
      p_offset: (page.value - 1) * adminTablePerPage.value,
      ...(isOfficialFilter.value !== null ? { p_is_official: isOfficialFilter.value } : {}),
      ...(isRecurringFilter.value === true ? { p_hide_recurring: true } : {}),
      ...(gameFilter.value.length > 0 ? { p_game_ids: gameFilter.value } : {}),
    } as Record<string, unknown>)

    if (error)
      throw error

    const fetched = (data ?? []) as RpcEvent[]
    items.value = fetched
    totalCount.value = fetched[0]?.total_count ?? 0
  }
  catch (err) {
    errorMessage.value = messageFromError(err, 'Failed to load events')
  }
  finally {
    initialLoad.value = false
    loading.value = false
  }
}

// ─── Pagination handler ───────────────────────────────────────────────────────

function setPage(n: number) {
  page.value = n
}

// ─── Helper functions ─────────────────────────────────────────────────────────

function getEventStatus(event: RpcEvent): { label: string, variant: 'accent' | 'success' | 'neutral' } {
  const now = new Date()

  if (event.recurrence_rule) {
    const next = nextOccurrenceDate(event as unknown as Parameters<typeof nextOccurrenceDate>[0])
    if (next) {
      const nextEnd = event.duration_minutes
        ? new Date(next.getTime() + event.duration_minutes * 60 * 1000)
        : next
      if (now >= next && now <= nextEnd)
        return { label: 'Ongoing', variant: 'success' }

      return { label: 'Recurring', variant: 'accent' }
    }

    // No future occurrences, so the series has ended.
    return { label: 'Past', variant: 'neutral' }
  }

  const eventStart = new Date(event.date)
  const eventEnd = event.duration_minutes
    ? new Date(eventStart.getTime() + event.duration_minutes * 60 * 1000)
    : eventStart

  if (now < eventStart)
    return { label: 'Upcoming', variant: 'accent' }
  if (now >= eventStart && now <= eventEnd)
    return { label: 'Ongoing', variant: 'success' }

  return { label: 'Past', variant: 'neutral' }
}

// ─── Selection / sheet actions ────────────────────────────────────────────────

function viewEventDetails(event: RpcEvent) {
  selectedEvent.value = event as unknown as Event
  showEventDetails.value = true
}

function openAddEventForm() {
  selectedEvent.value = null
  isEditMode.value = false
  showEventForm.value = true
}

function openEditEventForm(event: RpcEvent) {
  selectedEvent.value = event as unknown as Event
  isEditMode.value = true
  showEventForm.value = true
}

function handleEditFromDetails(event: Event) {
  openEditEventForm(event as unknown as RpcEvent)
  showEventDetails.value = false
}

// ─── Save / delete ────────────────────────────────────────────────────────────

async function handleEventSave(eventData: Partial<Event>) {
  saveLoading.value = true

  try {
    if (isEditMode.value && selectedEvent.value) {
      const updateData: TablesUpdate<'events'> = {
        ...eventData,
        modified_at: new Date().toISOString(),
        modified_by: userId.value ?? null,
      }
      const { error } = await supabase
        .from('events')
        .update(updateData)
        .eq('id', selectedEvent.value.id)
      if (error)
        throw error
    }
    else {
      await insertEvent(eventData)
    }

    showEventForm.value = false
    invalidateEventsCache()
    await fetchEvents()
  }
  catch (err: unknown) {
    // A toast keeps the form open with the edits in it. errorMessage is for
    // load failures: it replaces the whole table, form included.
    pushToast('Failed to save event', {
      description: messageFromError(err, 'Please try again.'),
    })
  }
  finally {
    saveLoading.value = false
  }
}

async function handleEventFork(eventData: Partial<Event>) {
  const { date } = eventData
  if (!selectedEvent.value || !date)
    return

  saveLoading.value = true

  try {
    await forkEventSeries(selectedEvent.value, { ...eventData, date }, userId.value ?? null)

    if (userId.value)
      subscriptionsCache.invalidateList(userId.value)

    showEventForm.value = false
    invalidateEventsCache()
    await fetchEvents()
  }
  catch (err: unknown) {
    pushToast('Failed to create the new series', {
      description: messageFromError(err, 'Please try again.'),
    })
  }
  finally {
    saveLoading.value = false
  }
}

async function insertEvent(eventData: Partial<Event>) {
  const createData: TablesInsert<'events'> = {
    ...eventData,
    title: eventData.title || '',
    description: eventData.description || '',
    date: eventData.date || '',
    is_official: eventData.is_official ?? false,
    created_by: userId.value ?? null,
    modified_by: userId.value ?? null,
    modified_at: new Date().toISOString(),
  }
  const { data, error } = await supabase
    .from('events')
    .insert(createData)
    .select('id')
    .single()
  if (error)
    throw error

  // The organizer attends by default.
  if (data && userId.value)
    await rsvpEventOrganizer(data.id, userId.value, createData.recurrence_rule != null)

  if (userId.value)
    subscriptionsCache.invalidateList(userId.value)
}

async function handleEventsDelete(eventIds: number[]) {
  if (eventIds.length === 0)
    return

  try {
    eventIds.forEach((eventId) => {
      setActionLoading(eventId, 'delete', true)
    })

    const { error } = await supabase
      .from('events')
      .delete()
      .in('id', eventIds)
    if (error)
      throw error

    showEventDetails.value = false
    showEventForm.value = false
    invalidateEventsCache()
    await fetchEvents()
  }
  catch (err: unknown) {
    pushToast(eventIds.length === 1 ? 'Failed to delete event' : 'Failed to delete events', {
      description: messageFromError(err, 'Please try again.'),
    })
  }
  finally {
    eventIds.forEach((eventId) => {
      setActionLoading(eventId, 'delete', false)
    })
  }
}

async function handleBulkDelete() {
  showBulkDeleteConfirm.value = false
  const ids = [...selectedRows.value].map(row => row.id)
  await handleEventsDelete(ids)
  deselectAllRows()
}

// ─── URL deep-link ────────────────────────────────────────────────────────────

watch(showEventDetails, (isOpen) => {
  if (isOpen && selectedEvent.value) {
    void router.replace({ query: { ...route.query, event: selectedEvent.value.id } })
    return
  }
  if (isOpen)
    return
  if (route.query.event == null)
    return

  const { event: _event, ...rest } = route.query
  void router.replace({ query: rest })
})

// ─── Watchers ────────────────────────────────────────────────────────────────

watchDebounced(search, () => {
  page.value = 1
  void fetchEvents()
}, { debounce: 300 })

watch(isOfficialFilter, () => {
  page.value = 1
  void fetchEvents()
})

watch(isRecurringFilter, () => {
  page.value = 1
  void fetchEvents()
})

watch(gameFilter, () => {
  page.value = 1
  void fetchEvents()
})

watch([sortCol, sortDir], () => {
  page.value = 1
  void fetchEvents()
})

watch(page, () => {
  void fetchEvents()
})

watch(adminTablePerPage, () => {
  if (page.value !== 1) {
    setPage(1)

    // page watch fires fetch
  }
  else {
    void fetchEvents()
  }
})

// ─── Lifecycle ────────────────────────────────────────────────────────────────

onBeforeMount(async () => {
  await fetchEvents()

  const eventId = route.query.event
  if (!eventId)
    return

  const id = Number.parseInt(String(eventId), 10)
  if (Number.isNaN(id))
    return

  const match = items.value.find(e => e.id === id)
  if (match)
    viewEventDetails(match)
})
</script>

<template>
  <Flex column expand>
    <Alert v-if="errorMessage" variant="danger">
      {{ errorMessage }}
    </Alert>

    <Flex v-else-if="initialLoad" gap="s" column expand>
      <Flex :column="isBelowMedium" :x-between="!isBelowMedium" :x-start="isBelowMedium" y-center gap="s" expand>
        <Flex gap="s" y-center wrap :expand="isBelowMedium" :x-center="isBelowMedium">
          <EventFilters v-model:search="search" v-model:is-official="isOfficialFilter" v-model:is-recurring="isRecurringFilter" v-model:game-filter="gameFilter" :games="eventGames" />
        </Flex>

        <Flex
          gap="s"
          :y-center="!isBelowMedium"
          :y-start="isBelowMedium"
          :wrap="isBelowMedium"
          :x-end="!isBelowMedium"
          :x-center="isBelowMedium"
          :x-start="isBelowMedium"
          :expand="isBelowMedium"
          :column-reverse="isBelowMedium"
        >
          <span class="text-color-lighter text-s" :class="{ 'text-center': isBelowMedium }">Total -</span>

          <Flex gap="xs" :wrap="isBelowMedium" :x-center="isBelowMedium" expand>
            <CalendarButtons is-admin />
            <Button v-if="canCreate" variant="accent" loading :expand="isBelowMedium">
              <template #start>
                <Icon name="ph:plus" />
              </template>
              Add Event
            </Button>
          </Flex>
        </Flex>
      </Flex>

      <TableSkeleton :columns="4" :rows="10" :show-actions="canManageResource" />
    </Flex>

    <Flex v-else gap="s" column expand>
      <Flex :column="isBelowMedium" :x-between="!isBelowMedium" :x-start="isBelowMedium" y-center gap="s" expand>
        <Flex gap="s" y-center wrap :expand="isBelowMedium" :x-center="isBelowMedium">
          <EventFilters v-model:search="search" v-model:is-official="isOfficialFilter" v-model:is-recurring="isRecurringFilter" v-model:game-filter="gameFilter" :games="eventGames" />
        </Flex>

        <Flex
          gap="s"
          :y-center="!isBelowMedium"
          :y-start="isBelowMedium"
          :wrap="isBelowMedium"
          :x-end="!isBelowMedium"
          :x-center="isBelowMedium"
          :x-start="isBelowMedium"
          :expand="isBelowMedium"
          :column-reverse="isBelowMedium"
        >
          <span class="text-color-lighter text-s" :class="{ 'text-center': isBelowMedium }">
            {{ isFiltered ? `Filtered ${totalCount}` : `Total ${totalCount}` }}
          </span>

          <Flex :gap="isBelowMedium ? 's' : 'xs'" :wrap="isBelowMedium" :x-center="isBelowMedium" :expand="isBelowMedium">
            <CalendarButtons is-admin />
            <Button v-if="canCreate" variant="accent" :expand="isBelowMedium" @click="openAddEventForm">
              <template #start>
                <Icon name="ph:plus" />
              </template>
              Add Event
            </Button>
          </Flex>
        </Flex>
      </Flex>

      <div class="table-loading-wrapper" :class="{ 'table-loading': loading && !initialLoad }">
        <TableContainer>
          <Table.Root v-if="rows.length > 0" separate-cells class="mb-l">
            <template #header>
              <th v-if="canManageResource" class="vui-table-interactive-cell" />
              <Table.Head class="sortable-head" @click="handleSort('Title')">
                <Flex gap="xs" y-center>
                  Title
                  <Icon :name="sortIcon('Title')" size="14" class="sort-icon" />
                </Flex>
              </Table.Head>
              <Table.Head class="sortable-head" @click="handleSort('Date')">
                <Flex gap="xs" y-center>
                  Date
                  <Icon :name="sortIcon('Date')" size="14" class="sort-icon" />
                </Flex>
              </Table.Head>
              <Table.Head>Location</Table.Head>
              <Table.Head>Games</Table.Head>
              <Table.Head class="sortable-head" @click="handleSort('Official')">
                <Flex gap="xs" y-center>
                  Official
                  <Icon :name="sortIcon('Official')" size="14" class="sort-icon" />
                </Flex>
              </Table.Head>
              <Table.Head class="sortable-head" @click="handleSort('Recurrence')">
                <Flex gap="xs" y-center>
                  Recurrence
                  <Icon :name="sortIcon('Recurrence')" size="14" class="sort-icon" />
                </Flex>
              </Table.Head>
              <Table.Head>Status</Table.Head>
              <Table.Head v-if="canManageResource">
                Actions
              </Table.Head>
            </template>

            <template #body>
              <tr v-for="event in items" :key="event.id" class="clickable-row">
                <Table.SelectRow v-if="canManageResource" :row="event" />
                <Table.Cell @click="viewEventDetails(event)">
                  {{ event.title }}
                </Table.Cell>
                <Table.Cell @click="viewEventDetails(event)">
                  <TimestampDate :date="event.date" />
                </Table.Cell>
                <Table.Cell @click="viewEventDetails(event)">
                  <span class="text-s">
                    {{ event.location ?? '-' }}
                  </span>
                </Table.Cell>
                <Table.Cell @click="viewEventDetails(event)">
                  <Flex v-if="event.games && event.games.length > 0" gap="xs" y-center wrap>
                    <GameIcon
                      v-for="game in getGamesByIds(event.games)"
                      :key="game.id"
                      :game="game"
                      size="xs"
                    />
                  </Flex>
                  <span v-else>-</span>
                </Table.Cell>
                <Table.Cell @click="viewEventDetails(event)">
                  <Badge v-if="event.is_official" variant="accent">
                    <Icon name="ph:star-fill" size="12" />
                    Official
                  </Badge>
                  <span v-else>-</span>
                </Table.Cell>
                <Table.Cell @click="viewEventDetails(event)">
                  <code v-if="event.recurrence_rule" class="text-s" v-html="event.recurrence_rule.split(';').join('<br>')" />
                  <span v-else>-</span>
                </Table.Cell>
                <Table.Cell @click="viewEventDetails(event)">
                  <Badge :variant="getEventStatus(event).variant">
                    {{ getEventStatus(event).label }}
                  </Badge>
                </Table.Cell>
                <Table.Cell v-if="canManageResource" @click.stop>
                  <AdminActions
                    resource-type="events"
                    :item="event as unknown as Record<string, unknown>"
                    button-size="s"
                    :is-loading="(action: string) => isActionLoading(event.id, action)"
                    @edit="(item) => openEditEventForm(item as unknown as RpcEvent)"
                    @delete="(item) => handleEventsDelete([(item as unknown as RpcEvent).id])"
                  />
                </Table.Cell>
              </tr>
            </template>

            <template v-if="shouldShowPagination" #pagination>
              <Pagination :pagination="paginationState" @change="setPage" />
            </template>
          </Table.Root>

          <Alert v-else-if="!loading" variant="info">
            No events found
          </Alert>
        </TableContainer>
      </div>

      <EventDetails
        v-model:is-open="showEventDetails"
        :event="selectedEvent"
        @edit="handleEditFromDetails"
        @delete="(item) => handleEventsDelete([item.id])"
      />

      <EventForm
        v-model:is-open="showEventForm"
        :event="selectedEvent"
        :is-edit-mode="isEditMode"
        :save-loading="saveLoading"
        :delete-loading="selectedEvent != null && isActionLoading(selectedEvent.id, 'delete')"
        @save="handleEventSave"
        @fork="handleEventFork"
        @delete="(id: number) => handleEventsDelete([id])"
      />

      <SelectedRowsActions
        :selected-count="selectedRows.length"
        @clear="deselectAllRows()"
      >
        <DropdownItem @click="showBulkDeleteConfirm = true">
          <template #icon>
            <Icon name="ph:trash" class="text-color-red" />
          </template>
          Delete
        </DropdownItem>
      </SelectedRowsActions>

      <ConfirmModal
        :open="showBulkDeleteConfirm"
        :title="`Delete ${selectedRows.length} items`"
        :description="`Are you sure you want to delete ${selectedRows.length} events? This action cannot be undone.`"
        confirm-text="Delete"
        cancel-text="Cancel"
        :destructive="true"
        @cancel="showBulkDeleteConfirm = false"
        @confirm="handleBulkDelete"
      />
    </Flex>
  </Flex>
</template>

<style scoped lang="scss">
.mb-l {
  margin-bottom: var(--space-l);
}

.table-loading-wrapper {
  width: 100%;
  overflow: hidden;
  transition: opacity var(--transition-slow);
}

.table-loading {
  opacity: 0.4;
  pointer-events: none;
}

.sortable-head {
  cursor: pointer;
  user-select: none;

  &:hover {
    background-color: var(--color-bg-raised);
  }
}

.sort-icon {
  flex-shrink: 0;
}

.clickable-row:hover {
  td {
    cursor: pointer;
    background-color: var(--color-bg-raised);
  }
}

td {
  vertical-align: middle;
}
</style>
