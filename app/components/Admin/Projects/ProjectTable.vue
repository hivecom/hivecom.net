<script setup lang="ts">
import type { QueryData } from '@supabase/supabase-js'
import type { TablesInsert, TablesUpdate } from '@/types/database.overrides'
import { Alert, Badge, Button, defineTable, DropdownItem, Flex, Pagination, pushToast, Table } from '@dolanske/vui'
import { computed, ref, watch } from 'vue'
import AdminActions from '@/components/Admin/Shared/AdminActions.vue'
import TableSkeleton from '@/components/Admin/Shared/TableSkeleton.vue'
import ConfirmModal from '@/components/Shared/ConfirmModal.vue'
import GitHubLink from '@/components/Shared/GitHubLink.vue'
import SelectedRowsActions from '@/components/Shared/SelectedRowsActions.vue'
import TableContainer from '@/components/Shared/TableContainer.vue'
import UserLink from '@/components/Shared/UserLink.vue'
import { useAdminCrudTable } from '@/composables/useAdminCrudTable'
import { invalidateProjectsCache } from '@/composables/useDataProjects'
import { useDiscussionSubscriptionsCache } from '@/composables/useDiscussionSubscriptionsCache'
import { useBreakpoint } from '@/lib/mediaQuery'
import { messageFromError } from '@/lib/utils/common'
import ProjectDetails from './ProjectDetails.vue'
import ProjectFilters from './ProjectFilters.vue'
import ProjectForm from './ProjectForm.vue'

interface SelectOption {
  label: string
  value: string
}

interface TransformedProject extends Record<string, unknown> {
  Title: string
  Tags: string[] | null
  Owner: string | null
}

const refreshSignal = defineModel<number>('refreshSignal', { default: 0 })

const supabase = useSupabaseClient()
const userId = useUserId()
const subscriptionsCache = useDiscussionSubscriptionsCache()
const isBelowMedium = useBreakpoint('<m')

const projectsQuery = supabase.from('projects').select(`
  *,
  owner_profile:owner(username)
`)

type QueryProject = QueryData<typeof projectsQuery>[0]

// The tag filter goes beyond the composable's search, so it stays local.
const tagFilter = ref<SelectOption[]>([])

const {
  items: projects,
  loading,
  errorMessage,
  filteredRows: searchFilteredRows,
  totalCount,
  search,
  selectedItem: selectedProject,
  showDetails: showProjectDetails,
  showForm: showProjectForm,
  isEditMode,
  canManageResource,
  canCreate,
  adminTablePerPage,
  viewItem: viewProject,
  openAdd: openAddProjectForm,
  openEdit: openEditProjectForm,
  handleEditFromDetails,
  refresh: fetchProjects,
} = useAdminCrudTable<QueryProject, TransformedProject>({
  resourceType: 'projects',
  queryParamKey: 'project',
  refreshSignal,
  fetch: async () => {
    const { data, error } = await projectsQuery
    if (error)
      throw error

    return data ?? []
  },
  transform: project => ({
    Title: project.title,
    Tags: project.tags || null,
    Owner: project.owner || null,
  }),
  defaultSort: { column: 'Title', direction: 'desc' },
})

const tagOptions = computed<SelectOption[]>(() => {
  const allTags = new Set<string>()
  projects.value.forEach((project) => {
    project.tags?.forEach((tag: string) => allTags.add(tag))
  })
  return [...allTags].toSorted().map(tag => ({ label: tag, value: tag }))
})

const filteredData = computed(() => {
  return searchFilteredRows.value.filter((row) => {
    if ((tagFilter.value ?? []).length > 0) {
      const selected = tagFilter.value.map(o => o.value)
      if (!row._original.tags || !selected.some(tag => row._original.tags!.includes(tag)))
        return false
    }
    return true
  }).map(row => ({ ...row, id: row._original.id }))
})

const filteredCount = computed(() => filteredData.value.length)
const isFiltered = computed(() => filteredCount.value !== totalCount.value)

