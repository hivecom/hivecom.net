<script setup lang="ts">
import type { SelectOption } from '@dolanske/vui'
import type { StorageBucketId } from '@/lib/storageAssets'
import { Button, Calendar, Flex, Grid, Input, Switch } from '@dolanske/vui'
import { computed, ref, watch } from 'vue'
import RichTextEditor from '@/components/Editor/RichTextEditor.vue'
import RecurrenceBuilder from '@/components/Events/RecurrenceBuilder.vue'
import ExpandableSelect from '@/components/Shared/ExpandableSelect.vue'
import GameSelect from '@/components/Shared/GameSelect.vue'
import { useDataGames } from '@/composables/useDataGames'
import { useFieldUpdate } from '@/composables/useFieldUpdate'
import { useBreakpoint } from '@/lib/mediaQuery'
import { displayDateTime, fullDateTimeWeekday } from '@/lib/utils/date'
import { expandRecurringEvent, isOccurrenceExcluded } from '@/lib/utils/rrule'
import { timeZoneNames } from '@/lib/utils/timezone'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface FormState {
  title: string
  description: string
  note: string
  date: Date | null
  duration_days: number | null
  duration_hours: number | null
  duration_minutes: number | null
  location: string
  link: string
  markdown: string
  recurrence_rule: string | null
  excluded_dates: string[]
  timezone: string
  games: number[]
}

// ── Props / Emits ──────────────────────────────────────────────────────────────

const props = withDefaults(defineProps<{
  modelValue: FormState
  isPrivileged?: boolean
  isOfficial?: boolean
  isEditMode?: boolean
  eventId?: string
  showRecurrenceBuilder?: boolean
  showRecurrenceException?: boolean
  recurrenceException?: boolean
  mediaBucketId?: StorageBucketId
  validation?: { title: boolean, description: boolean, date: boolean }
}>(), {
  isPrivileged: false,
  isOfficial: false,
  isEditMode: false,
  eventId: undefined,
  showRecurrenceBuilder: true,
  showRecurrenceException: false,
  recurrenceException: false,
  mediaBucketId: undefined as StorageBucketId | undefined,
  validation: undefined,
})

const emit = defineEmits<{
  'update:modelValue': [value: FormState]
  'update:isOfficial': [value: boolean]
  'update:recurrenceException': [value: boolean]
}>()

// ── Responsive ─────────────────────────────────────────────────────────────────

const isBelowMedium = useBreakpoint('<m')

// ── Games ──────────────────────────────────────────────────────────────────────

const { games } = useDataGames()

// ── Field helpers ──────────────────────────────────────────────────────────────

const update = useFieldUpdate(() => props.modelValue, value => emit('update:modelValue', value))

// ── Local date ref ─────────────────────────────────────────────────────────────
// Calendar emits on every intermediate interaction, and binding it straight to
// modelValue loops (emit, parent sets a new object, Calendar emits again). Calendar
// owns this local ref instead, and it only syncs when the date actually changes.

const localDate = ref<Date | null>(props.modelValue.date)

watch(
  () => props.modelValue.date,
  (incoming) => {
    const inMs = incoming?.getTime() ?? null
    const localMs = localDate.value?.getTime() ?? null
    if (inMs !== localMs)
      localDate.value = incoming
  },
)

function onDateUpdate(val: Date | null) {
  localDate.value = val
  const inMs = val?.getTime() ?? null
  const currentMs = props.modelValue.date?.getTime() ?? null
  if (inMs !== currentMs)
    update('date', val)
}

// ── Time zone ────────────────────────────────────────────────────────────────
// Only a recurring series uses it, so it shows with the recurrence settings.

const showTimeZone = computed(() =>
  props.showRecurrenceBuilder && props.modelValue.recurrence_rule != null && props.modelValue.recurrence_rule !== '',
)

const timeZoneOptions = computed<SelectOption[]>(() =>
  timeZoneNames(props.modelValue.timezone).map(name => ({ label: name.replaceAll('_', ' '), value: name })),
)

const timeZoneModel = computed<SelectOption[]>({
  get: () => timeZoneOptions.value.filter(option => option.value === props.modelValue.timezone),
  set: (selection) => {
    const value = selection?.[0]?.value
    if (typeof value === 'string')
      update('timezone', value)
  },
})

// ── Upcoming occurrences ─────────────────────────────────────────────────────
// Lists the series from the form's own date and rule so pending edits preview
// immediately. Removals are staged in excluded_dates and land with the save.

