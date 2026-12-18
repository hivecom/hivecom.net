<script setup lang="ts">
import type { FormState } from '@/components/Events/EventFormFields.vue'
import type { Tables } from '@/types/database.overrides'
import { Button, Flex, Sheet, Tooltip } from '@dolanske/vui'
import { computed, onMounted, ref, watch } from 'vue'
import EventFormFields from '@/components/Events/EventFormFields.vue'
import ConfirmModal from '@/components/Shared/ConfirmModal.vue'
import { STATIC_BUCKET_ID } from '@/lib/storageAssets'
import { planSeriesFork } from '@/lib/utils/rrule'
import { localTimeZone } from '@/lib/utils/timezone'

const props = defineProps<{
  event: Tables<'events'> | null
  isEditMode: boolean
  // The table runs the save and delete, so it owns their loading state.
  saveLoading?: boolean
  deleteLoading?: boolean
}>()

const emit = defineEmits<{
  save: [eventData: object]
  delete: [id: number]
  fork: [eventData: object]
}>()

const isOpen = defineModel<boolean>('isOpen')

const formFieldsRef = ref<InstanceType<typeof EventFormFields> | null>(null)

const { hasPermission } = useAdminPermissions()
const canDeleteEvents = computed(() => hasPermission('events.delete'))

// ── Form state ────────────────────────────────────────────────────────────────

const eventForm = ref({
  title: '',
  description: '',
  note: '',
  date: null as Date | null,
  duration_days: null as number | null,
  duration_hours: null as number | null,
  duration_minutes: null as number | null,
  location: '',
  link: '',
  markdown: '',
  games: [] as number[],
  is_official: false,
  recurrence_rule: '' as string | null,
  recurrence_exception: false,
  excluded_dates: [] as string[],
  timezone: 'UTC',
})

// Bridge computed: maps between full eventForm and EventFormFields' FormState
const eventFormFields = computed<FormState>({
  get: () => ({
    title: eventForm.value.title,
    description: eventForm.value.description,
    note: eventForm.value.note,
    date: eventForm.value.date,
    duration_days: eventForm.value.duration_days,
    duration_hours: eventForm.value.duration_hours,
    duration_minutes: eventForm.value.duration_minutes,
    location: eventForm.value.location,
    link: eventForm.value.link,
    markdown: eventForm.value.markdown,
    recurrence_rule: eventForm.value.recurrence_rule ?? null,
    excluded_dates: eventForm.value.excluded_dates,
    timezone: eventForm.value.timezone,
    games: eventForm.value.games,
  }),
  set: (val) => {
    Object.assign(eventForm.value, val)
  },
})

// ── Validation ────────────────────────────────────────────────────────────────

const validation = computed(() => ({
  title: !!eventForm.value.title.trim(),
  description: !!eventForm.value.description.trim(),
  date: !!eventForm.value.date,
}))

const isValid = computed(() => Object.values(validation.value).every(Boolean))

// ── Delete state ──────────────────────────────────────────────────────────────

const showDeleteConfirm = ref(false)
const flushingUploads = ref(false)

// ── Fork state ────────────────────────────────────────────────────────────────

const showForkConfirm = ref(false)
let pendingEventData: ReturnType<typeof buildEventData> | null = null

// The loaded form minus excluded_dates. A save that only removes occurrences
// doesn't change the series, so it skips the fork prompt and updates in place.
let loadedSnapshot: string | null = null

function scheduleSnapshot() {
  const { excluded_dates: _excluded, ...rest } = eventForm.value
  return JSON.stringify(rest)
}

// ── Form data helpers ─────────────────────────────────────────────────────────

function updateFormData(newEvent: Tables<'events'> | null) {
  if (newEvent) {
    const totalMinutes = newEvent.duration_minutes || 0
    const days = Math.floor(totalMinutes / (24 * 60))
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
    const minutes = totalMinutes % 60

    eventForm.value = {
      title: newEvent.title,
      description: newEvent.description,
      note: newEvent.note || '',
      date: newEvent.date ? new Date(newEvent.date) : null,
      duration_days: days > 0 ? days : null,
      duration_hours: hours > 0 ? hours : null,
      duration_minutes: minutes > 0 ? minutes : null,
      location: newEvent.location || '',
      link: newEvent.link || '',
      markdown: newEvent.markdown || '',
      games: newEvent.games || [],
      is_official: newEvent.is_official ?? false,
      recurrence_rule: newEvent.recurrence_rule || '',
      recurrence_exception: newEvent.recurrence_exception ?? false,
      excluded_dates: newEvent.excluded_dates ?? [],
      timezone: newEvent.timezone,
    }
  }
  else {
    eventForm.value = {
      title: '',
      description: '',
      note: '',
      date: null,
      duration_days: null,
      duration_hours: null,
      duration_minutes: null,
      location: '',
      link: '',
      markdown: '',
      games: [],
      is_official: false,
      recurrence_rule: '',
      recurrence_exception: false,
      excluded_dates: [],
      timezone: localTimeZone(),
    }
  }

  loadedSnapshot = scheduleSnapshot()
}

watch(() => props.event, updateFormData)

onMounted(() => updateFormData(props.event))

// ── Build payload ─────────────────────────────────────────────────────────────

