<template>
  <el-dialog :model-value="open" :title="tr('发布到游戏站', 'Publish to game site')" width="min(470px,94vw)"
    append-to-body :close-on-click-modal="false" @close="close">
    <template v-if="done">
      <el-result icon="success" :title="tr('已提交审核', 'Submitted for review')"
        :sub-title="`v${done.version} · ${done.gameVersion}`">
        <template #extra>
          <el-button type="primary" @click="authorPage">{{ tr('查看投稿进度', 'View submission status') }}</el-button>
        </template>
      </el-result>
    </template>
    <el-form v-else label-position="top" :disabled="sending" @submit.prevent>
      <el-form-item :label="tr('标题', 'Title')">
        <el-input v-model="form.title" maxlength="100" />
      </el-form-item>
      <el-form-item :label="tr('简介', 'Description')">
        <el-input v-model="form.description" type="textarea" :rows="3" maxlength="660" />
      </el-form-item>
      <el-form-item :label="tr('作者名', 'Author name')">
        <el-input v-model="form.authorName" maxlength="40" />
        <small class="hint author-hint">{{ tr('默认用账号名，修改后下次记住', 'Defaults to your account name; changes are remembered') }}</small>
      </el-form-item>
      <p class="hint">{{ tr('提交后由游戏站人工审核，通过后上线', 'The game site reviews every submission before it goes live.') }}</p>
      <el-alert v-if="submitted" type="info" :closable="false" show-icon
        :title="tr('该版本已提交审核，修改后生成新版本再发布', 'This version was already submitted. Publish a newer version instead.')" />
      <p v-if="last" class="hint">{{ tr('上次提交', 'Last submitted') }}：v{{ last.version }} · {{ last.gameVersion }} · {{ new Date(last.at).toLocaleString() }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
    </el-form>
    <template #footer>
      <el-button @click="close">{{ done ? tr('关闭', 'Close') : tr('取消', 'Cancel') }}</el-button>
      <el-button v-if="submitted && !done" @click="authorPage">{{ tr('查看投稿进度', 'View submission status') }}</el-button>
      <el-button v-if="!done" type="primary" :loading="sending" :disabled="!!submitted || !form.title.trim() || !form.authorName.trim()" @click="send">
        {{ tr('提交审核', 'Submit') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { ElMessageBox } from 'element-plus'
import { getToken } from '../api/auth'
import { useAuth } from '../composables/useAuth'
import { call, type Project, type Publish, type Version } from './api'

const props = defineProps<{ open: boolean; project: Project; game: Version }>()
const emit = defineEmits<{ close: []; published: [project: Project] }>()
const { locale } = useI18n()
const router = useRouter()
const tr = (zh: string, en: string) => locale.value === 'en' ? en : zh
const { authState } = useAuth()
// Author name defaults to the last one this account used, else the account name. Same as the phone app.
// No key until the session is restored, so names never land in a shared slot.
const authorKey = () => authState.user?.id ? `studio:author:${authState.user.id}` : ''
function accountName() {
  const user = authState.user
  const email = user?.email?.trim() || ''
  const at = email.indexOf('@')
  return (at > 0 ? email.slice(0, at) : email) || user?.phoneMasked?.trim() || ''
}
function defaultAuthor() {
  const key = authorKey()
  try { return (key && localStorage.getItem(key)?.trim()) || accountName() } catch { return accountName() }
}
const form = ref({ title: '', description: '', authorName: '' })
const sending = ref(false), error = ref('')
const done = ref<Publish>()
const last = computed(() => props.project.publishes?.filter(p => p.status !== 'draft' && p.status !== 'abandoned').at(-1))
// The latest record of this version. Once past draft, the same version is never sent again.
const mine = computed(() => props.project.publishes?.filter(p => p.version === props.game.version).at(-1))
const submitted = computed(() => mine.value && mine.value.status !== 'draft' ? mine.value : undefined)

watch(() => props.open, open => {
  if (!open) return
  done.value = undefined
  error.value = ''
  form.value = { title: props.game.title, description: props.game.description || props.game.title,
    authorName: defaultAuthor() || props.project.author || '' }
}, { immediate: true })

function close() {
  if (!sending.value) emit('close')
}
async function login() {
  try {
    await ElMessageBox.confirm(tr('发布需要先登录账号，现在去登录吗？', 'Sign in to publish. Go to sign in now?'),
      tr('未登录', 'Not signed in'), { confirmButtonText: tr('去登录', 'Sign in'), type: 'info' })
  } catch { return }
  emit('close')
  await router.push('/account')
}
async function send() {
  // The token is read here and passed along for this request only. The main process never stores it.
  const token = getToken()
  if (!token) return login()
  sending.value = true
  error.value = ''
  const key = authorKey()
  try { if (key) localStorage.setItem(key, form.value.authorName.trim()) } catch { /* only a default */ }
  try {
    const { project } = await call<{ project: Project }>('publish', { id: props.project.id, version: props.game.version,
      token, ...form.value })
    done.value = project.publishes?.filter(p => p.version === props.game.version).at(-1)
    emit('published', project)
  } catch (e) {
    const failure = e as Error & { code?: string }
    if (failure.code === 'AUTH_REQUIRED') { sending.value = false; return login() }
    error.value = failure.message
  } finally { sending.value = false }
}
function authorPage() {
  void call('authorPage').catch(e => { error.value = String(e) })
}
</script>

<style scoped>
.hint { font-size:13px; color:var(--text-muted); line-height:1.7; margin:0 0 6px }
.author-hint { display:block; width:100%; margin:4px 0 0 }
[role=alert] { color:var(--el-color-danger); font-size:13px; overflow-wrap:anywhere; white-space:pre-wrap }
</style>
