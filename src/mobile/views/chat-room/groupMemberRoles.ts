import { showConfirmDialog } from 'vant'
import type { MatrixRoomMember } from '@/stores/domains/chat/group/types'

// group store 的 roleId 使用 0 群主 / 1 管理员 / 2 普通成员，与 RoleEnum 取值不同
export const ROLE_ID_OWNER = 0
export const ROLE_ID_ADMIN = 1
export const ROLE_ID_NORMAL_MEMBER = 2

export type MemberAction = 'set-admin' | 'revoke-admin' | 'remove'

export interface MemberActionItem {
  name: string
  value?: MemberAction
  disabled?: boolean
  subname?: string
}

/** 是否为群主成员。 */
export const isOwnerMember = (member: MatrixRoomMember) => {
  return member.roleId === ROLE_ID_OWNER || member.isCreator || member.powerLevel >= 100
}

/** 是否为管理员（非群主）。 */
export const isAdminMember = (member: MatrixRoomMember) => {
  return !isOwnerMember(member) && (member.roleId === ROLE_ID_ADMIN || member.isModerator || member.powerLevel >= 50)
}

/** 归一化成员权限等级，用于比较是否可管理目标成员。 */
export const memberPower = (member: MatrixRoomMember) => {
  if (isOwnerMember(member)) return 100
  if (isAdminMember(member)) return Math.max(50, member.powerLevel || 0)
  return member.powerLevel || 0
}

/** 生成成员角色展示的 i18n key。 */
export const memberRoleKey = (member: MatrixRoomMember) => {
  if (isOwnerMember(member)) return 'home.manage_group_member.role_owner'
  if (isAdminMember(member)) return 'home.manage_group_member.role_admin'
  return ''
}

/** 弹出成员操作二次确认框，用户取消时返回 false。 */
export const confirmMemberAction = async (
  t: (key: string, named?: Record<string, string | number>) => string,
  action: MemberAction,
  targetName: string
): Promise<boolean> => {
  const config: Record<MemberAction, { title: string; message: string }> = {
    'set-admin': {
      title: t('home.manage_group_member.confirm_set_admin_title'),
      message: t('home.manage_group_member.confirm_set_admin', { name: targetName })
    },
    'revoke-admin': {
      title: t('home.manage_group_member.confirm_revoke_admin_title'),
      message: t('home.manage_group_member.confirm_revoke_admin', { name: targetName })
    },
    remove: {
      title: t('home.manage_group_member.confirm_remove_title'),
      message: t('home.manage_group_member.remove_confirm', { count: 1 })
    }
  }
  try {
    await showConfirmDialog({
      title: config[action].title,
      message: config[action].message,
      confirmButtonText: t('home.manage_group_member.dialog_positive'),
      cancelButtonText: t('home.manage_group_member.dialog_negative')
    })
    return true
  } catch {
    return false
  }
}

/** 按当前用户权限生成成员操作菜单项。 */
export const buildMemberActions = (
  t: (key: string) => string,
  item: MatrixRoomMember,
  canManageRole: (target: MatrixRoomMember) => boolean,
  canModerate: (target: MatrixRoomMember) => boolean
): MemberActionItem[] => {
  const actions: MemberActionItem[] = []
  if (canManageRole(item)) {
    if (isAdminMember(item)) {
      actions.push({ name: t('home.manage_group_member.action_revoke_admin'), value: 'revoke-admin' })
    } else {
      actions.push({ name: t('home.manage_group_member.action_set_admin'), value: 'set-admin' })
    }
    actions.push({
      name: t('home.manage_group_member.action_transfer_owner'),
      disabled: true,
      subname: t('home.manage_group_member.transfer_owner_unsupported')
    })
  }
  if (canModerate(item)) {
    actions.push({ name: t('home.manage_group_member.action_remove'), value: 'remove' })
  }
  return actions
}
