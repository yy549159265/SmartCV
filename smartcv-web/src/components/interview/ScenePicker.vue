<script setup lang="ts">
/**
 * 第 2 步：先确定出题场景与范围。
 *
 * 项目面试：选一个项目，可加考察方向与追问强度。
 * 综合面试：动机 / 规划 / 薪资 / 稳定性 / 真实性，不使用考察方向与追问强度。
 * 排查面试：按简历技能出故障排查、性能优化与方案设计，不选项目与方向。
 * 自由问答：自己输入一道面试题，跳过题包直接进入对话面试。
 * 对话还是清单，等题包生成后再选；自由问答固定为对话。
 */

import { computed, ref } from 'vue'

import type {
  FollowDepth,
  InterviewFocus,
  PackFocus,
  PackScene,
  QuestionSuggestion,
  ResumeProfile,
  Scene,
} from '@/api/interview'
import { message } from '@/utils/feedback'
import { SCENE_LABEL } from '@/utils/interview'
import IconGlyph from '@/components/IconGlyph.vue'

/** 场景选项比题包场景多一个 custom；custom 不出题包，直接建一场单题对话。 */
type SceneChoice = PackScene | 'custom'
type RouteChoice = 'pack' | 'custom'

/** 某条路线上次留下的题包 / 线程；点进去只切换路线，不影响另一条。 */
export interface ResumeHint {
  scene: Scene
  question: string
  active: boolean
}

const props = defineProps<{
  profile: ResumeProfile
  generating?: boolean
  /** 上一次生成失败的原因；有值时在底部持续展示，而不是只弹一条会自动消失的提示。 */
  error?: string
  initial?: {
    scene: PackScene
    followDepth: FollowDepth | null
    focus?: PackFocus
    projectIds: string[]
  } | null
  /** 两条路线各自的「继续上次」入口。 */
  resume?: Record<RouteChoice, ResumeHint | null>
  /** AI 优化题目进行中。 */
  optimizing?: boolean
  /** 最近一次改写出的四个备选问法。 */
  options?: QuestionSuggestion[]
}>()

const emit = defineEmits<{
  back: []
  generate: [
    options: {
      scene: PackScene
      followDepth: FollowDepth | null
      focus: InterviewFocus | null
      projectIds: string[]
    },
  ]
  /** 自由问答：用户自拟的题目，直接创建面试，不生成问题包。 */
  direct: [question: string]
  /** 回到某条路线上次的题包或线程。 */
  resume: [route: RouteChoice]
  /** 把当前自拟题改写成四个备选问法。 */
  optimize: [question: string]
}>()

const FOCUS_OPTIONS: {
  value: InterviewFocus
  label: string
  desc: string
}[] = [
  { value: 'business', label: '业务场景', desc: '为什么做、谁在用、业务链路与指标' },
  { value: 'tech', label: '实现细节', desc: '具体怎么做：接口、数据、并发、异常边界' },
  { value: 'architecture', label: '架构设计', desc: '系统怎么搭：拆分、容量、扩展、容灾、成本' },
  { value: 'review', label: '复盘决策', desc: '方案取舍、问题解决、效果验证与个人贡献' },
]

const FOCUS_VALUES = FOCUS_OPTIONS.map((option) => option.value)

const scene = ref<SceneChoice>(
  props.initial?.scene === 'comprehensive'
    ? 'comprehensive'
    : props.initial?.scene === 'scenario'
      ? 'scenario'
      : 'project',
)
/** 自由问答的题目；只在这个场景使用，切换场景时保留，便于来回比较。 */
const question = ref('')
const followDepth = ref<FollowDepth>(props.initial?.followDepth ?? 'normal')
// 考察方向可选：没有默认选中项，不选时传 null，生成请求按 balanced 混合出题。
// 旧题包里的 balanced 同样视为未选择。
const focus = ref<InterviewFocus | null>(
  props.initial?.focus && FOCUS_VALUES.includes(props.initial.focus as InterviewFocus)
    ? (props.initial.focus as InterviewFocus)
    : null,
)
const selectedProjects = ref<string[]>(
  (props.initial?.projectIds ?? []).filter(Boolean).slice(0, 1),
)

if (!selectedProjects.value.length && props.profile.projects[0]) {
  selectedProjects.value = [props.profile.projects[0].id]
}

const projects = computed(() => props.profile.projects)
const canGenerate = computed(() => {
  if (scene.value === 'custom') return Boolean(question.value.trim())
  return scene.value !== 'project' || selectedProjects.value.length === 1
})

