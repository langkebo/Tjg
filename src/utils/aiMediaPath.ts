import { appDataDir, join } from '@tauri-apps/api/path'
import { BaseDirectory, exists, mkdir, writeFile } from '@tauri-apps/plugin-fs'
import { sanitizePathSegment } from './pathSanitizer'

// Tauri 资源目录下存放用户数据的根目录名
const USER_DATA = 'userData'
// AI 生成资源目录名
const AI_DIR = 'ai'

const ensureUserDataRoot = async (): Promise<void> => {
  const baseDir = BaseDirectory.AppData
  const dirExists = await exists(USER_DATA, { baseDir })
  if (!dirExists) {
    await mkdir(USER_DATA, { baseDir, recursive: true })
  }
}

// 确保 userData/ai 根目录存在，移动端使用 AppData，桌面使用 Resource
const ensureAiDir = async (): Promise<string> => {
  await ensureUserDataRoot()
  const aiRoot = await join(USER_DATA, AI_DIR)
  const baseDir = BaseDirectory.AppData
  const hasAiDir = await exists(aiRoot, { baseDir })
  if (!hasAiDir) {
    await mkdir(aiRoot, { baseDir, recursive: true })
  }
  return aiRoot
}

// 确保 AI 图片目录 userData/ai/{uid}/{conversationId} 存在，并返回相对路径
const ensureAiConversationDir = async (userUid: string, conversationId: string): Promise<string> => {
  const aiRoot = await ensureAiDir()
  const aiConversationDir = await join(aiRoot, sanitizePathSegment(userUid), sanitizePathSegment(conversationId))
  const baseDir = BaseDirectory.AppData
  const hasConversationDir = await exists(aiConversationDir, { baseDir })
  if (!hasConversationDir) {
    await mkdir(aiConversationDir, { baseDir, recursive: true })
  }
  return aiConversationDir
}

// 生成 AI 图片的相对/绝对路径以及对应的 BaseDirectory 配置
const buildAiImagePaths = async (options: {
  userUid: string
  conversationId: string
  fileName: string
}): Promise<{
  relativePath: string
  absolutePath: string
  baseDir: BaseDirectory
}> => {
  const { userUid, conversationId, fileName } = options
  const aiDir = await ensureAiConversationDir(userUid, conversationId)
  const relativePath = await join(aiDir, fileName)
  const baseDir = BaseDirectory.AppData
  const baseDirPath = await appDataDir()
  const absolutePath = await join(baseDirPath, relativePath)
  return { relativePath, absolutePath, baseDir }
}

// 检查 AI 图片是否已存在，返回存在状态和路径
export const resolveAiImagePath = async (options: {
  userUid: string
  conversationId: string
  fileName: string
}): Promise<{ exists: boolean; relativePath: string; absolutePath: string }> => {
  const { relativePath, absolutePath, baseDir } = await buildAiImagePaths(options)
  const existsFlag = await exists(relativePath, { baseDir })
  return { exists: existsFlag, relativePath, absolutePath }
}

// 将 AI 图片二进制内容写入 userData/ai/{uid}/{conversationId} 并返回路径
export const persistAiImageFile = async (options: {
  userUid: string
  conversationId: string
  fileName: string
  data: Uint8Array
}): Promise<{ relativePath: string; absolutePath: string }> => {
  const { relativePath, absolutePath, baseDir } = await buildAiImagePaths(options)
  await writeFile(relativePath, options.data, { baseDir })
  return { relativePath, absolutePath }
}
