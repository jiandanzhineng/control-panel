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
            <h2>{{ current ? tr('想怎么改？', 'What would you change?') : tr('想玩什么游戏？', 'What would you like to play?') }}</h2>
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
            <p class="reply"><el-icon class="is-loading"><Loading /></el-icon> {{ tr('正在生成…', 'Generating…') }}</p>
          </template>
          <p v-if="error" role="alert">{{ error }}</p>
        </div>
        <div class="composer">
          <textarea v-model="draft" ref="composer" maxlength="6000" :disabled="busy"
            :placeholder="current ? tr('描述想修改的地方…', 'Describe a change…') : tr('描述玩法、画面或设备…', 'Describe your game…')"
            @keydown="keyDown" />
          <div>
            <button class="model" :disabled="busy || player?.isLive()" @click="configure">{{ config.model || tr('配置 API', 'Set up API') }}</button>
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
          <div class="lights"><i/><i/><i/></div>
          <h2>{{ tr('绿灯挑战', 'Green light') }}</h2>
          <p>{{ tr('5 轮反应力挑战 · 按键与电机反馈', '5 rounds · Button and motor feedback') }}</p>
          <el-button :icon="VideoPlay" :disabled="busy" @click="importGame(sample)">
            {{ tr('试玩示例', 'Try example') }}
          </el-button>
        </div>
      </section>
    </main>
    <StudioPublish v-if="project && current" :open="publishing" :project="project" :game="current"
      @close="publishing = false" @published="published" />
    <el-dialog v-model="settings" :title="tr('模型设置', 'Model settings')" width="min(470px,94vw)"
      append-to-body :close-on-click-modal="false" @closed="form.key = ''">
      <el-form label-position="top" @submit.prevent>
        <el-form-item :label="tr('API 地址（Chat Completions 兼容）', 'API URL (Chat Completions)')">
          <el-input v-model="form.baseUrl" placeholder="https://api.example.com/v1" autocomplete="off" />
        </el-form-item>
        <el-form-item :label="tr('模型名称', 'Model')">
          <el-input v-model="form.model" autocomplete="off" />
        </el-form-item>
        <el-form-item label="API Key">
          <el-input v-model="form.key" type="password" autocomplete="new-password"
            :placeholder="config.hasKey && config.baseUrl === form.baseUrl ? tr('已加密保存，留空不变', 'Encrypted · leave blank to keep') : tr('本机 HTTP 服务可留空', 'Optional for localhost HTTP')" />
        </el-form-item>
        <p class="privacy">{{ tr('发送时，近期对话和当前版本源码将提交给所选服务，费用由该服务收取。', 'Recent messages and current game source are sent to the selected provider. Its rates apply.') }}</p>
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

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { onBeforeRouteLeave, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { ArrowLeft, Box, ChatLineRound, Check, Delete, Download, Loading, MoreFilled, Plus, Promotion, Setting, TopRight, Upload, VideoPause, VideoPlay } from '@element-plus/icons-vue'
import { call, type Config, type Project, type Summary } from '../game-studio/api'
import StudioPlayer from '../game-studio/StudioPlayer.vue'
import StudioLog from '../game-studio/StudioLog.vue'
import StudioQuestions from '../game-studio/StudioQuestions.vue'
import StudioPublish from '../game-studio/StudioPublish.vue'
import { isOfficial } from '../game-studio/official'
import sample from '../game-studio/reaction.html?raw'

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
const config = ref<Config>({ baseUrl: '', model: '', hasKey: false })
const form = ref({ baseUrl: '', model: '', key: '' })
const draft = ref(''), pending = ref(''), error = ref(''), formError = ref('')
const history = ref<HTMLElement>(), picker = ref<HTMLInputElement>(), composer = ref<HTMLTextAreaElement>()
const ideas = computed(() => current.value ? [
  tr('改成十轮，每轮时间逐渐缩短', 'Make it ten rounds, gradually faster'),
  tr('加入连击奖励和本局最佳成绩', 'Add streak bonuses and a personal best'),
] : [
  tr('做一个记忆翻牌游戏，限时一分钟，连续配对有额外加分', 'Build a one-minute memory game with combo bonuses'),
  tr('做一个节奏游戏，用设备按键跟节拍，命中时给电机反馈', 'Make a rhythm game using a button and motor feedback'),
  tr('做一个小鸟穿越山谷的游戏，用压力控制飞行高度', 'Make a bird fly through a valley using pressure input'),
])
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
function configure() {
  if (player.value?.isLive()) return
  form.value = { baseUrl: config.value.baseUrl, model: config.value.model, key: '' }
  formError.value = ''
  settings.value = true
}
async function save(clear: boolean) {
  if (busy.value) return
  busy.value = true
  try {
    config.value = await call<Config>(clear ? 'clear' : 'configure', clear ? {} : form.value)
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
// The draft is cleared only once its text was sent successfully. Cancel or failure keeps it.
function send(prompt = draft.value.trim(), clearsDraft = true) {
  if (!prompt || busy.value) return
  if (!config.value.model) return configure()
  const sent = draft.value
  return run(async () => {
    generating.value = true
    pending.value = prompt
    void scroll()
    project.value = await call<Project>('chat', { prompt, id: project.value?.id })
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
onMounted(() => run(async () => {
  config.value = await call<Config>('config')
  await refresh()
  if (library.value[0]) project.value = await call<Project>('get', { id: library.value[0].id })
}))
onBeforeRouteLeave(async () => {
  if (player.value?.isLive()) return player.value.stop()
})
onBeforeUnmount(() => { if (generating.value) void cancel() })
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
.composer { margin:14px; border:1px solid var(--border-strong); border-radius:8px; padding:12px }
.composer:focus-within { border-color:var(--accent) }
textarea { width:100%; height:74px; background:none; font:14px/1.6 var(--font-sans); color:var(--text-primary); outline:none; border:0; resize:none }
.model { font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-right:auto }
.versions .el-select { max-width:230px; margin-left:auto }
.empty { margin:auto; text-align:center; padding:24px }
.lights { display:flex; gap:12px; justify-content:center; margin:0 auto 18px; width:fit-content; padding:13px; background:var(--bg-app); border-radius:32px; border:1px solid var(--border-subtle) }
.lights i { width:32px; height:32px; border-radius:50%; background:#ff7065 }
.lights i:nth-child(2) { background:#fac054 }
.lights i:nth-child(3) { background:#4ed9a0 }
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
