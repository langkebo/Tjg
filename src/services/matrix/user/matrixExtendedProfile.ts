import { extractErrorHttpStatus, isMatrixErrcode } from '@/common/errors'
import type { MatrixClient } from '@/services/matrix/sdk'
import { createLogger } from '@/utils/Logger'
import { safeGet } from '../MatrixRequestHelper'
import { PREFIX_UNSTABLE } from '../paths/prefixes'

const logger = createLogger('MatrixExtendedProfile')

/** MSC4133 扩展资料中本项目会展示/编辑的已知字段。 */
const EXTENDED_PROFILE_FIELDS = [
  'sex',
  'resume',
  'region',
  'birthday',
  'displayBirthdayTag',
  'displayAge',
  'displayConstellation'
] as const

/** 扩展资料中允许出现的嵌套对象值（MSC4133 自定义字段内容不定）。 */
type ExtendedProfileObject = { [key: string]: unknown }

/** MSC4133 扩展资料文档结构。 */
export interface MatrixExtendedProfile {
  sex?: number
  resume?: string
  region?: string
  birthday?: string
  displayBirthdayTag?: boolean
  displayAge?: boolean
  displayConstellation?: boolean
  [key: string]: string | number | boolean | null | undefined | ExtendedProfileObject | Array<unknown>
}

/** 服务端不支持扩展资料接口时抛出，供上层降级。 */
export class ExtendedProfileUnsupportedError extends Error {
  code = 'EXTENDED_PROFILE_UNSUPPORTED'

  constructor(message = 'Extended profile is not supported by the server') {
    super(message)
    this.name = 'ExtendedProfileUnsupportedError'
  }
}

function isUnsupportedExtendedProfileError(err: unknown): boolean {
  return isMatrixErrcode(err, 'M_UNRECOGNIZED') || extractErrorHttpStatus(err) === 501
}

function isMissingExtendedProfileError(err: unknown): boolean {
  return extractErrorHttpStatus(err) === 404 || isMatrixErrcode(err, 'M_NOT_FOUND')
}

function hasKnownExtendedProfileField(profile: MatrixExtendedProfile): boolean {
  return EXTENDED_PROFILE_FIELDS.some((field) => profile[field] !== undefined)
}

/**
 * 读取 MSC4133 整包扩展资料文档（稳定版 v3 profile 未合并扩展字段时的兜底）。
 * 端点不可用或返回异常时返回 null，由调用方保留基础资料响应。
 */
async function fetchExtendedProfileDocument(userId: string): Promise<MatrixExtendedProfile | null> {
  try {
    const response = await safeGet<unknown>(`/uk.tcpip.msc4133/profile/${encodeURIComponent(userId)}`, undefined, {
      prefix: PREFIX_UNSTABLE
    })
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      return null
    }
    return response as MatrixExtendedProfile
  } catch (err) {
    if (isUnsupportedExtendedProfileError(err) || isMissingExtendedProfileError(err)) {
      logger.info(`扩展资料整包端点不可用，保留基础资料响应: ${userId}`)
      return null
    }
    logger.warn(`读取扩展资料整包端点失败，保留基础资料响应: ${userId}, ${err}`)
    return null
  }
}

/**
 * 获取用户扩展资料（个性签名、地区、生日等自定义字段）。
 * 服务器未实现该接口或资料不存在时统一返回空对象，不抛出。
 */
export async function fetchMatrixExtendedProfile(client: MatrixClient, userId: string): Promise<MatrixExtendedProfile> {
  try {
    const profileManager = client.getProfileManager()
    const response = await profileManager.getExtendedProfile(userId)
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      return {}
    }
    const baseProfile = response as MatrixExtendedProfile
    if (hasKnownExtendedProfileField(baseProfile)) {
      return baseProfile
    }
    const extendedDocument = await fetchExtendedProfileDocument(userId)
    if (!extendedDocument) {
      return baseProfile
    }
    return { ...extendedDocument, ...baseProfile }
  } catch (err) {
    if (isUnsupportedExtendedProfileError(err)) {
      logger.info(`服务器不支持扩展资料接口，返回空对象: ${userId}`)
      return {}
    }
    if (isMissingExtendedProfileError(err)) {
      logger.info(`扩展资料不存在，返回空对象: ${userId}`)
      return {}
    }
    logger.error(`获取扩展资料失败: ${userId}, ${err}`)
    throw err
  }
}

/**
 * 设置目标用户的单个扩展资料字段。
 * 服务器不支持该接口时抛出 ExtendedProfileUnsupportedError，供上层降级。
 */
export async function setMatrixExtendedProfileField(
  client: MatrixClient,
  userId: string,
  keyName: string,
  value: unknown
): Promise<void> {
  try {
    const profileManager = client.getProfileManager()
    await profileManager.setExtendedProfilePropertyForUser(userId, keyName, value)
    logger.info(`设置扩展资料字段成功: ${userId}/${keyName}`)
  } catch (err) {
    if (isUnsupportedExtendedProfileError(err)) {
      throw new ExtendedProfileUnsupportedError()
    }
    logger.error(`设置扩展资料字段失败: ${userId}/${keyName}, ${err}`)
    throw err
  }
}

/**
 * 删除目标用户的单个扩展资料字段。
 * 字段本就不存在时视为成功（幂等）；服务器不支持时抛 ExtendedProfileUnsupportedError。
 */
export async function deleteMatrixExtendedProfileField(
  client: MatrixClient,
  userId: string,
  keyName: string
): Promise<void> {
  try {
    const profileManager = client.getProfileManager()
    await profileManager.deleteExtendedProfilePropertyForUser(userId, keyName)
    logger.info(`删除扩展资料字段成功: ${userId}/${keyName}`)
  } catch (err) {
    if (isUnsupportedExtendedProfileError(err)) {
      throw new ExtendedProfileUnsupportedError()
    }
    if (isMissingExtendedProfileError(err)) {
      logger.info(`扩展资料字段不存在，跳过删除: ${userId}/${keyName}`)
      return
    }
    logger.error(`删除扩展资料字段失败: ${userId}/${keyName}, ${err}`)
    throw err
  }
}

/**
 * 批量更新指定账号的扩展资料：空值走删除、其余走写入，最后回读最新资料。
 */
export async function updateMatrixExtendedProfile(
  client: MatrixClient,
  userId: string,
  fields: Partial<MatrixExtendedProfile>
): Promise<MatrixExtendedProfile> {
  const entries = Object.entries(fields)
  await Promise.all(
    entries.map(async ([key, value]) => {
      if (value === undefined || value === null || value === '') {
        await deleteMatrixExtendedProfileField(client, userId, key)
        return
      }
      await setMatrixExtendedProfileField(client, userId, key, value)
    })
  )
  return await fetchMatrixExtendedProfile(client, userId)
}
