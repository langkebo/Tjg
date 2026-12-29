import { matrixWorkerHost } from '@/services/matrix/MatrixWorkerHost'
import { createLogger } from '@/utils/Logger'
import type { SearchEventDoc } from '@/workers/matrixWorkerTypes'

const logger = createLogger('MatrixEventRouter')

/** 搜索索引事件的聚合窗口（ms）：同步风暴时把逐条写索引合并为批量请求。 */
const SEARCH_EVENT_BATCH_WINDOW_MS = 50
/** 单批事件上限：超出按最旧丢弃，形成背压保护（索引可重建，丢批优于内存持续膨胀）。 */
const SEARCH_EVENT_BATCH_MAX = 200
/** 真实写入报错的最大重试次数；超过后丢批并告警一次。 */
const SEARCH_FLUSH_MAX_RETRIES = 3
/** worker 未启动时的退避参数（起点 / 单次上限 / 总时限）。 */
const SEARCH_FLUSH_WAIT_BASE_MS = 50
const SEARCH_FLUSH_WAIT_MAX_MS = 1_600
const SEARCH_FLUSH_WAIT_DEADLINE_MS = 30_000

/** 搜索索引事件的窗口聚合与 worker 落批（P-02 批处理 + worker 未就绪退避）。 */
export class SearchEventBatcher {
  private pending: SearchEventDoc[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private dropped = 0
  private retries = 0
  private waitAttempts = 0
  private waitingSince: number | null = null

  /** 缓冲一条搜索索引事件，按 50ms 窗口批量落盘。 */
  queue(doc: SearchEventDoc): void {
    this.pending.push(doc)
    if (this.pending.length > SEARCH_EVENT_BATCH_MAX) {
      const overflow = this.pending.length - SEARCH_EVENT_BATCH_MAX
      this.pending.splice(0, overflow)
      this.dropped += overflow
    }
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => this.flush(), SEARCH_EVENT_BATCH_WINDOW_MS)
  }

  /**
   * 落批：一次跨线程写入整批事件。
   *
   * `discardOnFailure` 用于 detach 等收尾路径（此时不再保留数据）；
   * 正常路径下 worker 未启动或写入失败都把批次放回缓冲，下个窗口重试。
   */
  flush(discardOnFailure = false): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.pending.length === 0) {
      this.resetState()
      return
    }
    if (!matrixWorkerHost.isStarted) {
      if (discardOnFailure) {
        this.pending = []
        this.dropped = 0
        this.resetState()
        return
      }
      this.requeue(undefined, 'worker-not-started')
      return
    }

    const batch = this.pending
    this.pending = []
    if (this.dropped > 0) {
      logger.warn(`搜索索引背压丢弃 ${this.dropped} 条事件（单批上限 ${SEARCH_EVENT_BATCH_MAX}）`)
      this.dropped = 0
    }
    void matrixWorkerHost
      .upsertSearchEvents(batch)
      .then(() => {
        this.resetState()
      })
      .catch((err) => {
        if (discardOnFailure) {
          logger.warn('搜索索引批量写入失败（收尾丢弃）:', err)
          return
        }
        logger.warn('搜索索引批量写入失败，稍后重试:', err)
        this.requeue(batch, 'write-failed')
      })
  }

  private requeue(batch: SearchEventDoc[] | undefined, reason: 'worker-not-started' | 'write-failed'): void {
    if (batch) {
      this.pending = batch.concat(this.pending)
    }
    if (reason === 'worker-not-started') {
      const now = Date.now()
      this.waitingSince ??= now
      if (now - this.waitingSince >= SEARCH_FLUSH_WAIT_DEADLINE_MS) {
        const dropped = this.pending.length
        this.pending = []
        this.resetState()
        if (dropped > 0) {
          logger.warn(`worker 在 ${SEARCH_FLUSH_WAIT_DEADLINE_MS}ms 内仍未启动，丢弃 ${dropped} 条搜索索引事件`)
        }
        return
      }
      const delay = Math.min(SEARCH_FLUSH_WAIT_BASE_MS * 2 ** this.waitAttempts, SEARCH_FLUSH_WAIT_MAX_MS)
      this.waitAttempts += 1
      this.flushTimer = setTimeout(() => this.flush(), delay)
      return
    }

    if (this.retries >= SEARCH_FLUSH_MAX_RETRIES) {
      const dropped = this.pending.length
      this.pending = []
      this.resetState()
      if (dropped > 0) {
        logger.warn(`搜索索引连续 ${SEARCH_FLUSH_MAX_RETRIES} 次写入失败，丢弃 ${dropped} 条事件`)
      }
      return
    }
    this.retries += 1
    this.flushTimer = setTimeout(() => this.flush(), SEARCH_EVENT_BATCH_WINDOW_MS)
  }

  private resetState(): void {
    this.retries = 0
    this.waitAttempts = 0
    this.waitingSince = null
  }
}