const OCCURRENCE_PAGE_SIZE = 8
const OCCURRENCE_HORIZON_MS = 5 * 365 * 24 * 60 * 60 * 1000

const occurrenceLimit = ref(OCCURRENCE_PAGE_SIZE)

const upcomingOccurrences = computed(() => {
  const { date, recurrence_rule, excluded_dates, timezone } = props.modelValue
  if (!props.isEditMode || !props.showRecurrenceBuilder || date == null || recurrence_rule == null || recurrence_rule === '')
    return []

  // Expand without exclusions so removed dates stay listed and can be restored.
  const now = new Date()
  const series = { date: date.toISOString(), recurrence_rule, timezone }

  return expandRecurringEvent(series, now, new Date(now.getTime() + OCCURRENCE_HORIZON_MS))
    .map(occurrence => ({
      date: occurrence.date,
      removed: isOccurrenceExcluded(occurrence.date, excluded_dates),
    }))
})

const visibleOccurrences = computed(() => upcomingOccurrences.value.slice(0, occurrenceLimit.value))

function toggleOccurrence(date: string, removed: boolean) {
  const excluded = props.modelValue.excluded_dates

  if (removed)
    update('excluded_dates', excluded.filter(x => !isOccurrenceExcluded(x, [date])))
  else
    update('excluded_dates', [...excluded, date])
}

// ── Computed validation (fallback all-true when not provided) ──────────────────

const effectiveValidation = computed(() =>
  props.validation ?? { title: true, description: true, date: true },
)

// ── Media context ──────────────────────────────────────────────────────────────

const mediaContext = computed(() =>
  props.eventId ? `events/${props.eventId}/markdown/media` : undefined,
)

// ── Editor passthrough ──────────────────────────────────────────────────────
// The editor uploads pasted/dropped media lazily (blob placeholders). Consumers
// drive their own submit, so they MUST flush pending uploads before persisting
// the markdown, or blob: URLs get saved and render as missing media.

const editorRef = ref<InstanceType<typeof RichTextEditor> | null>(null)

async function flushPendingUploads(): Promise<boolean> {
  return (await editorRef.value?.flushPendingUploads()) ?? true
}

defineExpose({ flushPendingUploads })
</script>

