/**
 * 语音输入：两种识别方式共用同一套麦克风采集链路，在「高级设置 · 模拟面试」里切换。
 *
 * sherpa-onnx / DeepSeek 都是非实时识别：
 * getUserMedia → AudioContext → 低通滤波 → AudioWorklet 采集
 * → PCM 先留在内存里 → 点停止（或录满 60 秒）后结束录音
 *   - sherpa-onnx：重采样为 16kHz 单声道 Float32 PCM，经 WebSocket 整段发送，
 *     收到 final 后取文字；
 *   - DeepSeek：编码为 16-bit PCM WAV，multipart 上传，取整段文字。
 *
 * 识别结果返回前麦克风按钮保持「识别中」。若在设置里开启文字后处理，
 * 识别文字会再交给后端大模型纠错，成功用纠错结果、失败回退原始文字。
 * 录音只留在内存，不落盘；服务地址由 VITE_ASR_WS_URL 配置。
 */

import {
  computed,
  onScopeDispose,
  onUnmounted,
  ref,
  type ComputedRef,
  type Ref,
} from 'vue'

import { postprocessTranscript } from '@/api/asr'
import type { TokenUsage } from '@/api/interview'
import { getProviderSettings, missingProviderFields } from '@/api/provider'
import {
  ASR_MAX_SECONDS,
  DEFAULT_ASR_POSTPROCESS_PROMPT,
  asrSettings,
  deepSeekAsrEndpoint,
  type AsrMode,
} from '@/composables/useAsrSettings'
import { message } from '@/utils/feedback'

/** 服务端要求的采样率；声道由 getUserMedia 的 channelCount=1 保证。 */
const ASR_SAMPLE_RATE = 16_000
/** sherpa 整段发送时每帧的时长。 */
const SHERPA_CHUNK_SECONDS = 0.2
/** 停止录音后等待识别结果的时限。 */
const FINAL_TIMEOUT = 30_000
/** WebSocket 建连时限。 */
const CONNECT_TIMEOUT = 8_000
/** 文字后处理请求时限；比后端模型超时多留几秒，让后端能先返回错误。 */
const POSTPROCESS_TIMEOUT = 45_000
/** 麦克风持续静音多久后放弃本轮识别；静音不代表连接断开，需要单独兜住。 */
const MUTE_TIMEOUT = 10_000
const WORKLET_NAME = 'smartcv-pcm-collector'
/**
 * 工作线程攒够这么多采样点再回传，降低 postMessage 频率。
 * 48kHz 下 2048 点约 43ms，比 4096 点少一截上行延迟。
 */
const WORKLET_CHUNK_SIZE = 2048
/** 录音波形条数；每收到一块音频就更新一次，足够看出说话起伏。 */
const WAVEFORM_BARS = 14
/** 太短的录音不生成文件，直接提示重录。 */
const MIN_UPLOAD_SECONDS = 0.4

const FALLBACK_WS_URL = import.meta.env.DEV
  ? 'ws://127.0.0.1:6006'
  : 'wss://smart-cv.tech/asr'
const ASR_WS_URL = import.meta.env.VITE_ASR_WS_URL?.trim() || FALLBACK_WS_URL

/**
 * 在音频线程里把麦克风采样攒成块再发回主线程。
 * 只采集输入、不写输出，节点本身输出静音。
 */
const WORKLET_SOURCE = `
class PcmCollector extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buffer = new Float32Array(${WORKLET_CHUNK_SIZE})
    this.offset = 0
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!channel) return true

    let read = 0
    while (read < channel.length) {
      const count = Math.min(channel.length - read, this.buffer.length - this.offset)
      this.buffer.set(channel.subarray(read, read + count), this.offset)
      this.offset += count
      read += count

      if (this.offset === this.buffer.length) {
        const chunk = this.buffer
        this.port.postMessage(chunk, [chunk.buffer])
        this.buffer = new Float32Array(${WORKLET_CHUNK_SIZE})
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('${WORKLET_NAME}', PcmCollector)
`

interface ServerMessage {
  type?: string
  text?: string
  message?: string
  is_final?: boolean
  final?: boolean
}

/**
 * 流式线性插值重采样器，跨音频块保留末尾采样点，避免块边界丢点/咔哒声。
 */
class StreamingResampler {
  private readonly step: number
  private position = 0
  private tail: Float32Array | null = null

