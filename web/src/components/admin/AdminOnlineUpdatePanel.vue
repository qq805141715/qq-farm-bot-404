<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useAdminOnlineUpdate } from '@/composables/useAdminOnlineUpdate'

const {
  status,
  checking,
  applying,
  running,
  hasUpdate,
  succeeded,
  failed,
  notInstalled,
  check,
  apply,
  refresh,
} = useAdminOnlineUpdate()

const showConfirm = ref(false)

const steps = [
  { key: 'prepare', label: '准备' },
  { key: 'build', label: '构建' },
  { key: 'restart', label: '重启' },
  { key: 'health', label: '健康检查' },
]
const activeStep = computed(() => steps.findIndex(step => step.key === status.value?.step))
const commits = computed(() => (status.value?.commits || []).slice(0, 20))
const checkedText = computed(() => {
  const ts = Number(status.value?.checkedAt) || 0
  if (!ts)
    return '尚未检查'
  const date = new Date(ts)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
})

watch(running, (value) => {
  if (value)
    showConfirm.value = false
})

function requestApply() {
  if (!hasUpdate.value || running.value)
    return
  showConfirm.value = true
}

async function confirmApply() {
  showConfirm.value = false
  await apply()
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 class="flex items-center gap-2 text-lg text-gray-900 font-bold dark:text-gray-100">
          <div class="i-carbon-cloud-download text-[var(--theme-primary)]" />
          在线更新
        </h3>
        <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
          从 GitHub 仓库 qq805141715/qq-farm-bot-404 的 custom 分支检查并拉取最新代码。
        </p>
      </div>
      <BaseButton variant="secondary" size="sm" :loading="checking" :disabled="running" @click="refresh">
        刷新状态
      </BaseButton>
    </div>

    <div class="flex flex-wrap items-center gap-3 rounded-2xl bg-gray-50 px-4 py-3 text-sm sm:gap-4 dark:bg-gray-900/40">
      <div>
        <div class="text-xs text-gray-500 dark:text-gray-400">
          当前版本
        </div>
        <div class="mt-1 font-semibold text-gray-900 tabular-nums dark:text-gray-100">
          {{ status?.deployedShort || '未知' }}
        </div>
      </div>
      <div class="i-carbon-arrow-right text-gray-400" />
      <div>
        <div class="text-xs text-gray-500 dark:text-gray-400">
          最新版本
        </div>
        <div class="mt-1 font-semibold tabular-nums" :class="hasUpdate ? 'text-emerald-600 dark:text-emerald-400' : 'text-gray-900 dark:text-gray-100'">
          {{ status?.latestShort || '未知' }}
        </div>
      </div>
      <div class="ml-auto text-xs text-gray-500 tabular-nums dark:text-gray-400">
        检查于 {{ checkedText }}
      </div>
    </div>

    <div v-if="running" class="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <template v-for="(step, index) in steps" :key="step.key">
          <div class="flex items-center gap-1.5">
            <span
              class="h-2 w-2 rounded-full"
              :class="activeStep > index ? 'bg-emerald-500' : activeStep === index ? 'bg-amber-500 animate-pulse' : 'bg-amber-200 dark:bg-amber-900'"
            />
            <span class="text-xs" :class="activeStep === index ? 'font-semibold' : 'opacity-75'">
              {{ step.label }}
            </span>
          </div>
          <span v-if="index < steps.length - 1" class="h-px w-5 bg-amber-200 dark:bg-amber-900" />
        </template>
      </div>
      <p class="text-xs leading-5">
        {{ status?.requestPending ? '已提交更新请求，等待宿主机更新器响应…' : (status?.message || '正在更新，页面会自动重连…') }}
      </p>
    </div>

    <template v-else>
      <div v-if="succeeded" class="rounded-2xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-300">
        {{ status?.message || '更新完成' }}。如页面数据未刷新，请手动刷新面板。
      </div>
      <div v-else-if="failed" class="rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300">
        {{ status?.message || '更新失败' }}
      </div>
      <div v-else-if="!status" class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-600 dark:bg-gray-900/40 dark:text-gray-300">
        正在读取更新状态…
      </div>
      <div v-else-if="notInstalled" class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-600 leading-6 dark:bg-gray-900/40 dark:text-gray-300">
        尚未检测到宿主机在线更新服务。请按
        <code class="rounded bg-gray-200 px-1 py-0.5 text-xs dark:bg-gray-700">docs/online-update.md</code>
        安装更新脚本和 systemd timer/path；安装完成后点击“检查更新”即可。
      </div>
      <div v-else-if="hasUpdate" class="rounded-2xl border border-emerald-200 bg-emerald-50/60 px-4 py-3 dark:border-emerald-900/50 dark:bg-emerald-950/20">
        <div class="text-sm text-emerald-800 font-semibold dark:text-emerald-300">
          发现 {{ status?.behind || commits.length || '若干' }} 个新提交
        </div>
        <ul v-if="commits.length" class="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-xl bg-white/70 px-3 py-2 text-xs text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
          <li v-for="(item, index) in commits" :key="index" class="truncate" :title="item">
            • {{ item }}
          </li>
        </ul>
        <p class="mt-3 text-xs text-amber-700 leading-5 dark:text-amber-300">
          点击一键更新后会拉取代码、重新构建并重启服务，期间面板会短暂断开。微信登录 Code 可能需要重新扫码。
        </p>
        <div v-if="showConfirm" class="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
          <span>确认更新到 {{ status?.latestShort }}？</span>
          <div class="ml-auto flex gap-2">
            <BaseButton variant="secondary" size="sm" @click="showConfirm = false">
              取消
            </BaseButton>
            <BaseButton variant="primary" size="sm" :loading="applying" @click="confirmApply">
              确认更新
            </BaseButton>
          </div>
        </div>
      </div>
      <div v-else class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-600 dark:bg-gray-900/40 dark:text-gray-300">
        {{ status?.message || '当前已是最新版本' }}
      </div>
    </template>

    <div class="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 pt-3 dark:border-gray-700">
      <span class="text-xs text-gray-500 dark:text-gray-400">
        {{ notInstalled ? '等待宿主机更新器首次响应' : '检查更新不会重启服务；只有点击“一键更新”才会构建并重启。' }}
      </span>
      <div class="flex flex-wrap gap-2">
        <BaseButton variant="secondary" :loading="checking" :disabled="running" @click="check">
          检查更新
        </BaseButton>
        <BaseButton
          v-if="hasUpdate && !running && !showConfirm"
          variant="primary"
          :loading="applying"
          @click="requestApply"
        >
          一键更新
        </BaseButton>
      </div>
    </div>
  </div>
</template>
