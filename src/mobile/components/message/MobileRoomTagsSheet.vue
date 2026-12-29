<template>
  <van-popup
    :show="show"
    position="bottom"
    round
    teleport="body"
    :style="{ maxHeight: '70dvh' }"
    data-test="mobile-room-tags-sheet"
    @update:show="emit('update:show', $event)">
    <div class="flex flex-col gap-14px p-16px pb-24px">
      <div class="flex items-center justify-between">
        <span class="text-16px font-semibold text-[--tjg-text-primary]">{{ t('room_tags.title') }}</span>
        <button
          type="button"
          class="w-28px h-28px flex items-center justify-center border-0 bg-transparent"
          :aria-label="t('common.close')"
          @click="emit('update:show', false)">
          <svg class="w-18px h-18px color-[--tjg-text-secondary]" aria-hidden="true"><use href="#close"></use></svg>
        </button>
      </div>

      <!-- 已添加标签 -->
      <div class="flex flex-wrap gap-8px" data-test="mobile-room-tags-list">
        <MobileAsyncState
          v-if="visibleTags.length === 0"
          state="empty"
          :empty-text="t('room_tags.empty')"
          min-height="48px"
          test-id="mobile-room-tags" />
        <button
          v-for="tag in visibleTags"
          :key="tag.name"
          type="button"
          class="flex items-center gap-4px px-10px py-5px rounded-full border border-[--tjg-border-default] bg-[--tjg-surface-panel-muted] text-13px text-[--tjg-text-primary]"
          data-test="mobile-room-tag-chip"
          @click="handleRemove(tag.name)">
          <span>{{ tag.name }}</span>
          <svg class="w-12px h-12px" aria-hidden="true"><use href="#close"></use></svg>
        </button>
      </div>

      <!-- 推荐标签 -->
      <div class="flex flex-col gap-8px">
        <span class="text-12px text-[--tjg-text-tertiary]">{{ t('room_tags.suggested') }}</span>
        <div class="flex flex-wrap gap-8px">
          <button
            v-for="name in suggestedTags"
            :key="name"
            type="button"
            :disabled="updating || hasTag(name)"
            class="px-10px py-5px rounded-full border-0 bg-[--tjg-color-primary-100] text-13px color-[--tjg-color-primary-600] disabled:opacity-40"
            data-test="mobile-room-tag-suggested"
            @click="handleAdd(name)">
            + {{ name }}
          </button>
        </div>
      </div>

      <!-- 自定义标签输入 -->
      <div class="flex items-center gap-8px">
        <van-field
          v-model="newTagName"
          class="flex-1 rounded-8px bg-[--tjg-surface-panel-muted]"
          :placeholder="t('room_tags.add_placeholder')"
          :maxlength="32"
          data-test="mobile-room-tags-input"
          @keyup.enter="handleAdd(newTagName)" />
        <van-button
          size="small"
          type="primary"
          :loading="updating"
          data-test="mobile-room-tags-add"
          @click="handleAdd(newTagName)">
          {{ t('room_tags.add') }}
        </van-button>
      </div>
    </div>
  </van-popup>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoomTags } from '@/composables/room/useRoomTags'
import MobileAsyncState from '@/mobile/components/common/MobileAsyncState.vue'
import { SESSION_ARCHIVE_TAG } from '@/stores/domains/chat/archive'

defineOptions({
  name: 'MobileRoomTagsSheet'
})

const props = defineProps<{
  show: boolean
  roomId: string | null
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
}>()

const { t } = useI18n()
const newTagName = ref('')

const { tags, updating, load, addTag, removeTag, hasTag, SUGGESTED_TAGS } = useRoomTags({
  roomId: () => props.roomId
})

/** 归档标签是内部状态标记，不在普通标签管理面板展示，避免误删导致归档丢失 */
const visibleTags = computed(() => tags.value.filter((tag) => tag.name !== SESSION_ARCHIVE_TAG))
const suggestedTags = SUGGESTED_TAGS.filter((name) => name !== SESSION_ARCHIVE_TAG)

watch(
  () => [props.show, props.roomId] as const,
  ([show, roomId]) => {
    if (!show || !roomId) return
    newTagName.value = ''
    void load()
  },
  { immediate: true }
)

const handleAdd = async (name: string) => {
  const trimmed = name.trim()
  if (!trimmed || updating.value || trimmed === SESSION_ARCHIVE_TAG) return
  const ok = await addTag(trimmed)
  if (ok) newTagName.value = ''
}

const handleRemove = async (name: string) => {
  if (updating.value || name === SESSION_ARCHIVE_TAG) return
  await removeTag(name)
}
</script>
