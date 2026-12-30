import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeKeyBackupInfo } from '@/services/matrix/crypto/__tests__/fixtures/keyBackup'
import SecureBackupDialog from '../SecureBackupDialog.vue'

const {
  showFeedbackMock,
  getKeyBackupInfoMock,
  setupKeyBackupMock,
  restoreFromBackupMock,
  deleteKeyBackupMock,
  waitForClientReadyMock,
  createRecoveryKeyFromPassphraseMock
} = vi.hoisted(() => ({
  showFeedbackMock: vi.fn(),
  getKeyBackupInfoMock: vi.fn(),
  setupKeyBackupMock: vi.fn(),
  restoreFromBackupMock: vi.fn(),
  deleteKeyBackupMock: vi.fn(),
  waitForClientReadyMock: vi.fn(),
  createRecoveryKeyFromPassphraseMock: vi.fn()
}))

vi.mock('@iconify/vue', () => ({
  Icon: {
    name: 'Icon',
    template: '<i data-test="icon" />',
    props: ['icon', 'width', 'color']
  }
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

vi.mock('@/composables/common/useActionFeedback', () => ({
  useActionFeedback: () => ({
    showFeedback: showFeedbackMock
  })
}))

vi.mock('@/composables/encryption', () => ({
  useEncryption: () => ({
    getKeyBackupInfo: getKeyBackupInfoMock,
    setupKeyBackup: setupKeyBackupMock,
    restoreFromBackup: restoreFromBackupMock,
    deleteKeyBackup: deleteKeyBackupMock
  })
}))

vi.mock('@/services/matrix/MatrixClientService', () => ({
  matrixClientService: {
    waitForClientReady: waitForClientReadyMock
  }
}))

vi.mock('@/services/matrix/crypto/MatrixCryptoService', () => ({
  matrixCryptoService: {
    createRecoveryKeyFromPassphrase: createRecoveryKeyFromPassphraseMock
  },
  default: {
    createRecoveryKeyFromPassphrase: createRecoveryKeyFromPassphraseMock
  }
}))

const mountComponent = (show = true) =>
  mount(SecureBackupDialog, {
    props: { show },
    global: {
      stubs: {
        Modal: {
          template: '<div><slot /></div>'
        },
        Spin: {
          template: '<div><slot /></div>'
        },
        Button: {
          emits: ['click'],
          template: '<button type="button" @click="$emit(\'click\')"><slot /></button>'
        },
        Input: true,
        Alert: true,
        Checkbox: true,
        Descriptions: {
          template: '<div><slot /></div>'
        },
        DescriptionsItem: {
          template: '<div><slot /></div>'
        },
        Popconfirm: {
          template: '<div><slot name="trigger" /><slot /></div>'
        },
        Tag: true,
        Divider: true
      }
    }
  })

describe('SecureBackupDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    getKeyBackupInfoMock.mockResolvedValue({
      version: 'backup-version-1',
      algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
      auth_data: {},
      count: 8
    })
    setupKeyBackupMock.mockResolvedValue('RECOVERY-KEY-123')
    restoreFromBackupMock.mockResolvedValue({ imported: 3, total: 3 })
    deleteKeyBackupMock.mockResolvedValue(undefined)
    waitForClientReadyMock.mockResolvedValue(undefined)
    createRecoveryKeyFromPassphraseMock.mockResolvedValue({
      encodedPrivateKey: 'RECOVERY-KEY-123',
      privateKey: new Uint8Array(32),
      keyInfo: {
        algorithm: 'm.secret_storage.v1.aes-hmac-sha2',
        iv: 'iv',
        mac: 'mac'
      }
    })
  })

  it('在首次打开时立即加载备份状态', async () => {
    const wrapper = mountComponent(true)
    const vm = wrapper.vm as unknown as {
      backupExists: boolean
      backupData: { id: string; algorithm: string; keyCount: number | null }
    }

    await flushPromises()

    expect(getKeyBackupInfoMock).toHaveBeenCalled()
    expect(vm.backupExists).toBe(true)
    expect(vm.backupData).toEqual({
      id: 'backup-version-1',
      algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
      keyCount: 8
    })
  })

  it('创建安全备份时使用真实恢复密钥和当前密码', async () => {
    const wrapper = mountComponent(false)
    const vm = wrapper.vm as unknown as {
      activeTab: 'status' | 'create' | 'restore'
      createStep: number
      recoveryKey: string
      currentPassword: string
      keySaved: boolean
      handleCreateBackup: () => Promise<void>
    }

    await wrapper.setProps({ show: true })
    vm.activeTab = 'create'
    vm.createStep = 1
    await flushPromises()

    expect(createRecoveryKeyFromPassphraseMock).toHaveBeenCalled()
    expect(vm.recoveryKey).toBe('RECOVERY-KEY-123')

    vm.keySaved = true
    vm.currentPassword = 'current-pass'
    await vm.handleCreateBackup()

    expect(waitForClientReadyMock).toHaveBeenCalledWith({ timeoutMs: 10000 })
    expect(setupKeyBackupMock).toHaveBeenCalledWith({
      password: 'current-pass',
      generatedKey: expect.objectContaining({
        encodedPrivateKey: 'RECOVERY-KEY-123'
      })
    })
    expect(showFeedbackMock).toHaveBeenCalledWith('encryption.secure_backup.create_success', 'success')
  })

  it('恢复和删除走统一服务链路，且不暴露后端不支持的校验入口', async () => {
    const wrapper = mountComponent(true)
    const vm = wrapper.vm as unknown as {
      backupData: { id: string; algorithm: string; keyCount: number | null }
      restoreRecoveryKey: string
      restoreResult: { success: boolean; imported: number } | null
      backupExists: boolean
      handleRestore: () => Promise<void>
      handleDelete: () => Promise<void>
    }

    await flushPromises()

    expect('handleVerify' in vm).toBe(false)
    expect('verifyResult' in vm).toBe(false)
    expect('handleAddKeys' in vm).toBe(false)
    expect(wrapper.find('button').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('encryption.secure_backup.verify_action')
    expect(wrapper.text()).not.toContain('encryption.secure_backup.add_keys_action')

    vm.restoreRecoveryKey = 'RECOVERY-KEY-123'
    await vm.handleRestore()
    expect(restoreFromBackupMock).toHaveBeenCalledWith('RECOVERY-KEY-123')
    expect(vm.restoreResult).toEqual({ success: true, imported: 3 })

    // Delete
    // After deletion, the next status load should find no backup
    getKeyBackupInfoMock.mockResolvedValue(null)

    await vm.handleDelete()
    await flushPromises()

    expect(deleteKeyBackupMock).toHaveBeenCalled()
    expect(vm.backupExists).toBe(false)
    expect(showFeedbackMock).toHaveBeenCalledWith('encryption.secure_backup.delete_success', 'success')
  })

  it('读取备份状态失败时显示错误态与重试，不显示「未开启备份」', async () => {
    getKeyBackupInfoMock.mockRejectedValue(new Error('offline'))
    const wrapper = mountComponent(true)
    await flushPromises()

    expect(wrapper.find('[data-testid="secure-backup-status-error"]').exists()).toBe(true)
    // 读取失败不能落成「未开启备份」，否则会诱导用户重新创建覆盖
    expect(wrapper.find('.no-backup').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('encryption.secure_backup.no_backup_desc')
  })

  it('错误态点击重试后恢复真实备份状态', async () => {
    getKeyBackupInfoMock.mockRejectedValueOnce(new Error('offline'))
    const wrapper = mountComponent(true)
    await flushPromises()
    expect(wrapper.find('[data-testid="secure-backup-status-error"]').exists()).toBe(true)

    getKeyBackupInfoMock.mockResolvedValueOnce(
      makeKeyBackupInfo({
        version: 'backup-version-1',
        algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
        authData: {},
        count: 8
      })
    )
    await wrapper.find('[data-testid="secure-backup-status-retry"]').trigger('click')
    await flushPromises()

    const vm = wrapper.vm as unknown as { backupExists: boolean }
    expect(wrapper.find('[data-testid="secure-backup-status-error"]').exists()).toBe(false)
    expect(vm.backupExists).toBe(true)
  })
})
