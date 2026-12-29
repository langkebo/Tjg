/**
 * 文件上传任务注册表：按临时消息 id 跟踪上传控制器与重试入口。
 *
 * 供消息输入链（注册/更新/清理）与进度浮层（取消）、消息重试按钮（重试）共享。
 */

interface FileUploadTaskEntry {
  controller?: AbortController
  retry?: () => Promise<void>
}

const tasks = new Map<string, FileUploadTaskEntry>()

/** 注册上传任务的重试入口（保留到上传成功或任务被替换） */
export function registerFileUploadTask(id: string, retry: () => Promise<void>): void {
  tasks.set(id, { retry })
}

/** 绑定当前上传尝试的 AbortController；传 undefined 清除绑定 */
export function setFileUploadController(id: string, controller: AbortController | undefined): void {
  const entry = tasks.get(id)
  if (!entry) return
  if (controller) entry.controller = controller
  else delete entry.controller
}

/** 上传成功后移除任务（不再允许重试） */
export function clearFileUploadTask(id: string): void {
  tasks.delete(id)
}

/** 取消指定上传任务，返回是否实际中止了一个进行中的上传 */
export function cancelFileUploadTask(id: string): boolean {
  const controller = tasks.get(id)?.controller
  if (!controller || controller.signal.aborted) return false
  controller.abort()
  return true
}

/** 取消所有进行中的上传，返回受影响的任务数 */
export function cancelActiveFileUploads(): number {
  let count = 0
  for (const entry of tasks.values()) {
    if (entry.controller && !entry.controller.signal.aborted) {
      entry.controller.abort()
      count += 1
    }
  }
  return count
}

/** 触发指定失败/取消任务的重试；任务存在（重试中或进行中）时返回 true */
export function retryFileUploadTask(id: string): boolean {
  const entry = tasks.get(id)
  if (!entry?.retry) return false
  if (!entry.controller || entry.controller.signal.aborted) {
    void entry.retry()
  }
  return true
}
