<script setup lang="ts">
import type { StorageBucketId } from '@/lib/storageAssets'
import { Alert, Button, Card, Flex, Input, Progress, Sheet, Switch } from '@dolanske/vui'
import { computed, ref, watch } from 'vue'

import { useSupabaseClient, useSupabaseUser } from '#imports'
import FileUpload from '@/components/Shared/FileUpload.vue'
import { ARCHIVE_EXTENSIONS, BUCKET_SIZE_LIMITS, CMS_BUCKET_ID, formatBytes, getBucketAcceptAttr, getBucketDescription, getBucketLabel, isFileAllowedForBucket, joinAssetPath, normalizePrefix } from '@/lib/storageAssets'
import { messageFromError } from '@/lib/utils/common'

const props = withDefaults(defineProps<Props>(), {
  canUpload: false,
  currentPrefix: '',
  bucketId: CMS_BUCKET_ID,
})
const emit = defineEmits<{
  uploaded: [paths: string[]]
}>()
const NON_ALPHANUM_RE = /[^a-z0-9]+/gi
const LEADING_TRAILING_HYPHEN_RE = /^-+|-+$/g

interface Props {
  canUpload?: boolean
  currentPrefix?: string
  bucketId?: StorageBucketId
}

const isOpen = defineModel<boolean>('isOpen', { default: false })

interface QueuedFile {
  id: string
  file: File
  targetName: string
}

const supabase = useSupabaseClient()
const user = useSupabaseUser()
const resolvedBucketId = computed(() => props.bucketId ?? CMS_BUCKET_ID)
const bucketLabel = computed(() => getBucketLabel(resolvedBucketId.value))
const bucketDescription = computed(() => getBucketDescription(resolvedBucketId.value))
const targetFolder = ref('')
const fileQueue = ref<QueuedFile[]>([])
const uploading = ref(false)
const replaceExisting = ref(false)
const errorMessage = ref('')
const uploadProgress = ref<Record<string, number>>({})

// Accepted types and size cap follow the active bucket's config.
const acceptAttr = computed(() => getBucketAcceptAttr(resolvedBucketId.value))
const maxSizeBytes = computed(() => BUCKET_SIZE_LIMITS[resolvedBucketId.value])
const maxSizeMb = computed(() => Math.floor(maxSizeBytes.value / (1024 * 1024)))

function queueIcon(file: File): string {
  if (file.type.startsWith('image/'))
    return 'ph:image'
  if (file.type.startsWith('video/'))
    return 'ph:video'
  if (file.type.startsWith('audio/'))
    return 'ph:music-notes'

  const extension = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (ARCHIVE_EXTENSIONS.includes(extension))
    return 'ph:file-zip'

  return 'ph:file'
}

const resolvedFolderLabel = computed(() => targetFolder.value ? `/${normalizePrefix(targetFolder.value)}` : '/ (root)')
const canSubmit = computed(() => props.canUpload && fileQueue.value.length > 0 && !uploading.value)

watch(() => isOpen.value, (open) => {
  if (open) {
    targetFolder.value = normalizePrefix(props.currentPrefix)
    fileQueue.value = []
    errorMessage.value = ''
    uploadProgress.value = {}
    replaceExisting.value = false
  }
})

async function handleUpload() {
  if (!canSubmit.value)
    return

  uploading.value = true
  errorMessage.value = ''
  const uploadedPaths: string[] = []

  try {
    for (const item of fileQueue.value) {
      const sanitizedFolder = normalizePrefix(targetFolder.value)
      const sanitizedName = sanitizeFileName(item.targetName)
      const storagePath = joinAssetPath(sanitizedFolder, sanitizedName)
      uploadProgress.value[item.id] = 0

      const { error } = await supabase.storage
        .from(resolvedBucketId.value)
        .upload(storagePath, item.file, {
          contentType: item.file.type,
          upsert: replaceExisting.value,
          metadata: { uploadedBy: user.value?.id ?? 'unknown' },
        })

      if (error)
        throw error

      uploadProgress.value[item.id] = 100
      uploadedPaths.push(storagePath)
    }

    emit('uploaded', uploadedPaths)
    isOpen.value = false
  }
  catch (error: unknown) {
    console.error('Failed to upload assets', error)
    errorMessage.value = messageFromError(error, 'Failed to upload assets')
  }
  finally {
    uploading.value = false
  }
}

