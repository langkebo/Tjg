<template>
  <!-- 系统消息 -->
  <main class="w-full flex-center h-62px">
    <p class="select-none cursor-default text-(12px --tjg-text-tertiary)">
      {{ text }}
    </p>
  </main>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useGroupStore } from '@/stores/domains/chat/group'

const props = defineProps<{
  body: string | Record<string, unknown>
  fromUserUid?: string
  message?: { roomId?: string }
}>()

const { t } = useI18n()

const payload = computed<Record<string, unknown>>(() => {
  const body = props.body
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body)
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
    } catch {
      // 普通文本直接展示
    }
    return { content: body }
  }
  return (body ?? {}) as Record<string, unknown>
})

const resolveName = (uid: string, fallback: string): string => {
  if (!uid) return fallback || '--'
  const roomId = props.message?.roomId
  const member = roomId ? useGroupStore().getUser(roomId, uid) : undefined
  return member?.displayName || member?.name || fallback || uid
}

const text = computed(() => {
  const data = payload.value
  const membership = typeof data.membership === 'string' ? data.membership : ''
  const content = typeof data.content === 'string' ? data.content : ''

  if (!membership) {
    if (typeof props.body === 'string') return content
    return content && content !== '{}'
      ? content
      : t('message.system_message.unknown', { name: props.fromUserUid ?? '--' })
  }

  const senderId = typeof data.sender === 'string' ? data.sender : (props.fromUserUid ?? '')
  const targetId = typeof data.targetUserId === 'string' ? data.targetUserId : ''
  const targetName = resolveName(targetId, typeof data.displayname === 'string' ? data.displayname : '')
  const senderName = resolveName(senderId, '')
  const selfAction = !senderId || senderId === targetId

  switch (membership) {
    case 'join':
      return selfAction
        ? t('message.system_message.join', { name: targetName })
        : t('message.system_message.join_by', { name: targetName, sender: senderName })
    case 'invite':
      return t('message.system_message.invite', { name: targetName, sender: senderName })
    case 'leave':
      return selfAction
        ? t('message.system_message.leave', { name: targetName })
        : t('message.system_message.remove', { name: targetName, sender: senderName })
    case 'ban':
      return t('message.system_message.ban', { name: targetName, sender: senderName })
    case 'knock':
      return t('message.system_message.knock', { name: targetName })
    default:
      return content || t('message.system_message.unknown', { name: targetName })
  }
})
</script>
