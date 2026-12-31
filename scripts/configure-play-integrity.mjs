#!/usr/bin/env node
/**
 * 将发布注入的 Google Cloud 项目号写入 Android 资源，供 Play Integrity 采集使用。
 *
 * 用法：
 *   PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER=123456789012 node scripts/configure-play-integrity.mjs
 *   node scripts/configure-play-integrity.mjs --target <strings.xml>
 *
 * 0 表示未配置，会导致 Android 端无法生成 Play Integrity token；发布构建必须提供正整数项目号。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const RESOURCE_NAME = 'play_integrity_cloud_project_number'
const DEFAULT_TARGET = 'src-tauri/gen/android/app/src/main/res/values/strings.xml'
const NUMBER_PATTERN = /^[1-9][0-9]{5,19}$/

function parseTarget(argv) {
  const index = argv.indexOf('--target')
  if (index === -1) return DEFAULT_TARGET
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) {
    throw new Error('--target 缺少目标文件路径')
  }
  return value
}

function validateProjectNumber(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) {
    throw new Error(
      '缺少 PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER：请在发布 Secrets 中配置 Google Cloud 项目号（纯数字）'
    )
  }
  if (!NUMBER_PATTERN.test(value)) {
    throw new Error(
      `PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER 非法：${JSON.stringify(value)}；需要非 0 的纯数字项目号`
    )
  }
  return value
}

function applyProjectNumber(xml, projectNumber) {
  const pattern = new RegExp(
    `(<string\\s+name="${RESOURCE_NAME}"\\s*>)([^<]*)(</string>)`
  )
  if (!pattern.test(xml)) {
    throw new Error(`strings.xml 中缺少 <string name="${RESOURCE_NAME}"> 资源`)
  }
  return xml.replace(pattern, `$1${projectNumber}$3`)
}

try {
  const target = parseTarget(process.argv.slice(2))
  const projectNumber = validateProjectNumber(process.env.PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER)
  const targetPath = path.resolve(process.cwd(), target)
  const raw = readFileSync(targetPath, 'utf8')
  const updated = applyProjectNumber(raw, projectNumber)
  writeFileSync(targetPath, updated)
  console.log(`Play Integrity cloud project number configured: ${target}`)
} catch (error) {
  console.error(
    `[configure-play-integrity] ${error instanceof Error ? error.message : String(error)}`
  )
  process.exit(1)
}
