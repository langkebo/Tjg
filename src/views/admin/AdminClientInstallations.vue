<template>
  <div class="admin-client-installations">
    <n-page-header :title="t('admin.clientInstallations.title')" :subtitle="t('admin.clientInstallations.subtitle')">
      <template #extra>
        <n-button data-testid="admin-client-installations-refresh" :loading="loading" @click="handleRefresh">
          {{ t('admin.common.refresh') }}
        </n-button>
      </template>
    </n-page-header>

    <n-alert :bordered="false" type="info" class="mt-16px">{{ t('admin.clientInstallations.hint') }}</n-alert>

    <n-card class="mt-16px">
      <n-space align="center" :wrap="true">
        <n-input
          v-model:value="userIdFilter"
          clearable
          data-testid="admin-client-installations-user-filter"
          :placeholder="t('admin.clientInstallations.userIdPlaceholder')"
          class="w-[320px]"
          @keyup.enter="handleSearch" />
        <n-button
          type="primary"
          data-testid="admin-client-installations-search"
          :loading="loading"
          @click="handleSearch">
          {{ t('admin.common.query') }}
        </n-button>
      </n-space>

      <n-alert
        v-if="error"
        data-testid="admin-client-installations-error"
        class="mt-16px"
        type="error"
        closable
        @close="error = null">
        {{ error }}
      </n-alert>

      <AdminTable
        class="mt-16px"
        remote
        :columns="columns"
        :data="installations"
        :loading="loading"
        :pagination="pagination"
        :row-key="(row: ClientInstallation) => row.install_id" />

      <div v-if="installations.length > 0" class="list-footer">
        {{ t('admin.clientInstallations.totalCount', { count: totalCount }) }}
      </div>
    </n-card>
  </div>
</template>

<script setup lang="ts">
import { type DataTableColumns, NAlert, NButton, NCard, NInput, NPageHeader, NPopconfirm, NSpace, NTag } from 'naive-ui'
import { computed, h, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AdminTable from '@/components/admin/AdminTable.vue'
import { useAdminClientInstallations } from '@/composables/admin'
import { useActionFeedback } from '@/composables/common/useActionFeedback'
import type { ClientInstallation } from '@/services/matrix/admin/AdminClientInstallationsService'

defineOptions({ name: 'AdminClientInstallations' })

const PAGE_SIZE = 50

const { t } = useI18n()
const { showFeedback } = useActionFeedback()
const { installations, totalCount, loading, revokingId, error, loadInstallations, revokeInstallation } =
  useAdminClientInstallations()

const userIdFilter = ref('')
const currentPage = ref(1)

function formatTime(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '-'
}

function statusLabel(status: string): string {
  if (status === 'active') return t('admin.clientInstallations.statusActive')
  if (status === 'revoked') return t('admin.clientInstallations.statusRevoked')
  return status || '-'
}

function statusTagType(status: string): 'success' | 'error' | 'default' {
  if (status === 'active') return 'success'
  if (status === 'revoked') return 'error'
  return 'default'
}

const pagination = computed(() => ({
  page: currentPage.value,
  pageSize: PAGE_SIZE,
  itemCount: totalCount.value,
  showSizePicker: false,
  onChange: (page: number) => {
    void handlePageChange(page)
  }
}))

const columns = computed<DataTableColumns<ClientInstallation>>(() => [
  {
    title: t('admin.clientInstallations.colInstallId'),
    key: 'install_id',
    width: 220,
    ellipsis: { tooltip: true }
  },
  {
    title: t('admin.clientInstallations.colUserId'),
    key: 'user_id',
    width: 220,
    ellipsis: { tooltip: true }
  },
  {
    title: t('admin.clientInstallations.colPlatform'),
    key: 'platform',
    width: 110
  },
  {
    title: t('admin.clientInstallations.colAppVersion'),
    key: 'app_version',
    width: 120
  },
  {
    title: t('admin.clientInstallations.colKeyId'),
    key: 'key_id',
    width: 180,
    ellipsis: { tooltip: true }
  },
  {
    title: t('admin.clientInstallations.colStatus'),
    key: 'status',
    width: 100,
    render: (row) => h(NTag, { size: 'small', type: statusTagType(row.status) }, () => statusLabel(row.status))
  },
  {
    title: t('admin.clientInstallations.colLastSeenAt'),
    key: 'last_seen_at',
    width: 180,
    render: (row) => formatTime(row.last_seen_at)
  },
  {
    title: t('admin.clientInstallations.colCreatedAt'),
    key: 'created_at',
    width: 180,
    render: (row) => formatTime(row.created_at)
  },
  {
    title: t('admin.common.actions'),
    key: 'actions',
    width: 120,
    render: (row) => {
      if (row.status !== 'active') return '-'
      return h(
        NPopconfirm,
        { onPositiveClick: () => handleRevoke(row.install_id) },
        {
          trigger: () =>
            h(
              NButton,
              {
                size: 'small',
                type: 'error',
                loading: revokingId.value === row.install_id,
                disabled: revokingId.value !== null,
                'data-testid': `admin-client-installations-revoke-${row.install_id}`
              },
              () => t('admin.clientInstallations.revoke')
            ),
          default: () => t('admin.clientInstallations.revokeConfirm')
        }
      )
    }
  }
])

async function handleSearch(): Promise<void> {
  currentPage.value = 1
  const ok = await loadInstallations({ userId: userIdFilter.value, offset: 0, limit: PAGE_SIZE })
  if (!ok) showFeedback(t('admin.clientInstallations.loadFailed'), 'error')
}

async function handleRefresh(): Promise<void> {
  currentPage.value = 1
  await loadInstallations({ userId: userIdFilter.value, offset: 0, limit: PAGE_SIZE })
}

async function handlePageChange(page: number): Promise<void> {
  currentPage.value = page
  await loadInstallations({ offset: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE })
}

async function handleRevoke(installId: string): Promise<void> {
  const ok = await revokeInstallation(installId)
  showFeedback(
    ok ? t('admin.clientInstallations.revokeSuccess') : t('admin.clientInstallations.revokeFailed'),
    ok ? 'success' : 'error'
  )
}

onMounted(() => {
  void loadInstallations({ offset: 0, limit: PAGE_SIZE })
})
</script>

<style scoped lang="scss">
@use '@/styles/scss/global/responsive.scss' as responsive;

.admin-client-installations {
  max-width: 1200px;
}

.mt-16px {
  margin-top: 16px;
}

.list-footer {
  margin-top: 12px;
  font-size: 12px;
  color: var(--tjg-text-secondary);
}

@media (prefers-reduced-motion: reduce) {
  .admin-client-installations {
    transition: none;
  }
}

@include responsive.down('md') {
  .mt-16px {
    margin-top: 12px;
  }
}
</style>
