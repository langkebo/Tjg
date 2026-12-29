<template>
  <van-popup
    :show="show"
    position="bottom"
    round
    teleport="body"
    :style="{ maxHeight: '70dvh' }"
    data-test="mobile-archived-sessions-sheet"
    @update:show="emit('update:show', $event)">
    <div class="flex flex-col gap-12px p-16px pb-24px">
      <div class="flex items-center justify-between">
        <span class="text-16px font-semibold text-[--tjg-text-primary]">{{ t('mobile_home.archived_sessions') }}</span>
        <button
          type="button"
          class="w-28px h-28px flex items-center justify-center border-0 bg-transparent"
          :aria-label="t('common.close')"
          @click="emit('update:show', false)">
          <svg class="w-18px h-18px color-[--tjg-text-secondary]" aria-hidden="true"><use href="#close"></use></svg>
        </button>
      </div>

      <MobileAsyncState
        v-if="list.length === 0"
        state="empty"
        :empty-text="t('mobile_home.archived_empty')"
        min-height="80px" />
      <div v-else class="flex flex-col gap-8px overflow-y-auto">
        <div
          v-for="item in list"
          :key="item.roomId"
          class="flex items-center gap-10px p-10px rounded-10px border border-[--tjg-border-default] bg-[--tjg-surface-panel]"
          data-test="mobile-archived-session-row">
          <img
            :src="AvatarUtils.getAvatarUrl(item.avatar || '', 80)"
            class="size-36px rounded-full object-cover"
            :alt="item.name"
            @error="($event.target as HTMLImageElement).src = '/logo.png'" />
          <span class="flex-1 min-w-0 truncate text-14px text-[--tjg-text-primary]">{{ item.name }}</span>
          <van-button
            size="small"
            type="primary"
            plain
            data-test="mobile-archived-session-restore"
            @click="emit('restore', item)">
            {{ t('mobile_home.restore') }}
          </van-button>
        </div>
      </div>
    </div>
  </van-popup>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import MobileAsyncState from '@/mobile/components/common/MobileAsyncState.vue'
import type { SessionItem } from '@/stores/domains/chat/chat'
import { AvatarUtils } from '@/utils/AvatarUtils'

defineOptions({
  name: 'MobileArchivedSessionsSheet'
})

const props = defineProps<{
  show: boolean
  sessions: SessionItem[]
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  restore: [item: SessionItem]
}>()

const { t } = useI18n()
const list = computed<SessionItem[]>(() => props.sessions ?? [])
</script>
