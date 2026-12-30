import { useDebounceFn } from '@vueuse/core'
import { type Ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  readSpaceWorkbenchSearch,
  readSpaceWorkbenchSessionEngagementFilter,
  readSpaceWorkbenchSessionSort,
  readSpaceWorkbenchSessionTypeFilter,
  WORKBENCH_SESSION_ENGAGEMENT_FILTERS,
  WORKBENCH_SESSION_SORTS,
  WORKBENCH_SESSION_TYPE_FILTERS,
  type WorkbenchSessionEngagementFilter,
  type WorkbenchSessionSort,
  type WorkbenchSessionTypeFilter
} from '@/router/spaceNavigation'

type UseWorkbenchSessionQuerySyncOptions = {
  routeName: string
  searchKeyword: Ref<string>
  sessionTypeFilter: Ref<WorkbenchSessionTypeFilter>
  sessionEngagementFilter?: Ref<WorkbenchSessionEngagementFilter>
  sessionSort: Ref<WorkbenchSessionSort>
  setSearchKeyword: (value: string) => void
  setSessionTypeFilter: (value: WorkbenchSessionTypeFilter) => void
  setSessionEngagementFilter?: (value: WorkbenchSessionEngagementFilter) => void
  setSessionSort: (value: WorkbenchSessionSort) => void
  debounceMs?: number
}

export function useWorkbenchSessionQuerySync(options: UseWorkbenchSessionQuerySyncOptions) {
  const route = useRoute()
  const router = useRouter()

  const syncSessionQuery = async (
    overrides: {
      search?: string
      type?: WorkbenchSessionTypeFilter
      engagement?: WorkbenchSessionEngagementFilter
      sort?: WorkbenchSessionSort
    } = {}
  ) => {
    if (route.name !== options.routeName) return

    const nextSearch = (overrides.search ?? options.searchKeyword.value).trim()
    const nextType = overrides.type ?? options.sessionTypeFilter.value
    const nextEngagement =
      overrides.engagement ?? options.sessionEngagementFilter?.value ?? WORKBENCH_SESSION_ENGAGEMENT_FILTERS.all
    const nextSort = overrides.sort ?? options.sessionSort.value
    const currentSearch = readSpaceWorkbenchSearch(route.query)
    const currentType = readSpaceWorkbenchSessionTypeFilter(route.query)
    const currentEngagement = readSpaceWorkbenchSessionEngagementFilter(route.query)
    const currentSort = readSpaceWorkbenchSessionSort(route.query)

    if (
      currentSearch === nextSearch &&
      currentType === nextType &&
      currentEngagement === nextEngagement &&
      currentSort === nextSort
    ) {
      return
    }

    // 显式构造 query 并先删除受管键，避免旧数组（如 type=group&type=single）或残留空值被继续保留
    const nextQuery: Record<string, string> = {}
    for (const [key, value] of Object.entries(route.query)) {
      if (['search', 'type', 'engagement', 'sort'].includes(key)) continue
      if (typeof value === 'string') {
        nextQuery[key] = value
      } else if (Array.isArray(value)) {
        const first = value.find((item): item is string => typeof item === 'string')
        if (first !== undefined) nextQuery[key] = first
      }
    }
    if (nextSearch) nextQuery.search = nextSearch
    if (nextType !== WORKBENCH_SESSION_TYPE_FILTERS.all) nextQuery.type = nextType
    if (nextEngagement !== WORKBENCH_SESSION_ENGAGEMENT_FILTERS.all) nextQuery.engagement = nextEngagement
    if (nextSort !== WORKBENCH_SESSION_SORTS.recent) nextQuery.sort = nextSort

    await router.replace({
      name: options.routeName,
      params: route.params,
      query: nextQuery
    })
  }

  const debouncedSyncSearchKeyword = useDebounceFn((value: string) => {
    void syncSessionQuery({ search: value.trim() })
  }, options.debounceMs ?? 300)

  watch(
    () => route.query.search,
    (value) => {
      const nextSearch = readSpaceWorkbenchSearch({ search: value })
      if (nextSearch !== options.searchKeyword.value) {
        options.setSearchKeyword(nextSearch)
      }
    },
    { immediate: true }
  )

  watch(
    () => route.query.type,
    (value) => {
      const nextType = readSpaceWorkbenchSessionTypeFilter({ type: value })
      if (nextType !== options.sessionTypeFilter.value) {
        options.setSessionTypeFilter(nextType)
      }
    },
    { immediate: true }
  )

  if (options.sessionEngagementFilter && options.setSessionEngagementFilter) {
    const engagementRef = options.sessionEngagementFilter
    const setEngagement = options.setSessionEngagementFilter

    watch(
      () => route.query.engagement,
      (value) => {
        const nextEngagement = readSpaceWorkbenchSessionEngagementFilter({ engagement: value })
        if (nextEngagement !== engagementRef.value) {
          setEngagement(nextEngagement)
        }
      },
      { immediate: true }
    )

    watch(engagementRef, (value) => {
      void syncSessionQuery({ engagement: value })
    })
  }

  watch(
    () => route.query.sort,
    (value) => {
      const nextSort = readSpaceWorkbenchSessionSort({ sort: value })
      if (nextSort !== options.sessionSort.value) {
        options.setSessionSort(nextSort)
      }
    },
    { immediate: true }
  )

  watch(options.searchKeyword, (value) => {
    debouncedSyncSearchKeyword(value)
  })

  watch(options.sessionTypeFilter, (value) => {
    void syncSessionQuery({ type: value })
  })

  watch(options.sessionSort, (value) => {
    void syncSessionQuery({ sort: value })
  })

  return {
    syncSessionQuery
  }
}
