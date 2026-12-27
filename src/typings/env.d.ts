/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** 后端项目地址 */
  readonly VITE_SERVICE_URL: string
  /** 客户端项目地址 */
  readonly VITE_PC_URL: string
  /** 项目名称 */
  readonly VITE_APP_NAME: string
  /** Matrix Homeserver 地址 */
  readonly VITE_HOMESERVER_URL: string
  /** Matrix Identity Server 地址 */
  readonly VITE_IDENTITY_SERVER_URL?: string
  /** 环境档位：dev-local（默认）/ dev-shared / qa / staging / preprod / prod */
  readonly VITE_HULA_ENV?: string
  /** 客户端访问门禁 Proof 模式：off（默认）/ audit / enforce */
  readonly VITE_CLIENT_PROOF_MODE?: string
  /** 服务端能力快照 TTL（毫秒，默认 300000，范围 [1000, 86400000]） */
  readonly VITE_CAPABILITY_TTL_MS?: string
  /** giteeToken */
  readonly VITE_GITEE_TOKEN: string
  /** Prometheus Pushgateway / ingest endpoint */
  readonly VITE_PROMETHEUS_ENDPOINT?: string
  /** 客户端 Proof 模式：off（默认）| audit | enforce */
  /** Tauri 构建目标平台（darwin/windows/linux/android/ios），由 envPrefix 放行 TAURI_ENV_ 后注入 */
  readonly TAURI_ENV_PLATFORM?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

declare const __APP_VERSION__: string

declare module '*.vue' {
  import { defineComponent } from 'vue'
  const Component: ReturnType<typeof defineComponent>
  export default component
}
