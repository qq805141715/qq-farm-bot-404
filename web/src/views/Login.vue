<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import { useAppStore } from '@/stores/app'
import { useUserStore } from '@/stores/user'

const route = useRoute()
const appStore = useAppStore()
const userStore = useUserStore()

type Mode = 'login' | 'register' | 'renew'
const mode = ref<Mode>('login')
const username = ref('')
const password = ref('')
const confirmPassword = ref('')
const cardCode = ref('')
const submitting = ref(false)
const errorMessage = ref('')
const successMessage = ref('')
const blockedUntil = ref(0)
const now = ref(Date.now())
const countdown = setInterval(() => now.value = Date.now(), 1000)

const brandTitle = computed(() => appStore.loginPageConfig.title || 'QQ农场智能助手')
const brandSubtitle = computed(() => appStore.loginPageConfig.loginSubtitle || '欢迎回来，开启智慧农耕之旅')
const blockedRemaining = computed(() => Math.max(0, blockedUntil.value - now.value))
const blockedText = computed(() => {
  const seconds = Math.ceil(blockedRemaining.value / 1000)
  if (seconds <= 0)
    return ''
  if (seconds >= 60)
    return `${Math.ceil(seconds / 60)} 分钟`
  return `${seconds} 秒`
})

const usernameValid = computed(() => {
  const name = username.value.trim()
  if (!name)
    return { valid: false, message: '' }
  if (name.length < 3)
    return { valid: false, message: '用户名至少 3 位' }
  if (name.length > 32)
    return { valid: false, message: '用户名最多 32 位' }
  if (!/^\w+$/.test(name))
    return { valid: false, message: '只能包含字母、数字、下划线' }
  return { valid: true, message: '' }
})

