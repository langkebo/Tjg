<template>
  <div class="session-menu-grid">
    <button type="button" class="session-menu-grid__item" data-test="session-menu-delete" @click="emit('delete')">
      {{ t('mobile_home.menu.delete') }}
    </button>
    <button type="button" class="session-menu-grid__item" data-test="session-menu-pin" @click="emit('toggleTop')">
      {{ item?.top ? t('mobile_home.menu.unpin') : t('mobile_home.menu.pintop') }}
    </button>
    <button
      type="button"
      class="session-menu-grid__item"
      data-test="session-menu-read"
      @click="emit('toggleRead', (item?.unreadCount ?? 0) > 0)">
      {{ (item?.unreadCount ?? 0) > 0 ? t('mobile_home.menu.read') : t('mobile_home.menu.unread') }}
    </button>
    <button type="button" class="session-menu-grid__item" data-test="session-menu-mute" @click="emit('toggleMute')">
      {{ muted ? t('mobile_home.menu.unmute') : t('mobile_home.menu.mute') }}
    </button>
    <button type="button" class="session-menu-grid__item" data-test="session-menu-tags" @click="emit('toggleTags')">
      {{ t('mobile_home.menu.tags') }}
    </button>
    <button
      type="button"
      class="session-menu-grid__item"
      data-test="session-menu-archive"
      @click="emit('toggleArchive')">
      {{ archived ? t('mobile_home.menu.unarchive') : t('mobile_home.menu.archive') }}
    </button>
    <button
      v-if="item?.type === RoomTypeEnum.SINGLE"
      type="button"
      class="session-menu-grid__item"
      data-test="session-menu-private"
      @click="emit('togglePrivate')">
      {{ isPrivate ? t('home.secret_chat.unmark_private') : t('home.secret_chat.mark_private') }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { NotificationTypeEnum, RoomTypeEnum } from '@/enums'
import type { SessionItem } from '@/stores/domains/chat/chat'

defineOptions({
  name: 'MobileSessionMenu'
})

const props = defineProps<{
  item: SessionItem | null
  isPrivate: boolean
  archived: boolean
}>()

const emit = defineEmits<{
  delete: []
  toggleTop: []
  toggleRead: [markAsRead: boolean]
  toggleMute: []
  toggleTags: []
  toggleArchive: []
  togglePrivate: []
}>()

const { t } = useI18n()

const muted = computed(() => props.item?.muteNotification === NotificationTypeEnum.NOT_DISTURB)
</script>

<style scoped lang="scss">
.session-menu-grid {
  display: grid;
  grid-template-columns: repeat(3, auto);
  justify-items: center;
  align-items: center;
  gap: 12px 22px;
  padding: 16px 20px;
  font-size: 15px;
  white-space: nowrap;
}

.session-menu-grid__item {
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  transition: opacity var(--tjg-motion-duration-fast) var(--tjg-motion-ease-standard);
}

.session-menu-grid__item:active {
  opacity: 0.6;
}

@media (prefers-reduced-motion: reduce) {
  .session-menu-grid__item {
    transition: none;
  }
}
</style>
