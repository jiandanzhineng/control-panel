<template>
  <el-button class="studio-log" :icon="Document" :disabled="disabled" @click="open = true; refresh()">{{ tr('调试日志', 'Logs') }}</el-button>
  <el-dialog v-model="open" :title="tr('调试日志', 'Diagnostics')" width="min(780px,94vw)" top="10vh" append-to-body>
    <div class="tools">
      <span>{{ tr('本机最近 200 条 · 不含密钥、对话和源码', 'Last 200 local events · No keys, messages or source') }}</span>
      <el-button :icon="Refresh" :loading="loading" :title="tr('刷新', 'Refresh')" @click="refresh" />
      <el-button :icon="Download" :disabled="loading || !rows.length" @click="download">{{ tr('导出', 'Export') }}</el-button>
    </div>
    <div class="events">
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="!rows.length">{{ loading ? tr('读取中…', 'Loading…') : tr('暂无记录', 'No entries') }}</p>
      <div v-for="(row, i) in rows" :key="i" class="entry" :class="{ failure: /failed|error|rejected/.test(row.event) }">
        <time :title="row.at">{{ new Date(row.at).toLocaleString(locale, { hour12: false }) }}</time>
        <b :title="row.event">{{ tr(events[row.event] || row.event, row.event) }}</b>
        <span :title="row.trace || row.project">{{ details(row) }}</span>
      </div>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Document, Download, Refresh } from '@element-plus/icons-vue'
import { call } from './api'

defineProps<{ disabled?: boolean }>()
type Entry = {
  at: string; event: string; project?: string; trace?: string; mode?: string; capability?: string; reason?: string
  version?: number; base?: number; ms?: number; status?: number; chars?: number; slot?: number
  count?: number; line?: number; column?: number; value?: number; model?: string
}
const { locale } = useI18n()
const tr = (zh: string, en: string) => locale.value === 'en' ? en : zh
const open = ref(false), loading = ref(false), error = ref('')
const rows = ref<Entry[]>([])
const events: Record<string, string> = {
  'chat.begin': '开始生成', 'chat.http': '接口响应', 'chat.reply': '收到回复', 'chat.saved': '保存完成',
  'chat.failed': '生成失败', 'chat.cancelled': '生成取消', 'game.ready': '加载试玩', 'game.error': '运行出错',
  'game.import': '导入游戏', 'game.checkout': '切换版本', 'game.convert': '另存模拟版', 'game.delete': '删除游戏',
  'device.input': '输入变化', 'device.output': '反馈触发', 'device.idle': '反馈结束', 'device.rejected': '拒绝指令',
  'device.cooldown': '冷却中', 'devices.open': '选择设备', 'devices.start': '开始真机试玩',
  'devices.close': '结束设备会话', 'devices.error': '设备异常',
}
const reasons: Record<string,string> = {
  config: '检查配置', request: '请求服务', timeout: '超时', response: '读取响应', validation: '校验游戏',
  storage: '本地读写', device: '设备通信', rejection: '未处理的异步异常', navigation: '页面跳转',
}
function details(row: Entry) {
  const version = row.version ?? row.base
  return [
    row.project?.slice(0, 6), version && `v${version}`, row.reason && tr(reasons[row.reason] || row.reason, row.reason),
    row.mode && (row.mode === 'mock' ? tr('模拟', 'Sim') : tr('真机', 'Live')),
    row.status && `HTTP ${row.status}`, row.ms != null && `${row.ms} ms`,
    row.chars != null && `${row.chars} ${tr('字符', 'chars')}`, row.line && `L${row.line}:${row.column || 0}`,
    row.count != null && `${row.count} ${tr('个设备', 'devices')}`, row.model, row.slot && `#${row.slot}`, row.capability,
    row.value != null && `= ${row.value}`,
  ].filter(Boolean).join(' · ')
}
async function refresh() {
  error.value = ''
  loading.value = true
  try { rows.value = await call<Entry[]>('diagnostics') }
  catch (e) { rows.value = []; error.value = String(e) }
  finally { loading.value = false }
}
function download() {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(rows.value, null, 2)], { type: 'application/json' }))
  link.download = `studio-log-${Date.now()}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 3000)
}
</script>

<style scoped>
.tools { display:flex; align-items:center; margin-bottom:12px; font-size:13px; color:var(--text-secondary) }
.tools span { margin-right:auto }
.events { overflow:auto; max-height:58vh; font-size:13px }
.entry { display:grid; grid-template-columns:165px 120px 1fr; gap:8px; align-items:center; border-top:1px solid var(--border-subtle); padding:9px 0; overflow-wrap:anywhere }
time { font-variant-numeric:tabular-nums; color:var(--text-secondary) }
.failure,[role=alert] { color:var(--el-color-danger) }
</style>