const resumeRows = computed(() => {
  const rows: {
    route: RouteChoice
    title: string
    question: string
    active: boolean
  }[] = []
  const pack = props.resume?.pack
  if (pack) {
    rows.push({
      route: 'pack',
      title: SCENE_LABEL[pack.scene],
      question: pack.question,
      active: pack.active,
    })
  }
  const custom = props.resume?.custom
  if (custom) {
    rows.push({
      route: 'custom',
      title: SCENE_LABEL.custom,
      question: custom.question,
      active: custom.active,
    })
  }
  return rows
})

function chooseOption(option: QuestionSuggestion) {
  question.value = option.question
}

function toggleProject(id: string) {
  selectedProjects.value = [id]
}

/** 方向可选：再次点击已选项即取消，回到默认的均衡混合出题。 */
function toggleFocus(value: InterviewFocus) {
  focus.value = focus.value === value ? null : value
}

function submit() {
  if (scene.value === 'custom') {
    const text = question.value.trim()
    if (!text) {
      message.warning('请输入要练习的面试问题')
      return
    }
    emit('direct', text)
    return
  }
  if (!canGenerate.value) {
    message.warning('请选择一个项目')
    return
  }
  emit('generate', {
    scene: scene.value,
    followDepth: scene.value === 'project' ? followDepth.value : null,
    focus: scene.value === 'project' ? focus.value : null,
    projectIds: scene.value === 'project' ? [...selectedProjects.value] : [],
  })
}
</script>