<template>
  <Flex column gap="l" class="event-form-fields">
    <Switch
      v-if="isPrivileged"
      reversed
      :model-value="isOfficial"
      label="Official Event"
      hint="All events are synced to Discord. Official events sync to the official Google Calendar, non-official events to the community Google Calendar."
      @update:model-value="emit('update:isOfficial', !!$event)"
    />

    <Input
      :model-value="modelValue.title"
      expand
      name="title"
      label="Title"
      required
      :valid="effectiveValidation.title"
      error="Title is required"
      placeholder="Enter event title"
      @update:model-value="update('title', String($event))"
    />

    <Grid expand>
      <div class="event-form-fields__date-picker-container">
        <label for="event-date-picker" class="event-form-fields__label">
          Date <span style="color: var(--color-text-red);">*</span>
        </label>
        <Calendar
          :model-value="localDate"
          expand
          enable-time-picker
          time-picker-inline
          enable-minutes
          enable-seconds
          is24
          format="yyyy-MM-dd-HH:mm"
          :class="{ invalid: !effectiveValidation.date }"
          @update:model-value="onDateUpdate($event)"
        >
          <template #trigger>
            <Button
              id="event-date-picker"
              class="event-form-fields__date-picker-button"
              expand
              :class="{ error: !effectiveValidation.date }"
            >
              {{ localDate ? displayDateTime(localDate) : 'Choose date and time' }}
              <template #end>
                <Icon name="ph:calendar" />
              </template>
            </Button>
          </template>
        </Calendar>
        <span v-if="!effectiveValidation.date" class="text-xs text-color-red">Date is required</span>
      </div>
    </Grid>

    <Flex column gap="s" expand>
      <div class="event-form-fields__label">
        Duration
      </div>
      <Grid :columns="isBelowMedium ? 1 : 3" gap="xs" expand>
        <Input
          style="width: auto;"
          name="duration_days"
          type="number"
          placeholder="Days"
          :min="0"
          :model-value="modelValue.duration_days?.toString() ?? ''"
          @update:model-value="update('duration_days', $event ? Number(String($event)) : null)"
        />
        <Input
          expand
          name="duration_hours"
          type="number"
          placeholder="Hours"
          :min="0"
          :max="23"
          :model-value="modelValue.duration_hours?.toString() ?? ''"
          @update:model-value="update('duration_hours', $event ? Number(String($event)) : null)"
        />
        <Input
          expand
          name="duration_minutes"
          type="number"
          placeholder="Minutes"
          :min="0"
          :max="59"
          :model-value="modelValue.duration_minutes?.toString() ?? ''"
          @update:model-value="update('duration_minutes', $event ? Number(String($event)) : null)"
        />
      </Grid>
    </Flex>

    <RecurrenceBuilder
      v-if="showRecurrenceBuilder"
      :model-value="modelValue.recurrence_rule"
      :event-date="modelValue.date"
      :timezone="modelValue.timezone"
      @update:model-value="update('recurrence_rule', $event)"
    />

    <ExpandableSelect
      v-if="showTimeZone"
      v-model="timeZoneModel"
      :options="timeZoneOptions"
      label="Time zone"
      hint="The series repeats at the same local time in this zone, through daylight saving changes."
      single
      search
      expand
    />

    <Flex v-if="upcomingOccurrences.length > 0" column gap="xs" expand>
      <span class="text-s font-medium">Upcoming occurrences</span>
      <span class="text-xs text-color-light">Removed dates drop out of the series when you save.</span>

      <Flex
        v-for="occurrence in visibleOccurrences"
        :key="occurrence.date"
        x-between
        y-center
        expand
      >
        <span
          class="text-s"
          :class="{ 'event-form-fields__occurrence--removed': occurrence.removed }"
        >
          {{ fullDateTimeWeekday(occurrence.date) }}
        </span>
        <Button
          size="s"
          variant="gray"
          plain
          @click="toggleOccurrence(occurrence.date, occurrence.removed)"
        >
          <template #start>
            <Icon :name="occurrence.removed ? 'ph:arrow-counter-clockwise' : 'ph:trash'" />
          </template>
          {{ occurrence.removed ? 'Restore' : 'Remove' }}
        </Button>
      </Flex>

      <Button
        v-if="upcomingOccurrences.length > occurrenceLimit"
        size="s"
        variant="gray"
        plain
        @click="occurrenceLimit += OCCURRENCE_PAGE_SIZE"
      >
        Show more
      </Button>
    </Flex>
    <Switch
      v-if="showRecurrenceException"
      :model-value="recurrenceException"
      label="Mark as exception"
      hint="Override this single occurrence within the recurring series."
      @update:model-value="emit('update:recurrenceException', !!$event)"
    />

    <Input
      :model-value="modelValue.description"
      expand
      name="description"
      label="Description"
      required
      :valid="effectiveValidation.description"
      error="Description is required"
      placeholder="Enter event description"
      @update:model-value="update('description', String($event))"
    />

    <Input
      :model-value="modelValue.note"
      expand
      name="note"
      label="Note"
      placeholder="Short note about the event (optional)"
      @update:model-value="update('note', String($event))"
    />

    <Flex column gap="s" expand>
      <div class="event-form-fields__label">
        Games
      </div>
      <GameSelect
        :model-value="modelValue.games"
        :games="games"
        placeholder="Select associated games (optional)"
        expand
        @update:model-value="update('games', $event)"
      />
    </Flex>

    <RichTextEditor
      ref="editorRef"
      :model-value="modelValue.markdown"
      label="Content"
      hint="You can use markdown and add media by drag-and-drop"
      placeholder="Additional event details (optional)"
      min-height="144px"
      show-expand-button
      always-show-expand-button
      :media-context="mediaContext"
      :media-bucket-id="mediaBucketId"
      :show-attachment-button="!!eventId && isEditMode"
      @update:model-value="update('markdown', $event ?? '')"
    />

    <Input
      :model-value="modelValue.location"
      expand
      name="location"
      label="Location"
      placeholder="Enter event location (optional)"
      @update:model-value="update('location', String($event))"
    />

    <Input
      :model-value="modelValue.link"
      expand
      name="link"
      type="url"
      label="Link"
      placeholder="https://example.com (optional)"
      @update:model-value="update('link', String($event))"
    />
  </Flex>
</template>

<style lang="scss" scoped>
.event-form-fields {
  &__date-picker-container {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }

  &__occurrence--removed {
    color: var(--color-text-lighter);
    text-decoration: line-through;
  }

  &__label {
    font-size: var(--font-size-s);
    font-weight: var(--font-weight-medium);
    color: var(--color-text);
  }
}
</style>
