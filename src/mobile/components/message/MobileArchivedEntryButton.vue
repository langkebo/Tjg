<template>
  <van-button
    round
    plain
    size="small"
    class="relative after:absolute after:-inset-6px after:content-['']"
    :aria-label="t('mobile_home.archived_sessions')"
    data-test="archived-sessions-entry"
    @click="emit('open')">
    <svg class="w-16px h-16px" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M3 4h18v4H3V4zm2 6h14v10H5V10zm4 3v2h6v-2H9z" />
    </svg>
  </van-button>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'

defineOptions({
  name: 'MobileArchivedEntryButton'
})

const emit = defineEmits<{
  open: []
}>()

const { t } = useI18n()
</script>