const { headers, rows, pagination, setPage, setSort, selectedRows, deselectAllRows, options } = defineTable(filteredData, {
  pagination: { enabled: true, perPage: adminTablePerPage.value },
  select: true,
})

watch(adminTablePerPage, (perPage) => {
  options.value.pagination.perPage = perPage
  setPage(1)
})

setSort('Title', 'desc')

const saveLoading = ref(false)
const deleteLoading = ref(false)

async function handleProjectSave(projectData: TablesInsert<'projects'> | TablesUpdate<'projects'>) {
  saveLoading.value = true

  try {
    if (isEditMode.value && selectedProject.value) {
      const { error } = await supabase
        .from('projects')
        .update({
          ...projectData,
          modified_at: new Date().toISOString(),
          modified_by: userId.value ?? null,
        })
        .eq('id', selectedProject.value.id)
      if (error)
        throw error
    }
    else {
      const { error } = await supabase
        .from('projects')
        .insert({
          ...projectData,
          created_by: userId.value ?? null,
          modified_by: userId.value ?? null,
          modified_at: new Date().toISOString(),
        } as TablesInsert<'projects'>)
      if (error)
        throw error

      if (userId.value)
        subscriptionsCache.invalidateList(userId.value)
    }

    showProjectForm.value = false
    invalidateProjectsCache()
    await fetchProjects()
  }
  catch (err: unknown) {
    // A toast keeps the form open with the edits in it. errorMessage holds load
    // failures from the composable and replaces the whole table.
    pushToast('Failed to save project', {
      description: messageFromError(err, 'Please try again.'),
    })
  }
  finally {
    saveLoading.value = false
  }
}

async function handleProjectsDelete(projectIds: number[]) {
  if (projectIds.length === 0)
    return

  deleteLoading.value = true

  try {
    const { error } = await supabase
      .from('projects')
      .delete()
      .in('id', projectIds)
    if (error)
      throw error

    showProjectForm.value = false
    invalidateProjectsCache()
    await fetchProjects()
  }
  catch (err: unknown) {
    pushToast(projectIds.length === 1 ? 'Failed to delete project' : 'Failed to delete projects', {
      description: messageFromError(err, 'Please try again.'),
    })
  }
  finally {
    deleteLoading.value = false
  }
}

const showBulkDeleteConfirm = ref(false)

async function handleBulkDelete() {
  showBulkDeleteConfirm.value = false
  const ids = [...selectedRows.value].map(row => row._original.id)
  await handleProjectsDelete(ids)
  deselectAllRows()
}

function clearFilters() {
  search.value = ''
  tagFilter.value = []
}
</script>

