<template>
  <form class="questions" @submit.prevent="submit">
    <fieldset v-for="(row, i) in questions" :key="i" :disabled="disabled">
      <legend>{{ i + 1 }}. {{ row.question }}</legend>
      <div class="options">
        <button v-for="(option, j) in row.options" :key="j" type="button" :class="{ on: picks[i] === j }"
          :aria-pressed="picks[i] === j" @click="picks[i] = j">
          {{ option }}<small v-if="j === 0">{{ tr('推荐', 'Recommended') }}</small>
        </button>
        <button type="button" :class="{ on: picks[i] === -1 }" :aria-pressed="picks[i] === -1" @click="pickOther(i)">
          {{ tr('其他', 'Other') }}
        </button>
      </div>
      <input v-if="picks[i] === -1" :ref="el => inputs[i] = el as HTMLInputElement" v-model="custom[i]"
        maxlength="200" :placeholder="tr('写下你的想法', 'Your answer')" />
    </fieldset>
    <footer>
      <span>{{ tr('已默认选中推荐项，也可以直接在下方输入框说明', 'Recommended answers are preselected. You can also type below.') }}</span>
      <el-button type="primary" native-type="submit" :disabled="disabled || !ready">{{ tr('开始制作', 'Build it') }}</el-button>
    </footer>
  </form>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Question } from './api'

const props = defineProps<{ questions: Question[]; disabled: boolean }>()
const emit = defineEmits<{ answer: [prompt: string] }>()
const { locale } = useI18n()
const tr = (zh: string, en: string) => locale.value === 'en' ? en : zh
const picks = ref(props.questions.map(() => 0))
const custom = ref(props.questions.map(() => ''))
const inputs: HTMLInputElement[] = []
const answer = (i: number) => picks.value[i] === -1 ? custom.value[i]!.trim() : props.questions[i]!.options[picks.value[i]!]
const ready = computed(() => props.questions.every((_, i) => answer(i)))
async function pickOther(i: number) {
  picks.value[i] = -1
  await nextTick()
  inputs[i]?.focus()
}
function submit() {
  if (props.disabled || !ready.value) return
  const lines = props.questions.map((row, i) => `${i + 1}. ${row.question} ${answer(i)}`)
  emit('answer', [tr('我的回答：', 'My answers:'), ...lines,
    tr('请按这些回答直接开始制作。', 'Please build the game with these answers now.')].join('\n'))
}
</script>

<style scoped>
.questions { margin:4px 0 14px; padding:14px; border:1px solid var(--border-subtle); border-radius:8px; background:var(--bg-app); display:flex; flex-direction:column; gap:14px }
fieldset { border:0; margin:0; padding:0; min-width:0 }
legend { padding:0; margin-bottom:8px; font-weight:600; color:var(--text-primary) }
.options { display:flex; flex-wrap:wrap; gap:8px }
.options button { cursor:pointer; font:inherit; font-size:13px; line-height:1.4; padding:6px 12px; border-radius:16px; border:1px solid var(--border-strong); background:var(--bg-surface); color:var(--text-secondary); display:inline-flex; align-items:center; gap:6px }
.options button:hover:not(:disabled) { border-color:var(--accent); color:var(--text-primary) }
.options button.on { border-color:var(--accent); background:var(--accent-glow); color:var(--text-primary) }
.options button:disabled { cursor:default; opacity:.6 }
small { font-size:11px; color:var(--accent) }
input { margin-top:8px; width:100%; box-sizing:border-box; font:inherit; font-size:13px; padding:7px 10px; border-radius:6px; border:1px solid var(--border-strong); background:var(--bg-surface); color:var(--text-primary); outline:none }
input:focus { border-color:var(--accent) }
footer { display:flex; align-items:center; gap:12px; flex-wrap:wrap }
footer span { flex:1; min-width:150px; font-size:12px; color:var(--text-muted); line-height:1.5 }
</style>
