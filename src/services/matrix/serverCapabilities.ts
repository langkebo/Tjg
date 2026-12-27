/**
 * synapse-rust 服务端能力快照键（`/capabilities`、`/versions` 宣告的键名）。
 *
 * 这里只保留「服务端快照键 + 展示用 i18n 映射」：
 * - 能力判定一律以服务端快照里实际出现的键为准（见 `MatrixCapabilityService.HULA_CAPABILITY_ALIASES`），
 *   本文件不再保存客户端兜底默认值/别名真值表，避免「服务端没宣告却被本地默认成支持」。
 * - 能力位展示文案由 i18n `common.capability.items.<capability>` 提供，与判定解耦。
 *
 * 键名取值必须与 `matrix-js-sdk/src/server-capabilities/index.ts` 的 `SynapseRustFeature` 保持一致，
 * 由 `MatrixCapabilityService.drift.test.ts` 做真值漂移校验。
 *
 * 不在运行时从 SDK 导入的原因：`matrix-js-sdk` 会被 Vite 打入单个 `matrix-sdk` chunk，
 * 仅引用其中的常量也会把整个 SDK 拉入首屏静态闭包（K-07 残余）。
 */

export const SynapseRustFeature = {
  ExtendedProfile: 'uk.tcpip.msc4133',
  SlidingSync: 'org.matrix.msc3886.sliding_sync',
  DehydratedDevice: 'org.matrix.msc3814',
  BurnAfterRead: 'io.hula.burn_after_read',
  Friends: 'io.hula.friends',
  Voice: 'org.matrix.msc3245.voice',
  AccountStatus: 'org.matrix.msc3720.account_status',
  MutualRooms: 'uk.half-shot.msc2666.query_mutual_rooms',
  StickyEvents: 'org.matrix.msc4354',
  ScheduledSend: 'org.matrix.msc4140',
  RtcTransports: 'org.matrix.msc4143',
  QrRendezvous: 'org.matrix.msc4108'
} as const

export type SynapseRustFeatureName = (typeof SynapseRustFeature)[keyof typeof SynapseRustFeature]

/** 线程能力判定使用的 unstable feature 列表。 */
export const THREAD_UNSTABLE_FEATURES = ['org.matrix.msc3983', 'org.matrix.msc3983.thread', 'org.matrix.msc3026']
