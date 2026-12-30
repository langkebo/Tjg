<template>
  <div
    @click="emit('toggle')"
    class="hover-box"
    role="button"
    :aria-label="
      active ? t('components.actionBar.always_on_top.enabled') : t('components.actionBar.always_on_top.disabled')
    ">
    <n-popover trigger="hover">
      <template #trigger>
        <svg
          v-if="active"
          :class="[iconColor !== '' ? `color-${iconColor}` : 'color-[--tjg-text-secondary]']"
          class="size-14px outline-none cursor-pointer"
          aria-hidden="true">
          <use href="#onTop"></use>
        </svg>
        <svg
          v-else
          :class="[iconColor !== '' ? `color-${iconColor}` : 'color-[--tjg-text-secondary]']"
          class="size-16px outline-none cursor-pointer"
          aria-hidden="true">
          <use href="#notOnTop"></use>
        </svg>
      </template>
      <span v-if="active">{{ t('components.actionBar.always_on_top.enabled') }}</span>
      <span v-else>{{ t('components.actionBar.always_on_top.disabled') }}</span>
    </n-popover>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'

withDefaults(defineProps<{ active: boolean; iconColor?: string }>(), { iconColor: '' })
const emit = defineEmits<{ toggle: [] }>()
const { t } = useI18n()
</script>
