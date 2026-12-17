<script setup lang="ts">
import { Badge, Button, Flex, Input } from '@dolanske/vui'
import { ref } from 'vue'

// A list of short strings in chat settings: a field to add one, and the entries
// as badges that can be removed.
defineProps<{
  placeholder: string

  /** Accessible name for an entry's remove button. */
  removeLabel: string
}>()

const terms = defineModel<string[]>({ required: true })

const draft = ref('')

function add() {
  const value = draft.value.trim()
  if (!value)
    return

  const exists = terms.value.some(term => term.toLowerCase() === value.toLowerCase())
  if (!exists)
    terms.value = [...terms.value, value]

  draft.value = ''
}

function remove(index: number) {
  terms.value = terms.value.filter((_, i) => i !== index)
}
</script>

<template>
  <Flex gap="xs" expand>
    <Input
      v-model="draft"
      expand
      :placeholder="placeholder"
      @keydown.enter.prevent="add"
    />
    <Button :disabled="!draft.trim()" @click="add">
      <template #icon>
        <Icon name="ph:plus" />
      </template>
      Add
    </Button>
  </Flex>
  <Flex v-if="terms.length" gap="xs" wrap>
    <Badge
      v-for="(term, index) in terms"
      :key="term"
      variant="accent"
      class="settings-term-list__term"
    >
      {{ term }}
      <button type="button" class="settings-term-list__remove" :aria-label="removeLabel" @click="remove(index)">
        <Icon name="ph:x" />
      </button>
    </Badge>
  </Flex>
</template>

<style lang="scss" scoped>
.settings-term-list {
  &__term {
    display: inline-flex;
    align-items: center;
    gap: var(--space-xxs);
  }

  &__remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
    opacity: 0.7;
    transition: opacity var(--transition-fast);

    &:hover {
      opacity: 1;
    }
  }
}
</style>
