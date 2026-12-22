<template>
  <div class="studio">
    <header class="bar">
      <el-button text :icon="ArrowLeft" :title="t('nav.plays')" @click="router.push('/plays')" />
      <h1>{{ t('nav.studio') }}</h1>
      <el-select class="library" :model-value="project?.id" :disabled="busy"
        :placeholder="tr('我的作品', 'My games')" @change="load">
        <el-option v-for="row in library" :key="row.id" :value="row.id" :label="row.title">
          {{ row.title }} <small v-if="row.current"> · v{{ row.current }}</small>
        </el-option>
      </el-select>
      <el-button :icon="Plus" :disabled="busy" @click="load()">{{ tr('新建', 'New') }}</el-button>
      <el-dropdown trigger="click" :disabled="busy" @command="fileAction">
        <el-button :icon="MoreFilled" :title="tr('作品操作', 'Game actions')" />
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item :icon="Upload" command="import">{{ tr('导入游戏', 'Import game') }}</el-dropdown-item>
            <el-dropdown-item :icon="Box" command="package" :disabled="!current || !official">
              {{ tr('导出游戏包（ZIP）', 'Export game package (ZIP)') }}
            </el-dropdown-item>
            <el-dropdown-item :icon="Download" command="export" :disabled="!current">{{ tr('导出工坊存档', 'Export studio archive') }}</el-dropdown-item>
            <el-dropdown-item :icon="Delete" divided command="delete" :disabled="!project">{{ tr('删除作品', 'Delete game') }}</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
      <input ref="picker" type="file" accept=".usgame,.json" hidden @change="importFile" />
      <StudioLog :disabled="player?.isLive()" />
      <el-button class="settings" :icon="Setting" :disabled="busy || player?.isLive()" @click="configure">
        {{ tr('模型设置', 'Model settings') }}
      </el-button>
    </header>
    <main>
      <section class="chat">
        <div class="heading">
          <el-icon><ChatLineRound /></el-icon>{{ tr('创作对话', 'Chat') }}
          <span v-if="project" class="saved"><el-icon><Check /></el-icon>{{ tr('已保存到本机', 'Saved locally') }}</span>
        </div>
        <div ref="history" class="history">
          <div v-if="!project?.turns.length" class="welcome">
            <h2>{{ current ? tr('想怎么改？', 'What would you change?') : tr('你想做什么游戏？', 'What game would you like to make?') }}</h2>
            <button v-for="idea in ideas" :key="idea" :disabled="busy" @click="draft = idea; composer?.focus()">
              {{ idea }}<el-icon><TopRight /></el-icon>
            </button>
          </div>
          <template v-for="(turn, i) in project?.turns" :key="i">
            <p class="question">{{ turn.prompt }}</p>
            <p class="reply">{{ turn.reply }}</p>
            <!-- Only the latest questions, asked about the version now selected, can be answered. -->
            <StudioQuestions v-if="turn.questions && i === project!.turns.length - 1 && turn.base === project!.current"
              :key="`${project!.id}:${i}`" :questions="turn.questions" :disabled="busy" @answer="answer" />
            <ol v-else-if="turn.questions" class="asked"><li v-for="q in turn.questions" :key="q.question">{{ q.question }}</li></ol>
            <button v-if="turn.version" class="version" :disabled="busy || current?.version === turn.version"
              @click="checkout(turn.version)">v{{ turn.version }} · {{ turn.version === current?.version ? tr('当前版本', 'Current') : tr('恢复这版', 'Restore') }}</button>
          </template>
          <template v-if="generating">
            <p class="question">{{ pending }}</p>
            <p class="reply"><el-icon class="is-loading"><Loading /></el-icon> {{ progressText }}</p>
            <p class="wait-hint">{{ tr('复杂的游戏可能要几分钟，可随时取消', 'Complex games may take a few minutes. You can cancel anytime.') }}</p>
          </template>
          <p v-if="error" role="alert">{{ error }}</p>
        </div>
        <p v-if="config.free" class="free-note">{{ freeNote }}</p>
        <p v-if="deviceNote" class="free-note">{{ deviceNote }}</p>
        <div class="composer">
          <textarea v-model="draft" ref="composer" maxlength="6000" :disabled="busy"
            :placeholder="current ? tr('描述想修改的地方…', 'Describe a change…') : tr('描述玩法、画面或设备…', 'Describe your game…')"
            @keydown="keyDown" />
          <div>
            <button class="model" :disabled="busy || player?.isLive()" @click="configure">
              {{ config.free ? tr('免费 · DeepSeek Flash', 'Free · DeepSeek Flash') : config.model || tr('选择 AI 服务', 'Choose AI provider') }}
            </button>
            <el-button v-if="generating" :icon="VideoPause" @click="cancel">{{ tr('取消', 'Cancel') }}</el-button>
            <el-button v-else type="primary" :disabled="busy || !draft.trim()" :icon="Promotion" @click="send()">{{ tr('发送', 'Send') }}</el-button>
          </div>
        </div>
      </section>
      <section class="preview">
        <div v-if="current" class="versions">
          <span>{{ tr('试玩', 'Preview') }}</span>
          <el-select :model-value="current.version" :disabled="busy" @change="checkout">
            <el-option v-for="v in project?.versions.slice().reverse()" :key="v.version"
              :value="v.version" :label="`v${v.version} · ${v.title}`" />
          </el-select>
          <el-button type="primary" plain :icon="Promotion" :disabled="busy || !official"
            :title="official ? '' : legacyHint" @click="publishing = true">{{ tr('发布', 'Publish') }}</el-button>
        </div>
        <StudioPlayer v-if="current && project" :key="`${project.id}:${current.version}`" ref="player"
          :game="current" :project-id="project.id" :busy="busy" />
        <div v-else class="empty">
          <div class="gauge"><i/><b/></div>
          <h2>{{ tr('压力稳住挑战', 'Hold the pressure') }}</h2>
          <p>{{ tr('60 秒把压力稳在目标区间 · 压力与电机反馈', '60 s in the target zone · Pressure and motor feedback') }}</p>
          <el-button :icon="VideoPlay" :disabled="busy" @click="importGame(sample)">
            {{ tr('试玩示例', 'Try example') }}
          </el-button>
        </div>
      </section>
    </main>
    <StudioPublish v-if="project && current" :open="publishing" :project="project" :game="current"
      @close="publishing = false" @published="published" />
    <el-dialog v-model="settings" :title="tr('模型设置', 'Model settings')" width="min(470px,94vw)"
      append-to-body :close-on-click-modal="false" @closed="resetKey">
      <el-form label-position="top" :disabled="busy" @submit.prevent @input="formError = ''">
        <el-radio-group v-model="provider" class="providers" :aria-label="tr('选择 AI 服务', 'Choose AI provider')" @change="resetKey">
          <el-radio-button value="free">{{ tr('免费', 'Free') }}</el-radio-button>
          <el-radio-button value="tako">Tako</el-radio-button>
          <el-radio-button value="deepseek">DeepSeek</el-radio-button>
          <el-radio-button value="custom">{{ tr('自定义', 'Custom') }}</el-radio-button>
        </el-radio-group>
        <template v-if="provider === 'free'">
          <strong>DeepSeek Flash</strong>
          <p class="privacy">{{ freeNote }}</p>
        </template>
        <template v-else>
          <el-form-item v-if="provider === 'custom'" :label="tr('API 地址（Chat Completions 兼容）', 'API URL (Chat Completions)')">
            <el-input v-model="form.baseUrl" placeholder="https://api.example.com/v1" autocomplete="off" @input="resetKey" />
          </el-form-item>
          <p v-else class="privacy">{{ form.baseUrl }}</p>
          <el-form-item :label="tr('模型名称', 'Model')">
            <el-input v-model="form.model" autocomplete="off" />
          </el-form-item>
          <el-form-item label="API Key">
            <el-input :key="provider" v-model="apiKey" type="password" autocomplete="new-password"
              :placeholder="keyPlaceholder" />
          </el-form-item>
          <p class="privacy">{{ tr('发送时，近期对话和当前版本源码将提交给所选服务，费用由该服务收取。', 'Recent messages and current game source are sent to the selected provider. Its rates apply.') }}</p>
        </template>
        <p v-if="formError" role="alert">{{ formError }}</p>
      </el-form>
      <template #footer>
        <el-button v-if="config.model" type="danger" text :disabled="busy" @click="save(true)">{{ tr('清除配置', 'Clear') }}</el-button>
        <el-button @click="settings = false">{{ tr('取消', 'Cancel') }}</el-button>
        <el-button type="primary" :loading="busy" @click="save(false)">{{ tr('保存', 'Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script lang="ts">
// Restore the unsent draft once after visiting the account page, without persisting it.
let loginDraft: { id?: string; text: string } | undefined
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { onBeforeRouteLeave, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { ArrowLeft, Box, ChatLineRound, Check, Delete, Download, Loading, MoreFilled, Plus, Promotion, Setting, TopRight, Upload, VideoPause, VideoPlay } from '@element-plus/icons-vue'
import { getToken } from '../api/auth'
import { useAuth } from '../composables/useAuth'
import { call, type Config, type Progress, type Project, type Summary } from '../game-studio/api'
import StudioPlayer from '../game-studio/StudioPlayer.vue'
import StudioLog from '../game-studio/StudioLog.vue'
import StudioQuestions from '../game-studio/StudioQuestions.vue'
import StudioPublish from '../game-studio/StudioPublish.vue'
import { isOfficial } from '../game-studio/official'
import { pickIdeas } from '../game-studio/ideas'
import sample from '../game-studio/pressure.html?raw'

const { locale, t } = useI18n()
const router = useRouter()
const tr = (zh: string, en: string) => locale.value === 'en' ? en : zh
const library = ref<Summary[]>([])
const project = ref<Project>()
const current = computed(() => project.value?.versions.find(v => v.version === project.value?.current))
const player = ref<InstanceType<typeof StudioPlayer>>()
const official = computed(() => !!current.value && isOfficial(current.value))
const publishing = ref(false)
const legacyHint = computed(() => tr('这版用的是旧接口，请让 AI 更新到新接口后再发布', 'This version uses the old API. Ask the AI to update it before publishing.'))
const settings = ref(false), busy = ref(false), generating = ref(false)
const config = ref<Config>({ baseUrl: '', model: '', hasKey: false, free: true })
const freeNote = computed(() => tr('登录后可使用一些免费额度。用完后，请配置自己的 API 继续使用。',
  'Sign in for some free credits. When they run out, set up your own API to continue.'))
const takoUrl = 'https://tako.shiroha.tech/v1', deepseekUrl = 'https://api.deepseek.com'
const provider = ref<'free' | 'tako' | 'deepseek' | 'custom'>('free')
const drafts = ref(providerDrafts())
const form = computed(() => drafts.value[provider.value])
const apiKey = ref('')
const keyPlaceholder = computed(() => {
  if (config.value.hasKey && config.value.baseUrl === form.value.baseUrl.trim()) {
    return tr('已加密保存，留空不变', 'Encrypted · leave blank to keep')
  }
  return provider.value === 'custom' ? tr('本机 HTTP 服务可留空', 'Optional for localhost HTTP') : ''
})
const draft = ref(''), pending = ref(''), error = ref(''), formError = ref('')
const progress = ref<Progress>({ thinking: 0, lines: 0 })
const progressText = computed(() => {
  const { thinking, lines } = progress.value
  if (lines) return tr(`AI 正在写游戏… 已写 ${lines} 行`, `AI is writing the game… ${lines} lines so far`)
  if (thinking) return tr(`AI 正在构思… 已思考 ${thinking} 字`, `AI is planning… ${thinking} characters of thinking`)
  return tr('AI 正在构思…', 'AI is planning…')
})
let stopProgress: (() => void) | undefined
// The local devices the main process appends to the AI prompt. Undefined when it cannot list them.
const myDevices = ref<{ name: string; capabilities: string[]; connected?: boolean }[]>()
const deviceNote = computed(() => {
  // Same as the prompt: only connected devices are sent to the AI.
  const names = myDevices.value?.filter(d => d.connected).map(d => d.name)
  if (!names) return ''
  return names.length ? tr(`AI 会参考你的设备：${names.join('、')}`, `AI will consider your devices: ${names.join(', ')}`)
    : tr('还没连接设备', 'No device connected')
})
async function loadDevices() {
  try { myDevices.value = await call<{ name: string; capabilities: string[]; connected?: boolean }[]>('userDevices') } catch { myDevices.value = undefined }
}
const history = ref<HTMLElement>(), picker = ref<HTMLInputElement>(), composer = ref<HTMLTextAreaElement>()
const ideas = computed(() => current.value ? [
  tr('改成十轮，每轮时间逐渐缩短', 'Make it ten rounds, gradually faster'),
  tr('加入连击奖励和本局最佳成绩', 'Add streak bonuses and a personal best'),
] : pickIdeas(myDevices.value).map(idea => tr(idea.zh, idea.en)))
const message = (e: unknown) => e instanceof Error ? e.message : String(e)
async function scroll() {
  await nextTick()
  if (history.value) history.value.scrollTop = history.value.scrollHeight
}
async function run(task: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    if (player.value?.isLive() && !(await player.value.stop())) return
    await task()
  } catch (e) { error.value = message(e) }
  finally { busy.value = false; generating.value = false; void scroll() }
}
function providerDrafts() {
  return {
    free: { baseUrl: '', model: '' },
    tako: { baseUrl: takoUrl, model: 'deepseek-v4.1-flash' },
    deepseek: { baseUrl: deepseekUrl, model: 'deepseek-v4.1-flash' },
    custom: { baseUrl: '', model: '' },
  }
}
function providerFor(url: string) {
  const base = url.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  if (!base || base === takoUrl || base === 'https://tako.shiroha.tech/api/v1') return 'tako'
  if (base === deepseekUrl || base === `${deepseekUrl}/v1`) return 'deepseek'
  return 'custom'
}
function resetKey() {
  apiKey.value = ''
  formError.value = ''
}
function configure() {
  if (player.value?.isLive()) return
  const { baseUrl, model, free } = config.value
  drafts.value = providerDrafts()
  const saved = providerFor(baseUrl)
  if (baseUrl) drafts.value[saved] = { baseUrl, model: model || drafts.value[saved].model }
  provider.value = free ? 'free' : saved
  resetKey()
  settings.value = true
}
async function save(clear: boolean) {
  if (busy.value) return
  busy.value = true
  formError.value = ''
  try {
    if (clear) config.value = await call<Config>('clear')
    else if (provider.value === 'free') config.value = await call<Config>('selectFree')
    else config.value = await call<Config>('configure', { ...form.value, key: apiKey.value })
    settings.value = false
  } catch (e) { formError.value = message(e) }
  finally { busy.value = false }
}
async function refresh() { library.value = await call<Summary[]>('list') }
function load(id?: string) {
  return run(async () => {
    project.value = id ? await call<Project>('get', { id }) : undefined
    draft.value = ''
  })
}
function checkout(version: number) {
  return run(async () => {
    project.value = await call<Project>('checkout', { id: project.value?.id, version })
    await refresh()
  })
}
function importGame(html: string) {
  return run(async () => {
    project.value = await call<Project>('import', { html })
    draft.value = ''
    await refresh()
  })
}
async function importFile() {
  const file = picker.value?.files?.[0]
  if (!file || !picker.value) return
  picker.value.value = ''
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error()
    const game = JSON.parse(await file.text())
    if (game.format !== 'undersilicon.game.v1') throw new Error()
    await importGame(game.html)
  } catch { error.value = tr('无效的游戏文件', 'Invalid game file') }
}
function published(next: Project) {
  if (project.value?.id === next.id) project.value = next
}
async function fileAction(action: string) {
  if (action === 'import') return picker.value?.click()
  if (action === 'package' && current.value && project.value) {
    if (!official.value) { error.value = legacyHint.value; return }
    const { id } = project.value
    const version = current.value.version
    return run(async () => {
      const result = await call<{ project: Project; saved: boolean }>('export', { id, version })
      if (project.value?.id === id) project.value = result.project
      if (result.saved) ElMessage.success(tr('游戏包已导出', 'Game package exported'))
    })
  }
  if (action === 'export' && current.value) {
    const data = JSON.stringify({ format: 'undersilicon.game.v1', html: current.value.html })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }))
    link.download = `${current.value.title.replace(/[\\/:*?"<>|]/g, '_')}-v${current.value.version}.usgame`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 3000)
  }
  if (action === 'delete' && project.value) {
    const id = project.value.id
    try { await ElMessageBox.confirm(tr('永久删除此作品、全部版本和对话？', 'Delete this game, all versions and chat?'), project.value.title, { type: 'warning' }) }
    catch { return }
    await run(async () => {
      await call('delete', { id })
      project.value = undefined
      draft.value = ''
      await refresh()
    })
  }
}
function keyDown(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void send() }
}
async function login(expired = false) {
  try {
    await ElMessageBox.confirm(tr('使用免费额度需要先登录账号，现在去登录吗？', 'Sign in to use free credits. Go to sign in now?'),
      tr('未登录', 'Not signed in'), { confirmButtonText: tr('去登录', 'Sign in'), type: 'info' })
  } catch { return }
  const { authState, checkSession } = useAuth()
  if (expired && authState.status === 'authed') void checkSession()
  loginDraft = { id: project.value?.id, text: draft.value }
  if (await router.push('/account')) loginDraft = undefined
}
// The draft is cleared only once its text was sent successfully. Cancel or failure keeps it.
function send(prompt = draft.value.trim(), clearsDraft = true) {
  if (!prompt || busy.value) return
  if (!config.value.free && !config.value.model) return configure()
  const sent = draft.value
  return run(async () => {
    const token = config.value.free ? getToken()?.trim() : undefined
    if (config.value.free && !token) return login()
    generating.value = true
    progress.value = { thinking: 0, lines: 0 }
    pending.value = prompt
    void loadDevices()
    void scroll()
    try {
      project.value = await call<Project>('chat', { prompt, id: project.value?.id, ...(token && { token }) })
    } catch (e) {
      if ((e as Error & { code?: string }).code !== 'AUTH_REQUIRED') throw e
      generating.value = false
      return login(true)
    }
    if (clearsDraft && draft.value === sent) draft.value = ''
    await refresh()
  })
}
function answer(prompt: string) {
  const extra = draft.value.trim()
  return send(extra ? `${prompt}\n${tr('补充：', 'Also: ')}${extra}` : prompt, !!extra)
}
async function cancel() {
  try { await call('cancel') } catch (e) { error.value = message(e) }
}
onMounted(() => { stopProgress = window.gameStudioProgress?.(value => { if (generating.value) progress.value = value }) })
onMounted(() => run(async () => {
  void loadDevices()
  config.value = await call<Config>('config')
  await refresh()
  const restore = loginDraft
  loginDraft = undefined
  if (restore) draft.value = restore.text
  const id = restore ? restore.id : library.value[0]?.id
  if (id) project.value = await call<Project>('get', { id })
}))
onBeforeRouteLeave(async () => {
  if (player.value?.isLive()) return player.value.stop()
})
onBeforeUnmount(() => { stopProgress?.(); if (generating.value) void cancel() })
</script>

