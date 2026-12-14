import { getProviderSettings, missingProviderFields } from '@/api/provider'
import { unwrap } from '@/api/error'
import { apiFetch } from '@/api/http'
import type { TokenUsage } from '@/api/interview'

export interface TranscriptPostprocessResult {
  text: string
  /** 本次后处理消耗的 token；后端没调用模型时缺省。 */
  usage?: TokenUsage
}

/**
 * 把语音识别文字交给大模型纠错，复用「OpenAI 设置」里的接口与模型。
 * 失败时抛错，由调用方回退到原始识别文字。
 */
export async function postprocessTranscript(
  text: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<TranscriptPostprocessResult> {
  const provider = getProviderSettings()
  const missing = missingProviderFields(provider)
  if (missing.length) {
    throw new Error(`请先在「高级设置 · OpenAI 设置」填齐：${missing.join('、')}`)
  }

  const res = await apiFetch('/api/asr/postprocess', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, prompt, provider }),
    signal,
  })
  const data = await unwrap<TranscriptPostprocessResult>(res, '文字后处理失败')
  return {
    text: typeof data.text === 'string' ? data.text : '',
    usage: data.usage,
  }
}
