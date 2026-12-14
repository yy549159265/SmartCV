import { apiFetch } from '@/api/http'
import { unwrap } from '@/api/error'

export interface ProviderSettings {
  provider?: string
  baseUrl?: string
  apiKey?: string
  model?: string
}

export interface ProviderTestResult {
  ok: boolean
  model: string
  /** 模型对「你好」的回复内容；失败时为空。 */
  reply: string
  /** 从发起请求到拿到回复的耗时（毫秒）。 */
  latencyMs: number
  /** 失败原因；成功时为空。 */
  error: string
}

export function getProviderSettings(): ProviderSettings {
  try {
    return JSON.parse(localStorage.getItem('smartcv-provider-settings') ?? '{}') as ProviderSettings
  } catch {
    return {}
  }
}

export function missingProviderFields(p: ProviderSettings): string[] {
  const missing: string[] = []
  if (!p.provider) missing.push('供应商')
  if (!p.baseUrl) missing.push('接口地址')
  if (!p.apiKey) missing.push('API Key')
  if (!p.model) missing.push('模型名称')
  return missing
}

/**
 * 测试模型连通性：后端对每套配置发送「你好」并返回回复与耗时。
 * 接口固定接收列表，当前逐个测试，后续批量测试可直接复用。
 */
export async function testProviderConnections(
  configs: ProviderSettings[],
): Promise<ProviderTestResult[]> {
  const res = await apiFetch('/api/provider/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configs }),
  })
  const data = await unwrap<{ results: ProviderTestResult[] }>(res, '测试连接失败')
  return data.results
}