<template>
  <Alert v-if="errorMessage" variant="danger">
    {{ errorMessage }}
  </Alert>

  <template v-else-if="loading">
    <Flex gap="s" column expand>
      <Flex :column="isBelowMedium" :x-between="!isBelowMedium" :x-start="isBelowMedium" y-center gap="s" expand>
        <ProjectFilters
          v-model:search="search"
          v-model:tag-filter="tagFilter"
          :tag-options="tagOptions"
          :expand="isBelowMedium"
          @clear-filters="clearFilters"
        />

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

          <Button v-if="canCreate" variant="accent" :expand="isBelowMedium" loading>
            <template #start>
              <Icon name="ph:plus" />
            </template>
            Add Project
          </Button>
        </Flex>
      </Flex>

      <TableSkeleton :columns="3" :rows="10" :show-actions="canManageResource" />
    </Flex>
  </template>

  <Flex v-else gap="s" column expand>
    <Flex :column="isBelowMedium" :x-between="!isBelowMedium" :x-start="isBelowMedium" y-center gap="s" expand>
      <ProjectFilters
        v-model:search="search"
        v-model:tag-filter="tagFilter"
        :tag-options="tagOptions"
        :expand="isBelowMedium"
        @clear-filters="clearFilters"
      />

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
          {{ isFiltered ? `Filtered ${filteredCount}` : `Total ${totalCount}` }}
        </span>

        <Button v-if="canCreate" variant="accent" :expand="isBelowMedium" @click="openAddProjectForm">
          <template #start>
            <Icon name="ph:plus" />
          </template>
          Add Project
        </Button>
      </Flex>
    </Flex>

    <TableContainer>
      <Table.Root v-if="rows && rows.length > 0" separate-cells :loading="loading" class="mb-l">
        <template #header>
          <th v-if="canManageResource" class="vui-table-interactive-cell" />
          <Table.Head v-for="header in headers.filter(h => h.label !== '_original' && h.label !== 'id')" :key="header.label" sort :header />
          <Table.Head
            v-if="canManageResource"
            key="actions"
            :header="{ label: 'Actions',
                       sortToggle: () => {} }"
          />
        </template>

        <template #body>
          <tr v-for="project in rows" :key="project._original.id" class="clickable-row">
            <Table.SelectRow v-if="canManageResource" :row="project as any" />
            <Table.Cell @click="viewProject(project._original as QueryProject)">
              <Flex gap="xs" y-center>
                <span class="text-s">{{ project.Title }}</span>
                <GitHubLink
                  v-if="project._original.github"
                  :github="project._original.github"
                  :show-icon="true"
                  :hide-repo="true"
                  small
                  @click.stop
                />
              </Flex>
            </Table.Cell>
            <Table.Cell @click="viewProject(project._original as QueryProject)">
              <Flex v-if="project.Tags && project.Tags.length > 0" expand gap="xxs">
                <Badge
                  v-for="tag in project.Tags"
                  :key="tag"
                  variant="neutral"
                  outline
                  class="table-tag"
                >
                  {{ tag }}
                </Badge>
              </Flex>
              <span v-else class="text-color-light text-s">No tags</span>
            </Table.Cell>
            <Table.Cell @click="viewProject(project._original as QueryProject)">
              <UserLink v-if="project.Owner" :user-id="project.Owner" show-avatar class="text-s" />
              <span v-else class="text-color-light text-s">No owner</span>
            </Table.Cell>
            <Table.Cell v-if="canManageResource" @click.stop>
              <AdminActions
                resource-type="projects"
                :item="project._original"
                button-size="s"
                @edit="(item) => openEditProjectForm(item as QueryProject)"
                @delete="(item) => handleProjectsDelete([(item as QueryProject).id])"
              />
            </Table.Cell>
          </tr>
        </template>

        <template v-if="filteredData.length > adminTablePerPage" #pagination>
          <Pagination :pagination="pagination" @change="setPage" />
        </template>
      </Table.Root>
    </TableContainer>

    <Flex v-if="!loading && (!rows || rows.length === 0)" expand>
      <Alert variant="info" class="w-100">
        No projects found
      </Alert>
    </Flex>
  </Flex>

  <ProjectDetails
    v-model:is-open="showProjectDetails"
    :project="selectedProject"
    @edit="handleEditFromDetails"
    @delete="(item) => handleProjectsDelete([item.id])"
  />

  <ProjectForm
    v-model:open="showProjectForm"
    :project="selectedProject"
    :is-edit-mode="isEditMode"
    :save-loading="saveLoading"
    :delete-loading="deleteLoading"
    @save="handleProjectSave"
    @delete="(projectId) => handleProjectsDelete([projectId])"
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
    :description="`Are you sure you want to delete ${selectedRows.length} projects? This action cannot be undone.`"
    confirm-text="Delete"
    cancel-text="Cancel"
    :destructive="true"
    @cancel="showBulkDeleteConfirm = false"
    @confirm="handleBulkDelete"
  />
</template>

<style scoped lang="scss">
.mb-l {
  margin-bottom: var(--space-l);
}
.w-100 {
  width: 100%;
}
td {
  vertical-align: middle;
}
.clickable-row:hover {
  td {
    cursor: pointer;
    background-color: var(--color-bg-raised);
  }
}
</style>
