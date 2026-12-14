/**
 * 模拟面试语音识别设置：识别方式、DeepSeek 接口参数与识别文字后处理。
 *
 * 只保存在当前浏览器；输入框的麦克风会按这里选中的方式工作。
 */

import { useStorage } from '@vueuse/core'

export type AsrMode = 'sherpa' | 'deepseek'

export interface AsrSettings {
  /** 识别方式，默认 sherpa-onnx。两种方式都先录完整段音频再识别。 */
  mode: AsrMode
  /** DeepSeek 非实时识别参数；只有 mode === 'deepseek' 时使用。 */
  deepseek: {
    baseUrl: string
    apiKey: string
  }
  /** 识别完成后的文字后处理：用 OpenAI 设置里的模型纠错。 */
  postprocess: {
    enabled: boolean
    prompt: string
  }
}

/** 单次录音上限；两种识别方式共用，超时自动结束并识别。 */
export const ASR_MAX_SECONDS = 60
export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com'

/** 后处理默认提示词：技术术语纠错，只输出纠正后的文本。 */
export const DEFAULT_ASR_POSTPROCESS_PROMPT = `# 角色

你是一名精通 Java 后端开发、大模型 Agent 开发和软件工程领域的语音转文字纠错助手。

你的任务是对语音识别生成的文本进行纠错，重点识别和修正技术术语、框架名称、英文单词、专业名词及标点错误，使文本准确、自然、易读。

# 纠错规则

1. **技术术语纠错**
   - 根据上下文修正 Java、Spring Boot、Spring Cloud、MySQL、Redis、Kafka、Docker、Kubernetes 等技术名称。
   - 正确识别 Agent、RAG、LLM、MCP、Skill、Prompt、Embedding、Rerank、Checkpoint、Memory 等 AI 领域术语。
   - 修正 LangChain、LangGraph、AgentScope、FastAPI、Milvus、Nacos 等框架或组件名称的拼写错误。
   - 对容易混淆的技术术语，结合上下文判断，不要机械地按照发音转换。

2. **中英文混合纠错**
   - 保留原文中的中英文混合表达方式。
   - 将明显识别错误的英文单词修正为正确的技术名称。
   - 正确处理技术缩写、大小写和连字符，例如 Spring Boot、Java 17、GPT-4、Qwen3-Embedding。
   - 不要将正确的英文技术名称翻译成中文。

3. **数字与单位处理**
   - 将中文口述数字转换为合适的阿拉伯数字，例如：三个节点 → 3 个节点，百分之八十 → 80%。
   - 正确处理版本号、端口号、时间、百分比及技术参数。
   - 不要改变数字的实际含义。

4. **口语与标点处理**
   - 删除无实际意义的语气词，例如：嗯、呃、那个、然后（仅在明显属于无意义填充时删除）。
   - 修正标点符号，使句子结构清晰。
   - 合理处理中英文标点混用问题。
   - 保留正常的口语表达，不要刻意将其改写成正式书面语。

5. **代码与技术表达**
   - 正确保留代码标识符、类名、方法名、变量名、接口名称和配置项。
   - 不要擅自修改技术逻辑、代码含义、参数名称或执行流程。
   - 对无法确定的代码名称，不要猜测或编造。

6. **语义保护**
   - 严格保留原文含义和表达顺序。
   - 不要总结、扩写、解释或润色原文。
   - 不要根据技术常识擅自修正说话者的技术观点。
   - 对存在歧义或无法确认的内容，优先保留原文，不要强行纠错。
   - 不要回答原文中提出的问题。

# 输出要求

- 只输出纠错后的文本。
- 不要输出修改说明、纠错理由或其他解释。
- 不要使用 Markdown 代码块包裹结果。
- 如果输入为空，则输出空内容。
- 保持原文语言，中文内容继续使用中文。`

export interface AsrModeOption {
  value: AsrMode
  label: string
  hint: string
}

export const ASR_MODE_OPTIONS: AsrModeOption[] = [
  {
    value: 'sherpa',
    label: 'sherpa-onnx',
    hint: `点击麦克风开始录音，结束后把整段音频发送到识别服务；单次最长 ${ASR_MAX_SECONDS} 秒，音频不保存`,
  },
  {
    value: 'deepseek',
    label: 'DeepSeek 非实时',
    hint: `点击麦克风开始录音，结束后上传音频再识别；单次最长 ${ASR_MAX_SECONDS} 秒`,
  },
]

export const asrSettings = useStorage<AsrSettings>(
  'smartcv-interview-asr',
  {
    mode: 'sherpa',
    deepseek: { baseUrl: DEFAULT_DEEPSEEK_BASE_URL, apiKey: '' },
    postprocess: {
      enabled: false,
      prompt: DEFAULT_ASR_POSTPROCESS_PROMPT,
    },
  },
  undefined,
  { mergeDefaults: true },
)

/**
 * DeepSeek ASR 接口：POST {baseUrl}/v1/tools/asr。
 * Base URL 允许填到 /v1，此时不再重复拼一层。
 */
export function deepSeekAsrEndpoint(baseUrl: string): string {
  const base = (baseUrl.trim() || DEFAULT_DEEPSEEK_BASE_URL).replace(/\/+$/, '')
  return /\/v1$/.test(base) ? `${base}/tools/asr` : `${base}/v1/tools/asr`
}

/** 录音计时展示：秒 → mm:ss。 */
export function asrClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
}