  constructor(inputRate: number, outputRate: number) {
    this.step = inputRate / outputRate
  }

  process(chunk: Float32Array): Float32Array {
    if (chunk.length === 0) return new Float32Array(0)

    let input = chunk
    if (this.tail) {
      input = new Float32Array(this.tail.length + chunk.length)
      input.set(this.tail)
      input.set(chunk, this.tail.length)
    }

    // 输出点数必须从当前相位算起，否则跨块时会多吐出采样点、逐渐拉长时间轴。
    const count =
      this.position <= input.length - 1
        ? Math.floor((input.length - 1 - this.position) / this.step) + 1
        : 0
    const output = new Float32Array(count)
    let position = this.position
    for (let i = 0; i < output.length; i += 1) {
      const index = Math.floor(position)
      if (index >= input.length - 1) {
        output[i] = input[input.length - 1]
      } else {
        const fraction = position - index
        output[i] = input[index] + (input[index + 1] - input[index]) * fraction
      }
      position += this.step
    }

    // 下一块的第一个输出点需要上一块末尾的采样做左端点。
    const keepFrom = Math.min(Math.floor(position), input.length)
    this.tail = keepFrom < input.length ? input.slice(keepFrom) : null
    this.position = position - keepFrom
    return output
  }
}

/** 直接把两段话拼起来；只有两侧都是英文/数字时才补一个空格。 */
function appendText(base: string, extra: string): string {
  const text = extra.trim()
  if (!text) return base
  if (!base) return text
  return /[A-Za-z0-9]$/.test(base) && /^[A-Za-z0-9]/.test(text)
    ? `${base} ${text}`
    : `${base}${text}`
}

/** 把多块 PCM 按记录顺序拼成一整段；没有重采样需求时直接返回。 */
function mergePcm(chunks: Float32Array[]): Float32Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

/**
 * 录音结束后的离线重采样：逐块喂给同一个 StreamingResampler，块边界仍然连续，
 * 不会因为分段处理而在拼接处丢采样点。
 */
function resamplePcm(chunks: Float32Array[], inputRate: number): Float32Array {
  if (!chunks.length) return new Float32Array(0)
  if (inputRate === ASR_SAMPLE_RATE) return mergePcm(chunks)
  const resampler = new StreamingResampler(inputRate, ASR_SAMPLE_RATE)
  return mergePcm(chunks.map((chunk) => resampler.process(chunk)))
}

/** 把 16kHz 单声道 Float32 采样编码成 16 位小端 PCM 的 WAV 文件。 */
function encodeWav(samples: Float32Array, sampleRate = ASR_SAMPLE_RATE): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
  }

  writeText(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeText(36, 'data')
  view.setUint32(40, samples.length * 2, true)

  let offset = 44
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, value < 0 ? value * 0x8000 : value * 0x7fff, true)
    offset += 2
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

/** 取一块音频里各段的均方根，换算成 0~1 的波形高度；和上一帧做平滑避免跳动。 */
function nextWaveform(chunk: Float32Array, previous: number[]): number[] {
  if (!chunk.length) return previous
  const bars: number[] = []
  const step = chunk.length / WAVEFORM_BARS
  for (let i = 0; i < WAVEFORM_BARS; i += 1) {
    const start = Math.min(chunk.length - 1, Math.floor(i * step))
    const end = Math.min(chunk.length, Math.max(start + 1, Math.floor((i + 1) * step)))
    let sum = 0
    for (let j = start; j < end; j += 1) sum += chunk[j] * chunk[j]
    const rms = Math.sqrt(sum / Math.max(1, end - start))
    const level = Math.min(1, Math.sqrt(rms) * 2.4)
    bars.push((previous[i] ?? 0) * 0.35 + level * 0.65)
  }
  return bars
}

function describeAsrHttpError(status: number): string {
  switch (status) {
    case 400:
      return '音频格式无法识别，请重试'
    case 401:
    case 403:
      return 'DeepSeek API Key 无效，请在「高级设置 · 模拟面试」中检查'
    case 408:
      return '音频上传超时，请检查网络后重试'
    case 413:
      return '录音文件过大，请缩短录音后重试'
    case 429:
      return '语音识别请求过多，请稍后再试'
    case 503:
    case 504:
      return '语音识别服务繁忙，请稍后再试'
    default:
      return `语音识别失败（HTTP ${status}），请稍后再试`
  }
}

