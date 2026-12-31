import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import api from '@/api'
import { useToastStore } from '@/stores/toast'

export interface OnlineUpdateStatus {
  state?: 'idle' | 'running' | 'success' | 'failed' | 'unknown'
  step?: string
  hasUpdate?: boolean
  behind?: number
  deployed?: string
  deployedShort?: string
  latest?: string
  latestShort?: string
  commits?: string[]
  message?: string
  checkedAt?: number
  updatedAt?: number
  requestPending?: boolean
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function useAdminOnlineUpdate() {
  const toast = useToastStore()
  const status = ref<OnlineUpdateStatus | null>(null)
  const statusLoaded = ref(false)
  const checking = ref(false)
  const applying = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let unmounted = false

  const running = computed(() => status.value?.state === 'running' || !!status.value?.requestPending)
  const hasUpdate = computed(() => !!status.value?.hasUpdate)
  const succeeded = computed(() => status.value?.state === 'success')
  const failed = computed(() => status.value?.state === 'failed')
  const notInstalled = computed(() => statusLoaded.value && !status.value?.checkedAt)

  async function fetchStatus() {
    try {
      const res = await api.get('/api/update/status', { skipErrorToast: true } as any)
      status.value = (res.data && res.data.data) || null
      statusLoaded.value = true
    }
    catch {
      // 面板更新重启期间接口会短暂不可用，保持上次状态等待重连。
    }
  }

  function schedule(delay?: number) {
    if (unmounted)
      return
    if (timer)
      clearTimeout(timer)
    const busy = running.value || checking.value
    timer = setTimeout(async () => {
      await fetchStatus()
      schedule()
    }, delay ?? (busy ? 2000 : 15000))
  }

  async function refresh() {
    await fetchStatus()
    schedule()
  }

  async function check() {
    if (checking.value || running.value)
      return
    checking.value = true
    try {
      const before = Number(status.value?.checkedAt) || 0
      await api.post('/api/update/check', {}, { skipErrorToast: true } as any)
      const deadline = Date.now() + 30000
      let updated = false
      while (Date.now() < deadline) {
        await sleep(1200)
        await fetchStatus()
        if ((Number(status.value?.checkedAt) || 0) > before) {
          updated = true
          break
        }
      }
      if (!updated) {
        toast.warning('检查请求已提交，等待宿主机更新器响应。若长期无响应，请确认已安装在线更新服务。')
      }
      else if (status.value?.state === 'failed') {
        toast.error(status.value?.message || '检查更新失败')
      }
      else if (status.value?.hasUpdate) {
        toast.success(status.value?.message || '发现新版本')
      }
      else {
        toast.success(status.value?.message || '已是最新版本')
      }
    }
    catch (error: any) {
      toast.error(error?.response?.data?.error || '触发检查更新失败')
    }
    finally {
      checking.value = false
      schedule()
    }
  }

  async function apply() {
    if (!hasUpdate.value || running.value)
      return
    applying.value = true
    try {
      await api.post('/api/update/apply', {}, { skipErrorToast: true } as any)
      await sleep(500)
      await fetchStatus()
      toast.success('已提交更新请求，正在等待宿主机更新器执行')
      schedule(1000)
    }
    catch (error: any) {
      toast.error(error?.response?.data?.error || '提交更新请求失败')
    }
    finally {
      applying.value = false
    }
  }

  onMounted(async () => {
    await fetchStatus()
    schedule()
  })

  onBeforeUnmount(() => {
    unmounted = true
    if (timer)
      clearTimeout(timer)
  })

  return {
    status,
    statusLoaded,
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
    fetchStatus,
  }
}