<style scoped>
.studio { height:100%; min-height:510px; display:flex; flex-direction:column; gap:14px; color:var(--text-primary) }
.bar,.heading,.versions,.saved,.composer > div { display:flex; align-items:center; gap:10px }
.bar { flex-wrap:wrap }
.bar .el-button { margin:0 }
h1,h2 { margin:0; font-size:18px; font-weight:600 }
h1 { margin-right:12px }
.library { width:min(220px,24%) }
.bar :deep(.studio-log) { margin-left:auto }
main { display:grid; grid-template-columns:minmax(292px,34%) minmax(0,1fr); min-height:0; flex:1; background:var(--bg-surface); border:1px solid var(--border-subtle); border-radius:8px; overflow:hidden }
.chat,.preview { display:flex; flex-direction:column; min-height:0; min-width:0 }
.chat { border-right:1px solid var(--border-subtle) }
.heading,.versions { min-height:54px; padding:10px 16px; font-size:14px; font-weight:600; border-bottom:1px solid var(--border-subtle) }
.saved { margin-left:auto; gap:4px; font-size:12px; font-weight:400; color:var(--text-muted) }
.history { overflow:auto; flex:1; padding:18px; font-size:14px; line-height:1.7 }
.welcome h2 { font-size:16px; margin:10px 0 16px }
button { cursor:pointer; border:0; background:none; font:inherit; text-align:left; color:var(--accent); padding:0 }
.welcome button { padding:14px 0; width:100%; display:flex; justify-content:space-between; align-items:center; gap:12px; color:var(--text-secondary); border-bottom:1px solid var(--border-subtle) }
.welcome button:hover { color:var(--accent) }
.history p { white-space:pre-wrap; overflow-wrap:anywhere; margin:0 0 10px }
.history .question { margin:16px 0 12px auto; padding:9px 13px; border-radius:8px; background:var(--accent-glow); max-width:92%; width:fit-content }
.version { font-size:13px }
.asked { margin:0 0 10px; padding-left:20px; font-size:13px; color:var(--text-secondary) }
.version:disabled { color:var(--text-muted); cursor:default }
.free-note { margin:0 16px; font-size:12px; line-height:1.6; color:var(--text-muted); text-wrap:balance }
.history .wait-hint { margin:-4px 0 10px; font-size:12px; color:var(--text-muted) }
.providers { display:flex; flex-wrap:nowrap; margin-bottom:18px }
.providers :deep(.el-radio-button) { flex:1 }
.providers :deep(.el-radio-button__inner) { width:100%; padding-inline:4px }
.composer { margin:14px; border:1px solid var(--border-strong); border-radius:8px; padding:12px }
.composer:focus-within { border-color:var(--accent) }
textarea { width:100%; height:74px; background:none; font:14px/1.6 var(--font-sans); color:var(--text-primary); outline:none; border:0; resize:none }
.model { font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-right:auto }
.versions .el-select { max-width:230px; margin-left:auto }
.empty { margin:auto; text-align:center; padding:24px }
.gauge { position:relative; width:46px; height:112px; margin:0 auto 18px; overflow:hidden; background:var(--bg-app); border-radius:23px; border:1px solid var(--border-subtle) }
.gauge i { position:absolute; left:0; right:0; bottom:48%; height:24%; background:#4ed9a033; border-block:2px solid #4ed9a0 }
.gauge b { position:absolute; left:7px; right:7px; bottom:0; height:58%; border-radius:16px 16px 0 0; background:linear-gradient(#a8ffd2,#3fd98a) }
.empty p,.privacy { font-size:13px; color:var(--text-muted); margin:8px 0 20px; line-height:1.7 }
[role=alert] { color:var(--el-color-danger); font-size:13px }
@media(max-width:940px) {
  .studio { height:auto; padding:8px }
  main { display:flex; flex-direction:column; overflow:visible }
  .chat { height:450px; border-right:0; border-bottom:1px solid var(--border-subtle) }
  .preview { min-height:480px }
  .library { width:160px }
}
</style>
