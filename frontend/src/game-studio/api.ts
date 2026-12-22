export interface Question { question: string; options: string[] }
export interface Role { id: string; capability: string; model?: string; label?: string; required?: boolean }
export interface Param { key: string; type: string; default: unknown; label?: string }
export interface Version {
  title: string
  devices: Role[]
  version: number
  html: string
  // 2: uses the game site's official DeviceAPI. Missing: an old studio-only version.
  api?: 2
  description?: string
  params?: Param[]
}
// status: draft until complete succeeds, then the server's (pending, ...); abandoned for an expired OSS draft.
export interface Publish {
  version: number; gameVersion: string; submissionId: string; status: string; at: number
  mode?: 'oss-form' | 'local'; stage?: 'created' | 'uploaded' | 'submitted'
}
export interface Summary { id: string; title: string; current: number }
export interface Project extends Summary {
  turns: { prompt: string; reply: string; base: number; version?: number; questions?: Question[] }[]
  versions: Version[]
  gameId?: string
  author?: string
  publishes?: Publish[]
}
// thinking: reasoning characters so far; lines: reply lines so far (0 until the reply starts).
export interface Progress { thinking: number; lines: number }
export interface Config { baseUrl: string; model: string; hasKey: boolean; free: boolean }
export interface Device { id: string; name: string; epoch: string; capabilities: string[] }
export interface Snapshot {
  session?: string
  devices: Device[]
  values: Record<string, number | null>
  // buttonInput events since the last sync, per role: pushDown, pushUp or pressed.
  events?: Record<string, string[]>
}

declare global {
  interface Window {
    gameStudio?: (method: string, payload: object) => Promise<{ value?: unknown; error?: string; code?: string }>
    // Chat streaming progress; returns the unsubscribe function.
    gameStudioProgress?: (cb: (progress: Progress) => void) => () => void
  }
}
export async function call<T = void>(method: string, payload: object = {}): Promise<T> {
  if (!window.gameStudio) throw new Error('请使用桌面客户端打开工坊')
  const response = await window.gameStudio(method, JSON.parse(JSON.stringify(payload)))
  if (response.error) throw Object.assign(new Error(response.error), { code: response.code })
  return response.value as T
}
