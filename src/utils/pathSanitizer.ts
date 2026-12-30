/**
 * 将 Matrix 标识（用户 ID / 房间 ID / 会话 ID）转换为跨平台安全的单级目录名。
 * Windows 禁止 `<>:"/\|?*` 与控制字符，例如 `@test1:matrix.top` 会触发 os error 123。
 */
export const sanitizePathSegment = (value: string): string => {
  const invalidChars = '<>:"/\\|?*'
  const sanitized = Array.from(value)
    .map((ch) => ((ch.codePointAt(0) ?? 0) < 32 || invalidChars.includes(ch) ? '_' : ch))
    .join('')
    .replace(/[. ]+$/g, '')
  return sanitized || '_'
}

/**
 * 将服务端/消息中的附件文件名转换为 Windows/macOS/Linux 均可安全落盘的单级文件名。
 * 去除路径前缀、替换非法字符，并避开 Windows 保留设备名（CON、PRN、NUL、COM1 等）。
 */
export const sanitizeFileName = (value: string): string => {
  const leafName = value.replace(/^.*[\\/]/, '')
  const sanitized = sanitizePathSegment(leafName)
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(sanitized) ? `_${sanitized}` : sanitized
}