function describeUploadError(error: unknown): string {
  if (error instanceof TypeError) {
    return '无法连接语音识别服务，请检查网络、接口地址，或确认接口允许浏览器跨域访问'
  }
  if (error instanceof Error && error.message) return error.message
  return '语音识别失败，请重试'
}

/** 把 getUserMedia 的常见拒绝原因换成用户能看懂的提示。 */
function describeMediaError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return '麦克风权限未开启，请在浏览器地址栏允许后重试'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '没有检测到可用的麦克风，请检查设备后重试'
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风被其他程序占用，请关闭后重试'
  }
  return '无法启动麦克风，请检查设备和权限后重试'
}

export function useSpeechDictation(
  target: Ref<string>,
  /** 文字后处理调用模型后回传本次用量，用于第 5 步 token 统计。 */
  onPostprocessUsage?: (usage: TokenUsage) => void,
): {
  isSupported: ComputedRef<boolean>
  isListening: Ref<boolean>
  /** 录音已结束，正在识别（以及文字后处理）；结果没回来前一直为 true。 */
  isTranscribing: Ref<boolean>
  /** 录音波形（0~1），录音期间有值。 */
  waveform: Ref<number[]>
  /** 本次录音已进行秒数。 */
  elapsed: Ref<number>
  maxSeconds: number
  toggle: () => void
  stop: () => void
  /** 直接放弃本轮录音 / 识别（切题、跳转、离开作答时用）。 */
  cancel: () => void
} {
  const mode = computed<AsrMode>(() => asrSettings.value.mode)

  const isSupported = computed(() => {
    if (typeof window === 'undefined' || !window.isSecureContext) return false
    const audioReady = Boolean(
      navigator.mediaDevices &&
        typeof navigator.mediaDevices.getUserMedia === 'function' &&
        typeof AudioContext !== 'undefined' &&
        typeof AudioWorkletNode !== 'undefined',
    )
    if (!audioReady) return false
    // sherpa 用 WebSocket 整段发送；DeepSeek 用 fetch / FormData 上传。
    if (mode.value === 'deepseek') {
      return typeof fetch === 'function' && typeof FormData !== 'undefined'
    }
    return typeof WebSocket !== 'undefined'
  })

  const isListening = ref(false)
  const isTranscribing = ref(false)
  const waveform = ref<number[]>([])
  const elapsed = ref(0)
  const maxSeconds = ASR_MAX_SECONDS

  /** 本次录音实际使用的识别方式；录音过程中切换设置不会影响当前会话。 */
  let activeMode: AsrMode = 'sherpa'
  /** 录音 PCM 分片与采样率，停止后统一重采样。 */
  let pcmChunks: Float32Array[] = []
  let captureSampleRate = ASR_SAMPLE_RATE
  let elapsedTimer: number | undefined
  let maxDurationTimer: number | undefined
  let requestAbort: AbortController | null = null

  let socket: WebSocket | null = null
  let cancelConnect: (() => void) | null = null
  let stream: MediaStream | null = null
  let audioContext: AudioContext | null = null
  let sourceNode: MediaStreamAudioSourceNode | null = null
  let filters: BiquadFilterNode[] = []
  let workletNode: AudioWorkletNode | null = null
  let silentGain: GainNode | null = null

  let sessionId = 0
  let active = false

  /** 媒体轨事件解绑函数；释放音频前统一移除，避免回调打到已结束的会话。 */
  let detachTracks: Array<() => void> = []
  let mutedNotified = false
  let muteTimer: number | undefined

  function clearMuteTimer(): void {
    if (muteTimer !== undefined) {
      window.clearTimeout(muteTimer)
      muteTimer = undefined
    }
  }

  function resetWaveform(): void {
    waveform.value = []
    elapsed.value = 0
  }

  function clearCaptureTimers(): void {
    if (elapsedTimer !== undefined) {
      window.clearInterval(elapsedTimer)
      elapsedTimer = undefined
    }
    if (maxDurationTimer !== undefined) {
      window.clearTimeout(maxDurationTimer)
      maxDurationTimer = undefined
    }
  }

  /** 开始录音后启动计时；到 60 秒自动结束并按正常流程识别。 */
  function beginCapture(): void {
    pcmChunks = []
    resetWaveform()
    const startedAt = Date.now()
    elapsedTimer = window.setInterval(() => {
      elapsed.value = Math.min(ASR_MAX_SECONDS, Math.floor((Date.now() - startedAt) / 1000))
    }, 200)
    maxDurationTimer = window.setTimeout(() => {
      if (active) finishCapture()
    }, ASR_MAX_SECONDS * 1000)
  }

  /** 结束录音：停麦克风、重采样，再交给当前识别方式。 */
  function finishCapture(): void {
    if (!active) return
    const token = sessionId
    active = false
    isListening.value = false
    clearCaptureTimers()
    releaseAudio()

    const chunks = pcmChunks
    pcmChunks = []
    const inputRate = captureSampleRate
    resetWaveform()

    if (!chunks.length) {
      message.warning('没有录到声音，请靠近麦克风后重试')
      return
    }

    let samples: Float32Array
    try {
      samples = resamplePcm(chunks, inputRate || ASR_SAMPLE_RATE)
    } catch {
      message.warning('录音处理失败，请重试')
      return
    }

    // 后台标签页的定时器可能被节流，按采样点再截一次，保证不超过 60 秒。
    const maxSamples = ASR_MAX_SECONDS * ASR_SAMPLE_RATE
    if (samples.length > maxSamples) samples = samples.slice(0, maxSamples)

    if (samples.length < ASR_SAMPLE_RATE * MIN_UPLOAD_SECONDS) {
      message.warning('录音太短，请说完再结束')
      return
    }

    isTranscribing.value = true
    if (activeMode === 'deepseek') {
      void uploadDeepSeek(encodeWav(samples), token)
    } else {
      void recognizeSherpa(samples, token)
    }
  }

  function finishTranscription(token: number): void {
    if (token === sessionId) isTranscribing.value = false
  }

  /** 创建本轮网络请求的 AbortController，同时作废上一轮。 */
  function beginRequest(): AbortController {
    requestAbort?.abort()
    const controller = new AbortController()
    requestAbort = controller
    return controller
  }

  /**
   * 识别文字的后处理：开启时交给后端大模型纠错。
   * 超时、失败或返回空都回退原始文字，不影响输入框已有内容。
   */
  async function maybePostprocess(text: string, token: number): Promise<string> {
    const config = asrSettings.value.postprocess
    if (!config?.enabled) return text
    const prompt = (config.prompt || '').trim() || DEFAULT_ASR_POSTPROCESS_PROMPT

    const controller = beginRequest()
    let timedOut = false
    const timer = window.setTimeout(() => {
      timedOut = true
      controller.abort()
    }, POSTPROCESS_TIMEOUT)

    try {
      const result = await postprocessTranscript(text, prompt, controller.signal)
      // 即使结果因切题被丢弃，这次后处理的 token 也已经消耗，照样计数。
      if (result.usage) onPostprocessUsage?.(result.usage)
      if (token !== sessionId) return text
      return result.text.trim() || text
    } catch {
      if (token !== sessionId) return text
      message.warning(
        timedOut ? '文字后处理超时，已使用原始识别结果' : '文字后处理失败，已使用原始识别结果',
      )
      return text
    } finally {
      window.clearTimeout(timer)
      if (requestAbort === controller) requestAbort = null
    }
  }

  async function handleRecognizedText(text: string, token: number): Promise<void> {
    if (token !== sessionId) return
    const source = text.trim()
    if (!source) {
      message.warning('没有识别到语音内容，请重试')
      return
    }
    const value = await maybePostprocess(source, token)
    if (token !== sessionId) return
    target.value = appendText(target.value, value)
  }

  /** 上传 WAV 到 DeepSeek ASR；成功后把整段文字追加到目标输入框并释放音频。 */
  async function uploadDeepSeek(audio: Blob, token: number): Promise<void> {
    const { baseUrl, apiKey } = asrSettings.value.deepseek
    const key = apiKey.trim()
    if (!key) {
      message.warning('请先在「高级设置 · 模拟面试」里填写 DeepSeek API Key')
      finishTranscription(token)
      return
    }

    const controller = beginRequest()
    const form = new FormData()
    form.append('file', audio, `speech-${Date.now()}.wav`)

    try {
      const response = await fetch(deepSeekAsrEndpoint(baseUrl), {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal: controller.signal,
      })
      if (!response.ok) {
        message.warning(describeAsrHttpError(response.status))
        return
      }

      const payload = (await response.json()) as { text?: unknown }
      if (token !== sessionId) return
      const text = typeof payload.text === 'string' ? payload.text : ''
      await handleRecognizedText(text, token)
    } catch (error) {
      if (controller.signal.aborted || token !== sessionId) return
      message.warning(describeUploadError(error))
    } finally {
      // 识别结束（无论成败）立即丢掉音频：表单字段和 PCM 分片都不再保留。
      form.delete('file')
      if (token === sessionId) pcmChunks = []
      if (requestAbort === controller) requestAbort = null
      finishTranscription(token)
    }
  }

  function detachTrackListeners(): void {
    detachTracks.forEach((off) => off())
    detachTracks = []
    mutedNotified = false
    clearMuteTimer()
  }

  function releaseAudio(): void {
    detachTrackListeners()
    if (workletNode) {
      workletNode.port.onmessage = null
      workletNode.port.close()
      workletNode.disconnect()
      workletNode = null
    }
    filters.forEach((filter) => filter.disconnect())
    filters = []
    sourceNode?.disconnect()
    sourceNode = null
    silentGain?.disconnect()
    silentGain = null
    stream?.getTracks().forEach((track) => track.stop())
    stream = null
    if (audioContext) {
      const context = audioContext
      audioContext = null
      if (context.state !== 'closed') void context.close().catch(() => undefined)
    }
  }

  function closeConnection(connection: WebSocket): void {
    connection.onopen = null
    connection.onmessage = null
    connection.onerror = null
    connection.onclose = null
    if (
      connection.readyState === WebSocket.CONNECTING ||
      connection.readyState === WebSocket.OPEN
    ) {
      try {
        connection.close()
      } catch {
        // 连接已经不可用，无需额外处理
      }
    }
  }

  function closeSocket(): void {
    const current = socket
    socket = null
    const cancel = cancelConnect
    cancelConnect = null
    cancel?.()
    if (current) closeConnection(current)
  }

  /**
   * 跟踪麦克风轨状态：设备拔出/权限撤销时 `ended`，暂时不可用时 `mute`。
   * 这些情况都不会让识别请求结束，必须单独发现并停止采集。
   */
  function watchTracks(media: MediaStream, token: number): void {
    detachTrackListeners()
    media.getAudioTracks().forEach((track) => {
      const onEnded = () => {
        if (!active || token !== sessionId) return
        abortListening('麦克风已断开，语音输入已停止')
      }
      const onMute = () => {
        if (!active || token !== sessionId || mutedNotified) return
        // 切到后台时部分浏览器也会把轨道静音，交给 visibilitychange 统一处理。
        if (document.visibilityState === 'hidden') return
        mutedNotified = true
        message.warning('麦克风暂时不可用，请检查设备或权限')
        clearMuteTimer()
        muteTimer = window.setTimeout(() => {
          muteTimer = undefined
          if (!active || token !== sessionId) return
          abortListening('麦克风持续不可用，语音输入已停止')
        }, MUTE_TIMEOUT)
      }
      const onUnmute = () => {
        if (token !== sessionId) return
        clearMuteTimer()
        if (!mutedNotified) return
        mutedNotified = false
        if (active) message.success('麦克风已恢复，可以继续说话')
      }

      track.addEventListener('ended', onEnded)
      track.addEventListener('mute', onMute)
      track.addEventListener('unmute', onUnmute)
      detachTracks.push(() => {
        track.removeEventListener('ended', onEnded)
        track.removeEventListener('mute', onMute)
        track.removeEventListener('unmute', onUnmute)
      })
    })
  }

  /** 异常中止：放弃本轮录音 / 识别并彻底释放麦克风与连接。 */
  function abortListening(notice: string): void {
    const wasActive = active
    sessionId += 1
    active = false
    isListening.value = false
    isTranscribing.value = false
    clearCaptureTimers()
    pcmChunks = []
    requestAbort?.abort()
    requestAbort = null
    resetWaveform()
    releaseAudio()
    closeSocket()
    if (wasActive && notice) message.warning(notice)
  }

  function connectSocket(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      let current: WebSocket
      try {
        current = new WebSocket(ASR_WS_URL)
      } catch {
        reject(new Error('语音识别服务地址无效，请检查配置'))
        return
      }

      socket = current
      current.binaryType = 'arraybuffer'

      let settled = false
      let timer: number | undefined

      const cleanup = () => {
        if (timer !== undefined) window.clearTimeout(timer)
        if (cancelConnect === cancel) cancelConnect = null
        current.onopen = null
        current.onerror = null
        current.onclose = null
      }

      const fail = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        if (socket === current) socket = null
        closeConnection(current)
        reject(error)
      }

      const cancel = () => fail(new Error('语音输入已取消'))
      cancelConnect = cancel

      timer = window.setTimeout(
        () => fail(new Error('语音识别服务连接超时，请检查网络后重试')),
        CONNECT_TIMEOUT,
      )

      current.onopen = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve(current)
      }
      current.onerror = () => fail(new Error('无法连接语音识别服务，请检查网络后重试'))
      current.onclose = () => fail(new Error('语音识别服务连接失败，请稍后重试'))
    })
  }

  /** 等待服务端返回本次整段音频的 final 文字。 */
  function waitForFinal(connection: WebSocket): Promise<string> {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: number | undefined

      const cleanup = () => {
        if (timer !== undefined) window.clearTimeout(timer)
        connection.onmessage = null
        connection.onerror = null
        connection.onclose = null
      }

      const finish = (error?: Error, text = '') => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve(text)
      }

      timer = window.setTimeout(
        () => finish(new Error('语音识别超时，请稍后重试')),
        FINAL_TIMEOUT,
      )

      connection.onmessage = (event: MessageEvent) => {
        if (typeof event.data !== 'string') return
        let payload: ServerMessage
        try {
          payload = JSON.parse(event.data) as ServerMessage
        } catch {
          return
        }
        if (!payload || typeof payload !== 'object') return
        if (payload.type === 'error') {
          finish(new Error(payload.message || '语音识别失败，请重试'))
          return
        }
        if (
          payload.type === 'final' ||
          payload.is_final === true ||
          payload.final === true
        ) {
          finish(undefined, typeof payload.text === 'string' ? payload.text : '')
        }
      }
      connection.onerror = () => finish(new Error('语音识别连接出错，请重试'))
      connection.onclose = () => finish(new Error('语音识别服务连接已断开，请稍后重试'))
    })
  }

  /** sherpa-onnx：把整段 PCM 通过 WebSocket 发给服务端，等一次离线识别结果。 */
  async function recognizeSherpa(samples: Float32Array, token: number): Promise<void> {
    let connection: WebSocket | null = null
    try {
      connection = await connectSocket()
      if (token !== sessionId) return

      const chunkSize = Math.floor(ASR_SAMPLE_RATE * SHERPA_CHUNK_SECONDS)
      for (let offset = 0; offset < samples.length; offset += chunkSize) {
        if (token !== sessionId) return
        const end = Math.min(offset + chunkSize, samples.length)
        connection.send(samples.slice(offset, end).buffer)
      }
      connection.send(JSON.stringify({ type: 'end' }))

      const text = await waitForFinal(connection)
      if (token !== sessionId) return
      await handleRecognizedText(text, token)
    } catch (error) {
      if (token !== sessionId) return
      message.warning(error instanceof Error ? error.message : '语音识别失败，请重试')
    } finally {
      if (connection) {
        if (socket === connection) socket = null
        closeConnection(connection)
      }
      finishTranscription(token)
    }
  }

  async function startAudio(token: number, context: AudioContext): Promise<void> {
    let media: MediaStream
    try {
      media = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
    } catch (error) {
      throw new Error(describeMediaError(error))
    }

    if (!active || token !== sessionId) {
      media.getTracks().forEach((track) => track.stop())
      return
    }
    stream = media
    watchTracks(media, token)

    try {
      await context.resume()
      if (!active || token !== sessionId) return

      const source = context.createMediaStreamSource(media)
      sourceNode = source

      // 降采样前先低通，避免 8kHz 以上的成分折叠回语音频段。
      const cutoff = Math.min(ASR_SAMPLE_RATE * 0.45, context.sampleRate * 0.45)
      let tail: AudioNode = source
      for (let i = 0; i < 2; i += 1) {
        const filter = context.createBiquadFilter()
        filter.type = 'lowpass'
        filter.frequency.value = cutoff
        filter.Q.value = Math.SQRT1_2
        tail.connect(filter)
        tail = filter
        filters.push(filter)
      }

      const moduleUrl = URL.createObjectURL(
        new Blob([WORKLET_SOURCE], { type: 'text/javascript' }),
      )
      try {
        await context.audioWorklet.addModule(moduleUrl)
      } finally {
        URL.revokeObjectURL(moduleUrl)
      }
      if (!active || token !== sessionId) return

      const node = new AudioWorkletNode(context, WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      })
      workletNode = node
      captureSampleRate = context.sampleRate
      node.port.onmessage = (event: MessageEvent) => {
        if (!active || token !== sessionId) return
        const chunk = event.data as Float32Array
        // 非实时识别：PCM 先留在内存，同时用这块音频驱动录音波形。
        pcmChunks.push(chunk)
        waveform.value = nextWaveform(chunk, waveform.value)
      }

      // 工作节点必须接出去才会被驱动；经 0 增益节点输出，避免麦克风回放。
      const silent = context.createGain()
      silent.gain.value = 0
      silentGain = silent
      tail.connect(node)
      node.connect(silent)
      silent.connect(context.destination)
    } catch {
      throw new Error('语音识别初始化失败，请刷新页面后重试')
    }
  }

  async function start(): Promise<void> {
    if (active) return
    if (!isSupported.value) {
      message.warning('当前浏览器不支持语音输入，请使用 Chrome 或 Edge')
      return
    }

    const requestedMode = asrSettings.value.mode
    if (requestedMode === 'deepseek' && !asrSettings.value.deepseek.apiKey.trim()) {
      message.warning('请先在「高级设置 · 模拟面试」里填写 DeepSeek API Key')
      return
    }
    if (asrSettings.value.postprocess?.enabled) {
      const missing = missingProviderFields(getProviderSettings())
      if (missing.length) {
        message.warning(`文字后处理需要先在「高级设置 · OpenAI 设置」填齐：${missing.join('、')}`)
        return
      }
    }

    // 页面可能刚从 bfcache 恢复，dispose 已移除监听，这里补回来。
    bindPageEvents()
    requestAbort?.abort()
    requestAbort = null
    isTranscribing.value = false
    releaseAudio()
    closeSocket()
    resetWaveform()

    let context: AudioContext
    try {
      context = new AudioContext()
    } catch {
      message.warning('当前浏览器无法启动音频处理，请刷新页面后重试')
      return
    }
    audioContext = context
    if (context.state === 'suspended') void context.resume().catch(() => undefined)

    activeMode = requestedMode
    active = true
    isListening.value = true
    const token = ++sessionId

    try {
      await startAudio(token, context)
      if (!active || token !== sessionId) return
      beginCapture()
    } catch (error) {
      if (!active || token !== sessionId) return
      active = false
      isListening.value = false
      clearCaptureTimers()
      pcmChunks = []
      resetWaveform()
      releaseAudio()
      closeSocket()
      message.warning(error instanceof Error ? error.message : '语音识别启动失败，请重试')
    }
  }

  function stop(): void {
    if (!active) return
    finishCapture()
  }

  function cancel(): void {
    if (!active && !isTranscribing.value) return
    abortListening('')
  }

  function toggle(): void {
    if (active) stop()
    else void start()
  }

  /** 页面进入后台就不再占用麦克风；已经录到的内容按正常流程识别。 */
  function handleVisibilityChange(): void {
    if (document.visibilityState !== 'hidden') return
    if (active) finishCapture()
  }

  /** 绑定页面级监听；重复调用不会重复注册。 */
  function bindPageEvents(): void {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', dispose)
    }
  }

  /** 离开页面或组件销毁：作废会话、关连接、停麦克风；可重复调用。 */
  function dispose(): void {
    sessionId += 1
    active = false
    isListening.value = false
    isTranscribing.value = false
    clearCaptureTimers()
    pcmChunks = []
    requestAbort?.abort()
    requestAbort = null
    resetWaveform()
    releaseAudio()
    closeSocket()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', dispose)
    }
  }

  bindPageEvents()
  // 组件卸载时 onScopeDispose 也会触发，dispose 幂等，两条路径都兜住。
  onUnmounted(dispose)
  onScopeDispose(dispose)

  return {
    isSupported,
    isListening,
    isTranscribing,
    waveform,
    elapsed,
    maxSeconds,
    toggle,
    stop,
    cancel,
  }
}
