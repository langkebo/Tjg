<template>
  <button
    type="button"
    class="space-card"
    :class="{
      'space-card--active': active,
      'space-card--compact': compact
    }"
    @click="emit('click')"
    @mouseenter="hovered = true"
    @mouseleave="hovered = false">
    <n-badge :dot="item.isPinned ?? false" color="var(--tjg-color-warning-500)" :offset="[-4, 4]">
      <div class="space-card__avatar">
        <n-avatar
          v-if="item.avatarUrl"
          :size="compact ? 36 : 40"
          :src="AvatarUtils.getAvatarUrl(item.avatarUrl)"
          round
          class="space-card__img" />
        <div v-else class="space-card__initials" :style="{ background: avatarColor }">
          {{ initials }}
        </div>
        <div v-if="item.unreadCount" class="space-card__unread-badge">
          {{ item.unreadCount > 99 ? '99+' : item.unreadCount }}
        </div>
      </div>
    </n-badge>
    <div class="space-card__content">
      <!-- 上行：空间名称 + 快速操作按钮 -->
      <div class="space-card__title-row">
        <span class="space-card__name">{{ item.name }}</span>
        <n-flex v-if="hovered && !active" :size="2" align="center" class="space-card__quick-actions" @click.stop>
          <n-tooltip trigger="hover">
            <template #trigger>
              <button
                type="button"
                class="space-card__action-btn"
                :aria-label="item.isPinned ? t('space.unpin_space') : t('space.pin_space')"
                @click.stop="emit('pin', item.spaceId)">
                <svg class="size-12px" aria-hidden="true">
                  <use :href="item.isPinned ? '#unpin' : '#pin'" />
                </svg>
              </button>
            </template>
            {{ item.isPinned ? t('space.unpin_space') : t('space.pin_space') }}
          </n-tooltip>
          <n-tooltip trigger="hover">
            <template #trigger>
              <button
                type="button"
                class="space-card__action-btn"
                :aria-label="t('space.settings')"
                @click.stop="emit('settings', item.spaceId)">
                <svg class="size-12px" aria-hidden="true">
                  <use href="#settings" />
                </svg>
              </button>
            </template>
            {{ t('space.settings') }}
          </n-tooltip>
          <n-tooltip trigger="hover">
            <template #trigger>
              <button
                type="button"
                class="space-card__action-btn"
                :aria-label="t('space.leave_space')"
                @click.stop="emit('leave', item.spaceId)">
                <svg class="size-12px" aria-hidden="true">
                  <use href="#logout" />
                </svg>
              </button>
            </template>
            {{ t('space.leave_space') }}
          </n-tooltip>
          <n-tooltip trigger="hover">
            <template #trigger>
              <button
                type="button"
                class="space-card__action-btn space-card__action-btn--danger"
                :aria-label="t('space.delete_space')"
                @click.stop="emit('delete', item.spaceId)">
                <svg class="size-12px" aria-hidden="true">
                  <use href="#delete" />
                </svg>
              </button>
            </template>
            {{ t('space.delete_space') }}
          </n-tooltip>
        </n-flex>
        <span v-else-if="!compact && item.memberCount" class="space-card__member-count">
          {{ item.memberCount }} {{ t('space.members') }}
        </span>
      </div>
      <!-- 下行：主题/状态 + 元信息 -->
      <div class="space-card__desc-row">
        <n-flex align="center" :gap="4" class="min-w-0 flex-1">
          <span
            v-if="item.statusText"
            class="space-card__status-pill"
            :class="[
              item.statusTone ? `space-card__status-pill--${item.statusTone}` : 'space-card__status-pill--neutral'
            ]">
            {{ item.statusText }}
          </span>
          <span v-if="!compact && item.topic" class="space-card__topic">{{ item.topic }}</span>
          <span v-else-if="item.visibilityText" class="space-card__visibility">{{ item.visibilityText }}</span>
          <span v-else-if="!compact && item.childCount" class="space-card__meta">
            {{ item.childCount }} {{ t('space.rooms') }}
          </span>
          <span v-else class="space-card__placeholder">--</span>
        </n-flex>
      </div>
    </div>
  </button>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { AvatarUtils } from '@/utils/AvatarUtils'
import type { SpaceListItem } from './SpaceListPane.vue'

const props = defineProps<{
  item: SpaceListItem
  active: boolean
  compact?: boolean
}>()

const emit = defineEmits<{
  click: []
  pin: [spaceId: string]
  settings: [spaceId: string]
  leave: [spaceId: string]
  delete: [spaceId: string]
}>()

const { t } = useI18n()
const hovered = ref(false)

const initials = computed(() => (props.item.name || '').slice(0, 2).toUpperCase() || '?')

const avatarColor = computed(() => {
  let hash = 0
  for (let i = 0; i < props.item.spaceId.length; i++) {
    hash = props.item.spaceId.charCodeAt(i) + ((hash << 5) - hash)
  }
  const hue = Math.abs(hash) % 360
  // 32% 亮度保证白色首字母在任意色相下都满足 WCAG AA（4.5:1）；
  // 55% 会在偏绿/偏黄等高明度色相上低于阈值（axe color-contrast）。
  return `hsl(${hue}, 45%, 32%)`
})
</script>

<style scoped lang="scss" src="./SpaceListItemCard.scss"></style>