function buildEventData() {
  const totalDurationMinutes
    = (eventForm.value.duration_days || 0) * 24 * 60
      + (eventForm.value.duration_hours || 0) * 60
      + (eventForm.value.duration_minutes || 0)

  return {
    title: eventForm.value.title.trim(),
    description: eventForm.value.description.trim(),
    note: eventForm.value.note.trim() || null,
    date: eventForm.value.date ? eventForm.value.date.toISOString() : '',
    duration_minutes: totalDurationMinutes > 0 ? totalDurationMinutes : null,
    location: eventForm.value.location.trim() || null,
    link: eventForm.value.link.trim() || null,
    markdown: eventForm.value.markdown.trim() || null,
    games: eventForm.value.games.length > 0 ? eventForm.value.games : null,
    is_official: eventForm.value.is_official,
    recurrence_rule: (eventForm.value.recurrence_rule ?? '').trim() || null,
    recurrence_exception: eventForm.value.recurrence_exception,
    excluded_dates: eventForm.value.excluded_dates,
    timezone: eventForm.value.timezone,
  }
}

// ── Submit / fork ─────────────────────────────────────────────────────────────

async function handleSubmit() {
  if (!isValid.value)
    return

  // Flush pending blob-placeholder media first, or blob: URLs get persisted and
  // render as missing media. The editor shows its own error toast, so just abort.
  flushingUploads.value = true
  let uploaded: boolean | undefined

  try {
    uploaded = await formFieldsRef.value?.flushPendingUploads()
  }
  finally {
    flushingUploads.value = false
  }

  if (uploaded === false)
    return

  const eventData = buildEventData()

  // Fork detection: editing a recurring parent that has already started and
  // still has occurrences ahead of it. A series that has ended saves in place.
  const onlyExclusionsChanged = scheduleSnapshot() === loadedSnapshot
  if (props.isEditMode && props.event && props.event.recurrence_rule && !onlyExclusionsChanged) {
    if (planSeriesFork(props.event, eventData) != null) {
      pendingEventData = eventData
      showForkConfirm.value = true
      return
    }
  }

  emit('save', eventData)
}

function doFork() {
  if (!props.event || !pendingEventData)
    return

  emit('fork', pendingEventData)
  pendingEventData = null
}

// ── Delete ────────────────────────────────────────────────────────────────────

function handleDelete() {
  if (!props.event)
    return

  showDeleteConfirm.value = true
}

function confirmDelete() {
  if (!props.event)
    return

  emit('delete', props.event.id)
}

// ── UI helpers ─────────────────────────────────────────────────────────────────

function handleClose() {
  isOpen.value = false
}

const formTitle = computed(() => props.isEditMode ? 'Edit Event' : 'Add Event')
const submitButtonText = computed(() => props.isEditMode ? 'Update Event' : 'Create Event')
</script>

<template>
  <Sheet
    :open="isOpen"
    position="right"
    :card="{ separators: true }"
    :size="700"
    :can-dismiss="false"
    @close="handleClose"
  >
    <template #header>
      <Flex column :gap="0">
        <h4>{{ formTitle }}</h4>
        <p v-if="props.isEditMode && props.event" class="text-color-light text-xs">
          {{ props.event.title }}
        </p>
      </Flex>
    </template>

    <EventFormFields
      ref="formFieldsRef"
      v-model="eventFormFields"
      v-model:is-official="eventForm.is_official"
      v-model:recurrence-exception="eventForm.recurrence_exception"
      :is-privileged="true"
      :is-edit-mode="props.isEditMode"
      :event-id="props.event?.id?.toString() ?? undefined"
      :show-recurrence-builder="!props.event?.recurrence_parent_id"
      :show-recurrence-exception="props.isEditMode && !!props.event?.recurrence_parent_id"
      :validation="validation"
      :media-bucket-id="STATIC_BUCKET_ID"
    />

    <template #footer>
      <Flex gap="xs" class="form-actions">
        <Button
          type="submit"
          variant="accent"
          :disabled="!isValid"
          :loading="flushingUploads || props.saveLoading"
          @click.prevent="handleSubmit"
        >
          <template #start>
            <Icon name="ph:check" />
          </template>
          {{ submitButtonText }}
        </Button>

        <Button @click.prevent="handleClose">
          Cancel
        </Button>

        <div class="flex-1" />

        <Tooltip v-if="isEditMode && canDeleteEvents">
          <Button
            variant="danger"
            square
            :loading="props.deleteLoading"
            @click.prevent="handleDelete"
          >
            <Icon name="ph:trash" />
          </Button>
          <template #tooltip>
            <p>Delete event</p>
          </template>
        </Tooltip>
      </Flex>
    </template>
  </Sheet>

  <ConfirmModal
    v-if="props.event"
    v-model:open="showDeleteConfirm"
    :confirm="confirmDelete"
    title="Delete Event"
    :description="`Are you sure you want to delete '${props.event.title}'? This action cannot be undone.`"
    confirm-text="Delete"
    cancel-text="Cancel"
    :destructive="true"
  />

  <ConfirmModal
    v-model:open="showForkConfirm"
    title="This event has already occurred"
    description="Your changes will create a new series starting from the next occurrence. The previous series will be preserved with its existing RSVPs."
    confirm-text="Create new series"
    @confirm="doFork"
  />
</template>

<style lang="scss" scoped>
.form-actions {
  margin-top: var(--space);
}

.flex-1 {
  flex: 1;
}
</style>