function enqueueFiles(files: File[]) {
  if (!props.canUpload)
    return

  const newQueued: QueuedFile[] = []

  files.forEach((file) => {
    if (!isFileAllowedForBucket(resolvedBucketId.value, file.type, file.name)) {
      errorMessage.value = `${file.name} is not an allowed file type for the ${bucketLabel.value} bucket.`
      return
    }

    if (file.size > maxSizeBytes.value) {
      errorMessage.value = `Files must be ${formatBytes(maxSizeBytes.value)} or smaller.`
      return
    }

    const baseName = sanitizeFileName(file.name)
    const uniqueName = ensureUniqueName(baseName)
    newQueued.push({
      id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
      file,
      targetName: uniqueName,
    })
  })

  if (newQueued.length) {
    errorMessage.value = ''
    fileQueue.value = [...fileQueue.value, ...newQueued]
  }
}

function handleFileUpload(file: File) {
  enqueueFiles([file])
}

function handleFileUploadError(message: string) {
  errorMessage.value = message
}

function ensureUniqueName(name: string): string {
  const existing = new Set(fileQueue.value.map(item => item.targetName))
  if (!existing.has(name))
    return name

  const dotIndex = name.lastIndexOf('.')
  const base = dotIndex >= 0 ? name.slice(0, dotIndex) : name
  const extension = dotIndex >= 0 ? name.slice(dotIndex + 1) : ''
  let counter = 1

  let candidate = `${base}-${counter}${extension ? `.${extension}` : ''}`
  while (existing.has(candidate)) {
    counter++
    candidate = `${base}-${counter}${extension ? `.${extension}` : ''}`
  }

  return candidate
}

function removeFile(id: string) {
  if (uploading.value)
    return

  fileQueue.value = fileQueue.value.filter(file => file.id !== id)
  delete uploadProgress.value[id]
}

function sanitizeFileName(filename: string): string {
  const dotIndex = filename.lastIndexOf('.')
  const extension = dotIndex >= 0 ? filename.slice(dotIndex + 1).toLowerCase() : ''
  const base = dotIndex >= 0 ? filename.slice(0, dotIndex) : filename
  const slug = base
    .normalize('NFKD')
    .replace(NON_ALPHANUM_RE, '-')
    .replace(LEADING_TRAILING_HYPHEN_RE, '')
    .toLowerCase()
    || 'asset'

  return extension ? `${slug}.${extension}` : slug
}

function closeDrawer() {
  if (uploading.value)
    return

  isOpen.value = false
}

function updateFileName(id: string, value: string) {
  fileQueue.value = fileQueue.value.map((file) => {
    if (file.id === id) {
      return {
        ...file,
        targetName: value.trim(),
      }
    }
    return file
  })
}
</script>