const passwordStrength = computed(() => {
  const pwd = password.value
  if (!pwd)
    return { score: 0, level: '', color: '#e5e7eb', valid: false }
  let score = 0
  if (pwd.length >= 6) score++
  if (pwd.length >= 10) score++
  let typeCount = 0
  if (/[a-z]/.test(pwd)) typeCount++
  if (/[A-Z]/.test(pwd)) typeCount++
  if (/\d/.test(pwd)) typeCount++
  if (/[!@#$%^&*(),.?":{}|<>_\-+=[\]\\;'/`~]/.test(pwd)) typeCount++
  if (typeCount >= 2) score += 2
  if (typeCount >= 3) score++
  if (typeCount >= 4) score++
  if (['password', '123456', 'qwerty', 'abc123', '111111', '000000'].some(item => pwd.toLowerCase().includes(item)))
    score = Math.max(0, score - 2)
  const level = score <= 2 ? '弱' : score <= 4 ? '中' : '强'
  const color = score <= 2 ? '#ef5350' : score <= 4 ? '#ffa726' : '#43a047'
  return { score, level, color, valid: pwd.length >= 6 && typeCount >= 2 }
})

const passwordMismatch = computed(() => !!confirmPassword.value && password.value !== confirmPassword.value)
const canSubmitLogin = computed(() => !!username.value.trim() && !!password.value && !submitting.value && blockedRemaining.value <= 0)
const canSubmitRegister = computed(() => usernameValid.value.valid && passwordStrength.value.valid && !passwordMismatch.value && !!confirmPassword.value && !!cardCode.value.trim() && !submitting.value)
const canSubmitRenew = computed(() => !!cardCode.value.trim() && !submitting.value)

const showPasswordForm = ref(false)
const newPassword = ref('')
const confirmNewPassword = ref('')
const changingPassword = ref(false)
const changeMessage = ref('')
const newPasswordMismatch = computed(() => !!confirmNewPassword.value && newPassword.value !== confirmNewPassword.value)
const canChangePassword = computed(() => !!newPassword.value && newPassword.value === confirmNewPassword.value && !changingPassword.value)

function failureMessage(error: any) {
  const payload = error?.response?.data
  const remainingMs = Number(payload?.remainingMs) || 0
  if (payload?.errorType === 'locked')
    return `连续登录失败次数过多，账号已锁定，请在 ${Math.max(1, Math.ceil(remainingMs / 60000))} 分钟后重试`
  if (payload?.errorType === 'rate_limit')
    return `登录尝试过于频繁，请在 ${Math.max(1, Math.ceil(remainingMs / 1000))} 秒后重试`
  return String(payload?.error || error?.message || '操作失败，请稍后重试')
}

function resetMessages() {
  errorMessage.value = ''
  successMessage.value = ''
  changeMessage.value = ''
}

function switchMode(next: Mode) {
  mode.value = next
  showPasswordForm.value = false
  resetMessages()
  if (next !== 'register')
    confirmPassword.value = ''
}

async function submitLogin() {
  if (!canSubmitLogin.value)
    return
  submitting.value = true
  resetMessages()
  try {
    const result = await userStore.login(username.value.trim(), password.value)
    if (!result.ok) {
      const remainingMs = Number(result.remainingMs) || 0
      if (result.errorType === 'locked' || result.errorType === 'rate_limit')
        blockedUntil.value = Date.now() + remainingMs
      errorMessage.value = result.error || '登录失败'
      return
    }

    if (result.data?.expired) {
      mode.value = 'renew'
      successMessage.value = '账号已过期，请输入卡密续费后继续使用'
      cardCode.value = ''
      return
    }

    if (result.data?.mustChangePassword) {
      showPasswordForm.value = true
      changeMessage.value = '当前仍是默认密码，请先修改'
      return
    }

    await goHome()
  }
  catch (error: any) {
    const payload = error?.response?.data
    const remainingMs = Number(payload?.remainingMs) || 0
    if (payload?.errorType === 'locked' || payload?.errorType === 'rate_limit')
      blockedUntil.value = Date.now() + remainingMs
    errorMessage.value = failureMessage(error)
  }
  finally {
    submitting.value = false
  }
}

async function submitRegister() {
  if (!canSubmitRegister.value)
    return
  submitting.value = true
  resetMessages()
  try {
    const result = await userStore.register(username.value.trim(), password.value, cardCode.value.trim())
    if (!result?.ok) {
      errorMessage.value = result?.error || '注册失败'
      return
    }
    successMessage.value = '注册成功，请使用新账号登录'
    mode.value = 'login'
    password.value = ''
    confirmPassword.value = ''
    cardCode.value = ''
  }
  catch (error: any) {
    errorMessage.value = failureMessage(error)
  }
  finally {
    submitting.value = false
  }
}

async function submitRenew() {
  if (!canSubmitRenew.value)
    return
  submitting.value = true
  resetMessages()
  try {
    const result = await userStore.renew(cardCode.value.trim())
    if (!result?.ok) {
      errorMessage.value = result?.error || '续费失败'
      return
    }
    successMessage.value = '续费成功，正在进入面板…'
    await userStore.fetchUserInfo()
    await new Promise(resolve => setTimeout(resolve, 400))
    await goHome()
  }
  catch (error: any) {
    errorMessage.value = failureMessage(error)
  }
  finally {
    submitting.value = false
  }
}

async function changePassword() {
  if (!canChangePassword.value)
    return
  changingPassword.value = true
  changeMessage.value = ''
  try {
    const result = await userStore.changePassword(password.value, newPassword.value)
    if (!result?.ok)
      throw new Error(String(result?.error || '密码修改失败'))
    userStore.token = ''
    userStore.userInfo = null
    password.value = ''
    newPassword.value = ''
    confirmNewPassword.value = ''
    showPasswordForm.value = false
    mode.value = 'login'
    successMessage.value = '密码已修改，请使用新密码重新登录'
  }
  catch (error: any) {
    changeMessage.value = failureMessage(error)
  }
  finally {
    changingPassword.value = false
  }
}

async function goHome() {
  const redirect = typeof route.query.redirect === 'string' ? route.query.redirect : '/'
  try {
    localStorage.removeItem('current_account_id')
  }
  catch {}
  // 整页跳转，避免上一个账号的 Pinia/WebSocket 状态残留。
  window.location.assign(redirect.startsWith('/') ? redirect : '/')
}

onMounted(async () => {
  if (!userStore.isLoggedIn)
    return
  await userStore.fetchUserInfo()
  if (userStore.isExpired && !userStore.isAdmin) {
    mode.value = 'renew'
    username.value = userStore.username
  }
})

onBeforeUnmount(() => clearInterval(countdown))
</script>

<template>
  <div class="login-root h-full w-full overflow-auto" :style="{ color: 'var(--theme-text)' }">
    <div class="mx-auto max-w-md min-h-full flex flex-col justify-center gap-6 px-5 py-10">
      <header class="flex flex-col items-center gap-3 text-center">
        <div class="h-14 w-14 flex items-center justify-center overflow-hidden rounded-2xl shadow-sm ring-1 ring-white/40">
          <img src="/icon.png" :alt="`${brandTitle}图标`" class="h-full w-full object-cover">
        </div>
        <h1 class="text-xl font-bold sm:text-2xl">
          {{ brandTitle }}
        </h1>
        <p class="text-sm" :style="{ color: 'var(--muted-text)' }">
          {{ mode === 'renew' ? '账号已过期，输入卡密即可继续使用' : brandSubtitle }}
        </p>
      </header>

      <section class="ui-card-elevated rounded-2xl p-5 sm:p-6">
        <div v-if="mode !== 'renew'" class="mb-4 grid grid-cols-2 gap-2">
          <button
            type="button"
            class="rounded-lg px-3 py-2 text-sm font-medium transition"
            :style="mode === 'login' ? { background: 'var(--theme-primary)', color: '#fff' } : { color: 'var(--muted-text)' }"
            @click="switchMode('login')"
          >
            登录
          </button>
          <button
            type="button"
            class="rounded-lg px-3 py-2 text-sm font-medium transition"
            :style="mode === 'register' ? { background: 'var(--theme-primary)', color: '#fff' } : { color: 'var(--muted-text)' }"
            @click="switchMode('register')"
          >
            注册
          </button>
        </div>

        <!-- Login -->
        <form v-if="mode === 'login' && !showPasswordForm" class="flex flex-col gap-4" @submit.prevent="submitLogin">
          <BaseInput v-model="username" label="用户名" autocomplete="username" placeholder="请输入用户名" :disabled="submitting" />
          <BaseInput v-model="password" type="password" label="密码" autocomplete="current-password" placeholder="请输入密码" :disabled="submitting" />

          <p v-if="errorMessage" role="alert" class="text-sm text-red-600 dark:text-red-400">
            {{ errorMessage }}{{ blockedRemaining > 0 ? `（剩余 ${blockedText}）` : '' }}
          </p>
          <p v-else-if="successMessage" class="text-sm text-green-700 dark:text-green-400">
            {{ successMessage }}
          </p>

          <BaseButton type="submit" :loading="submitting" :disabled="!canSubmitLogin" block>
            登录
          </BaseButton>
          <div class="flex items-center justify-between text-sm">
            <button type="button" :style="{ color: 'var(--theme-primary)' }" @click="switchMode('register')">
              没有账号？立即注册
            </button>
            <button type="button" :style="{ color: 'var(--muted-text)' }" @click="showPasswordForm = true; resetMessages()">
              修改密码
            </button>
          </div>
        </form>

        <!-- Register -->
        <form v-else-if="mode === 'register'" class="flex flex-col gap-4" @submit.prevent="submitRegister">
          <BaseInput
            v-model="username"
            label="用户名"
            autocomplete="username"
            placeholder="3-32 位字母、数字或下划线"
            :error="username && !usernameValid.valid ? usernameValid.message : ''"
            :disabled="submitting"
          />
          <BaseInput v-model="password" type="password" label="密码" autocomplete="new-password" placeholder="至少 6 位，包含两种以上字符" :disabled="submitting" />
          <div v-if="password" class="flex flex-col gap-1">
            <div class="h-1.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
              <div class="h-full transition-all" :style="{ width: `${Math.min(100, passwordStrength.score / 6 * 100)}%`, background: passwordStrength.color }" />
            </div>
            <span class="text-xs" :style="{ color: passwordStrength.color }">密码强度：{{ passwordStrength.level }}</span>
          </div>
          <BaseInput v-model="confirmPassword" type="password" label="确认密码" autocomplete="new-password" :error="passwordMismatch ? '两次输入的密码不一致' : ''" :disabled="submitting" />
          <BaseInput v-model="cardCode" label="时间卡密" placeholder="注册必须使用时间卡密" :disabled="submitting" />

          <p v-if="errorMessage" role="alert" class="text-sm text-red-600 dark:text-red-400">
            {{ errorMessage }}
          </p>
          <p v-else-if="successMessage" class="text-sm text-green-700 dark:text-green-400">
            {{ successMessage }}
          </p>

          <BaseButton type="submit" :loading="submitting" :disabled="!canSubmitRegister" block>
            注册
          </BaseButton>
          <button type="button" class="text-sm" :style="{ color: 'var(--theme-primary)' }" @click="switchMode('login')">
            已有账号？返回登录
          </button>
        </form>

        <!-- Renew after expired login -->
        <form v-else-if="mode === 'renew'" class="flex flex-col gap-4" @submit.prevent="submitRenew">
          <div class="rounded-lg px-3 py-2 text-sm" :style="{ background: 'color-mix(in srgb, var(--theme-primary) 10%, transparent)', color: 'var(--muted-text)' }">
            当前账号：<b :style="{ color: 'var(--theme-text)' }">{{ username || userStore.username }}</b>
            <br>
            到期时间：{{ userStore.expireTimeText }}
          </div>
          <BaseInput v-model="cardCode" label="续费卡密" placeholder="请输入时间卡密或额度卡密" :disabled="submitting" />
          <p v-if="errorMessage" role="alert" class="text-sm text-red-600 dark:text-red-400">
            {{ errorMessage }}
          </p>
          <p v-else-if="successMessage" class="text-sm text-green-700 dark:text-green-400">
            {{ successMessage }}
          </p>
          <BaseButton type="submit" :loading="submitting" :disabled="!canSubmitRenew" block>
            立即续费
          </BaseButton>
          <button type="button" class="text-sm" :style="{ color: 'var(--muted-text)' }" @click="switchMode('login')">
            返回登录
          </button>
        </form>

        <!-- Change password -->
        <form v-if="showPasswordForm" class="mt-5 flex flex-col gap-4 border-t border-gray-100 pt-5 dark:border-gray-700" @submit.prevent="changePassword">
          <p class="text-sm font-medium">
            修改登录密码
          </p>
          <p v-if="!changeMessage" class="text-xs -mt-2" :style="{ color: 'var(--muted-text)' }">
            修改成功后需要用新密码重新登录。
          </p>
          <BaseInput v-model="newPassword" type="password" label="新密码" autocomplete="new-password" :disabled="changingPassword" />
          <BaseInput v-model="confirmNewPassword" type="password" label="确认新密码" autocomplete="new-password" :error="newPasswordMismatch ? '两次输入的密码不一致' : ''" :disabled="changingPassword" />
          <p v-if="changeMessage" class="text-sm text-amber-600 dark:text-amber-400">
            {{ changeMessage }}
          </p>
          <div class="flex gap-3">
            <BaseButton type="submit" variant="success" :loading="changingPassword" :disabled="!canChangePassword" class="flex-1">
              保存新密码
            </BaseButton>
            <BaseButton variant="ghost" type="button" :disabled="changingPassword" @click="showPasswordForm = false">
              收起
            </BaseButton>
          </div>
        </form>
      </section>
    </div>
  </div>
</template>

<style scoped>
.login-root {
  background: var(--app-bg);
}
</style>