<template>
  <section class="panel">
    <header class="panel-head">
      <h2 class="panel-title">选择面试场景</h2>
    </header>

    <div v-if="resumeRows.length" class="resume">
      <h3 class="block-title">继续上次</h3>
      <div class="resume-list">
        <button
          v-for="row in resumeRows"
          :key="row.route"
          type="button"
          class="resume-row"
          :disabled="generating"
          @click="emit('resume', row.route)"
        >
          <span class="resume-body">
            <span class="resume-title">{{ row.title }}</span>
            <span class="resume-question">{{ row.question }}</span>
          </span>
          <span class="resume-chip" :class="{ live: row.active }">
            {{ row.active ? '答题中' : '待继续' }}
          </span>
        </button>
      </div>
    </div>

    <div class="segments" role="group" aria-label="面试场景">
      <button
        type="button"
        class="segment"
        :class="{ on: scene === 'project' }"
        @click="scene = 'project'"
      >
        <span class="segment-title">项目面试</span>
        <span class="segment-desc">围绕一个项目，从背景挖到个人贡献</span>
      </button>
      <button
        type="button"
        class="segment"
        :class="{ on: scene === 'comprehensive' }"
        @click="scene = 'comprehensive'"
      >
        <span class="segment-title">综合面试</span>
        <span class="segment-desc">动机、职业规划、薪资期待、稳定性与真实性</span>
      </button>
      <button
        type="button"
        class="segment"
        :class="{ on: scene === 'scenario' }"
        @click="scene = 'scenario'"
      >
        <span class="segment-title">排查面试</span>
        <span class="segment-desc">按简历技能出故障排查、性能优化与方案设计题</span>
      </button>
      <button
        type="button"
        class="segment"
        :class="{ on: scene === 'custom' }"
        @click="scene = 'custom'"
      >
        <span class="segment-title">自由问答</span>
        <span class="segment-desc">自己输入一道面试题，跳过题包直接对话</span>
      </button>
    </div>

    <div v-if="scene === 'custom'" class="block">
      <div class="block-head">
        <h3 class="block-title">面试问题</h3>
        <span class="block-count">{{ question.length }} / 2000</span>
        <button
          class="optimize-btn"
          type="button"
          :disabled="optimizing || !question.trim()"
          @click="emit('optimize', question.trim())"
        >
          <IconGlyph name="sparkles" :size="14" />
          {{ optimizing ? '正在优化…' : 'AI 优化题目' }}
        </button>
      </div>
      <textarea
        v-model="question"
        class="question-input"
        rows="4"
        maxlength="2000"
        placeholder="输入你想练习的面试题，例如：你在这个项目里怎么做缓存一致性？"
      ></textarea>
      <div v-if="options?.length" class="suggest-grid" role="group" aria-label="优化后的问法">
        <button
          v-for="(option, index) in options"
          :key="index"
          type="button"
          class="suggest-item"
          :class="{ on: question === option.question }"
          :aria-pressed="question === option.question"
          @click="chooseOption(option)"
        >
          <span class="suggest-angle">{{ option.angle || `问法 ${index + 1}` }}</span>
          <span class="suggest-question">{{ option.question }}</span>
        </button>
      </div>
    </div>

    <div v-if="scene === 'project'" class="block">
      <div class="block-head">
        <h3 class="block-title">选择项目</h3>
        <span class="block-count">单选</span>
      </div>
      <p v-if="!projects.length" class="block-empty">
        画像里没有项目。可以返回确认页补充项目，或改用综合面试、排查面试。
      </p>
      <div v-else class="option-list">
        <button
          v-for="project in projects"
          :key="project.id"
          type="button"
          class="option-row"
          :class="{ selected: selectedProjects.includes(project.id) }"
          @click="toggleProject(project.id)"
        >
          <span class="option-mark" :class="{ on: selectedProjects.includes(project.id) }">
            <IconGlyph v-if="selectedProjects.includes(project.id)" name="check" :size="13" />
          </span>
          <span class="option-body">
            <span class="option-title">{{ project.name }}</span>
            <span class="option-desc">{{ project.role || '未填写角色' }}</span>
            <span v-if="project.techStack.length" class="option-tags">
              <span v-for="tech in project.techStack" :key="tech" class="tag">{{ tech }}</span>
            </span>
          </span>
        </button>
      </div>
    </div>

    <div v-if="scene === 'project'" class="block">
      <div class="block-head">
        <h3 class="block-title">考察方向</h3>
        <span class="block-count">可选</span>
      </div>
      <div class="choice-grid" role="group" aria-label="考察方向">
        <button
          v-for="option in FOCUS_OPTIONS"
          :key="option.value"
          type="button"
          class="choice-item"
          :class="{ on: focus === option.value }"
          :aria-pressed="focus === option.value"
          @click="toggleFocus(option.value)"
        >
          <span class="choice-title">{{ option.label }}</span>
          <span class="choice-desc">{{ option.desc }}</span>
        </button>
      </div>
    </div>

    <div v-if="scene === 'project'" class="block">
      <div class="block-head">
        <h3 class="block-title">面试强度</h3>
      </div>
      <div class="choice-grid" role="group" aria-label="面试强度">
        <button
          type="button"
          class="choice-item"
          :class="{ on: followDepth === 'normal' }"
          :aria-pressed="followDepth === 'normal'"
          @click="followDepth = 'normal'"
        >
          <span class="choice-title">
            常规
            <span class="choice-default">默认</span>
          </span>
          <span class="choice-desc">正常技术交流，按回答质量继续追问</span>
        </button>
        <button
          type="button"
          class="choice-item"
          :class="{ on: followDepth === 'deep' }"
          :aria-pressed="followDepth === 'deep'"
          @click="followDepth = 'deep'"
        >
          <span class="choice-title">深度追问</span>
          <span class="choice-desc">追问更直接，更关注数据口径、方案依据与个人贡献</span>
        </button>
      </div>
    </div>

    <div v-if="error" class="gen-fail" role="alert">
      <IconGlyph name="info" :size="16" />
      <p class="gen-fail-text">{{ error }}</p>
    </div>

    <footer class="panel-foot">
      <button class="btn ghost" type="button" :disabled="generating" @click="emit('back')">
        <IconGlyph name="chevron-left" :size="15" />
        上一步
      </button>
      <button
        class="btn primary"
        type="button"
        :disabled="!canGenerate || generating"
        @click="submit"
      >
        <span v-if="generating" class="spinner" aria-hidden="true"></span>
        {{
          generating
            ? scene === 'custom'
              ? '正在进入面试…'
              : '正在生成问题包…'
            : scene === 'custom'
              ? '进入对话面试'
              : error
                ? '重新生成问题包'
                : '生成问题包'
        }}
        <IconGlyph v-if="!generating" name="arrow-right" :size="15" />
      </button>
    </footer>
  </section>
</template>

<style scoped>
.panel {
  padding: 26px 30px 30px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-paper);
}
.panel-title {
  margin: 0 0 18px;
  font-size: 19px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.resume {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 20px;
}
.resume-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.resume-row {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  padding: 11px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-soft);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.16s var(--ease),
    background 0.16s var(--ease);
}
.resume-row:hover:not(:disabled) {
  border-color: var(--border-strong);
  background: var(--panel-bg);
}
.resume-row:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.resume-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.resume-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
}
.resume-question {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  word-break: break-word;
}
.resume-chip {
  flex: none;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--panel-bg);
  color: var(--text-tertiary);
  font-size: 11.5px;
  line-height: 19px;
}
.resume-chip.live {
  background: var(--success-soft);
  color: var(--success);
}