<template>
  <Sheet
    :open="isOpen"
    position="right"
    :card="{ separators: true }"
    :size="520"
    :can-dismiss="false"
    @close="closeDrawer"
  >
    <template #header>
      <Flex column gap="xxs">
        <h4>Upload Assets</h4>
        <p class="text-color-light text-m">
          Upload files to the {{ bucketLabel }} bucket.
        </p>
      </Flex>
    </template>

    <Flex column gap="m" class="upload-drawer">
      <Card class="upload-drawer__destination card-bg">
        <Flex column gap="xs">
          <!-- <span class="text-xs text-color-light">Destination Folder</span> -->
          <Input
            v-model="targetFolder"
            label="Destination folder"
            placeholder="Optional subfolder (e.g. banners/motd)"
            :disabled="uploading"
            expand
          >
            <template #start>
              <Icon name="ph:folder-simple" />
            </template>
          </Input>

          <dl>
            <dt>Bucket</dt>
            <dd>
              <span>{{ bucketLabel }}</span>
              <p v-if="bucketDescription" class="block text-color-lighter text-xs">
                {{ bucketDescription }}
              </p>
            </dd>
            <dt>Path</dt>
            <dd>{{ resolvedFolderLabel }}</dd>
          </dl>
        </Flex>
      </Card>

      <FileUpload
        expand
        label="Drag & drop files here, or click to browse"
        :disabled="!props.canUpload || uploading"
        :loading="uploading"
        variant="asset"
        :max-size-m-b="maxSizeMb"
        :multiple="true"
        :persistent-dropzone="true"
        :show-delete="false"
        :accept="acceptAttr"
        @upload="handleFileUpload"
        @invalid="handleFileUploadError"
      />

      <Alert v-if="errorMessage" variant="danger">
        {{ errorMessage }}
      </Alert>

      <Card v-if="fileQueue.length" class="upload-drawer__queue">
        <Flex column gap="s">
          <Flex x-between y-center>
            <strong>Files Ready ({{ fileQueue.length }})</strong>
            <span class="text-xxs text-color-light">{{ replaceExisting ? 'Existing files will be overwritten' : 'Duplicates will be rejected' }}</span>
          </Flex>

          <Flex v-for="item in fileQueue" :key="item.id" class="upload-drawer__queue-item" expand>
            <Flex column gap="xs" expand>
              <Flex gap="s" y-center x-between expand>
                <Flex gap="xs" y-center expand>
                  <Icon :name="queueIcon(item.file)" />
                  <span class="text-s">{{ item.file.name }}</span>
                </Flex>
                <Button
                  v-if="!uploading"
                  variant="gray"
                  size="s"
                  square
                  @click.stop="removeFile(item.id)"
                >
                  <Icon name="ph:x" />
                </Button>
              </Flex>

              <Progress
                v-if="typeof uploadProgress[item.id] === 'number'"
                :model-value="uploadProgress[item.id] ?? 0"
                :height="6"
              />

              <Input
                :model-value="item.targetName"
                :disabled="uploading"
                expand
                @update:model-value="(value: string | number | null | undefined) => updateFileName(item.id, typeof value === 'string' ? value : String(value ?? ''))"
              >
                <template #start>
                  <Icon name="ph:pencil-simple" />
                </template>
              </Input>

              <Flex x-between y-center expand class="text-xxs text-color-light">
                <span class="text-xs">{{ formatBytes(item.file.size) }}</span>
                <span class="text-xs">{{ item.file.type || 'Unknown' }}</span>
              </Flex>
            </Flex>
          </Flex>
        </Flex>
      </Card>
    </Flex>

    <template #footer>
      <Flex x-between y-center class="upload-drawer__footer">
        <Switch v-model="replaceExisting" :disabled="uploading" label="Replace existing files" />
        <Flex gap="s">
          <Button variant="gray" :disabled="uploading" @click="closeDrawer">
            Cancel
          </Button>
          <Button
            variant="accent"
            :loading="uploading"
            :disabled="!canSubmit"
            @click="handleUpload"
          >
            Upload {{ fileQueue.length ? `(${fileQueue.length})` : '' }}
          </Button>
        </Flex>
      </Flex>
    </template>
  </Sheet>
</template>

<style scoped lang="scss">
.upload-drawer {
  &__queue {
    overflow-y: auto;
  }

  &__queue-item {
    padding: var(--space-m) 0;
    border-top: 1px solid var(--color-border-subtle);

    &:first-of-type {
      border-top: none;
      padding-top: 0;
    }
  }

  &__footer {
    flex-wrap: wrap;
    gap: var(--space-s);
  }
}
</style>