.segments {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 12px;
}
.segment {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 16px 18px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--panel-bg);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.16s var(--ease),
    background 0.16s var(--ease),
    box-shadow 0.16s var(--ease);
}
.segment:hover {
  border-color: var(--border-strong);
  background: var(--surface-soft);
}
.segment.on {
  border-color: var(--primary);
  background: var(--primary-faint);
  box-shadow: 0 0 0 1px var(--primary);
}
.segment-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}
.segment-desc {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.block {
  margin-top: 24px;
}
.block-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 10px;
}
.block-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.block-count {
  font-size: 12.5px;
  color: var(--text-tertiary);
}
.block-empty {
  margin: 0;
  padding: 14px 16px;
  border: 1px dashed var(--border);
  border-radius: var(--radius-md);
  font-size: 13.5px;
  line-height: 1.65;
  color: var(--text-tertiary);
}
.question-input {
  width: 100%;
  min-height: 108px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--panel-bg);
  color: var(--text);
  font-size: 14.5px;
  line-height: 1.7;
  resize: vertical;
}
.question-input:focus {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 2px var(--focus-ring);
}
.optimize-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: auto;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--primary-line);
  border-radius: var(--radius-sm);
  background: var(--primary-faint);
  color: var(--primary);
  font-size: 12.5px;
  cursor: pointer;
  transition:
    background 0.16s var(--ease),
    opacity 0.16s var(--ease);
}
.optimize-btn:hover:not(:disabled) {
  background: var(--primary-soft);
}
.optimize-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.suggest-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: 10px;
}
.suggest-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 11px 13px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--panel-bg);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.16s var(--ease),
    background 0.16s var(--ease),
    box-shadow 0.16s var(--ease);
}
.suggest-item:hover {
  border-color: var(--border-strong);
  background: var(--surface-soft);
}
.suggest-item.on {
  border-color: var(--primary);
  background: var(--primary-faint);
  box-shadow: 0 0 0 1px var(--primary);
}
.suggest-angle {
  font-size: 12px;
  font-weight: 600;
  color: var(--primary);
}
.suggest-question {
  font-size: 13px;
  line-height: 1.6;
  color: var(--text);
  word-break: break-word;
}

.choice-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.choice-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--panel-bg);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.16s var(--ease),
    background 0.16s var(--ease),
    box-shadow 0.16s var(--ease);
}
.choice-item:hover {
  border-color: var(--border-strong);
  background: var(--surface-soft);
}
.choice-item.on {
  border-color: var(--primary);
  background: var(--primary-faint);
  box-shadow: 0 0 0 1px var(--primary);
}
.choice-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}
.choice-default {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--surface-soft);
  color: var(--text-tertiary);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 18px;
}
.choice-desc {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-secondary);
  word-break: break-word;
}

.option-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.option-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
  padding: 13px 15px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--panel-bg);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.16s var(--ease),
    background 0.16s var(--ease);
}
.option-row:hover {
  border-color: var(--border-strong);
  background: var(--surface-soft);
}
.option-row.selected {
  border-color: var(--primary);
  background: var(--primary-faint);
}
.option-mark {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-top: 2px;
  border: 1px solid var(--border-strong);
  border-radius: 50%;
  background: var(--panel-bg);
  color: #fff;
}
.option-mark.on {
  border-color: var(--primary);
  background: var(--primary);
}
.option-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.option-title {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--text);
  word-break: break-word;
}
.option-desc {
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-tertiary);
  word-break: break-word;
}
.option-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 2px;
}
.tag {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--surface-soft);
  font-size: 12px;
  line-height: 18px;
  color: var(--text-secondary);
}

.gen-fail {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  margin-top: 24px;
  padding: 12px 14px;
  border: 1px solid rgba(143, 97, 40, 0.28);
  border-radius: var(--radius-md);
  background: var(--warning-soft);
  color: var(--warning);
}
.gen-fail svg {
  margin-top: 1px;
}
.gen-fail-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.65;
  color: var(--warning);
  word-break: break-word;
}

.panel-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-top: 28px;
  padding-top: 20px;
  border-top: 1px solid var(--border);
}
.spinner {
  width: 12px;
  height: 12px;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 760px) {
  .panel {
    padding: 20px 18px 24px;
  }
  .segments,
  .choice-grid,
  .suggest-grid {
    grid-template-columns: 1fr;
  }
  .panel-foot {
    flex-direction: column-reverse;
    align-items: stretch;
  }
  .btn {
    justify-content: center;
  }
}
</style>
