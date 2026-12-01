<script setup lang="ts">
import { computed, ref } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import { useToastStore } from '@/stores/toast'
import { useUserStore } from '@/stores/user'

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()

const userStore = useUserStore()
const toast = useToastStore()
const cardCode = ref('')
const loading = ref(false)
const errorMessage = ref('')

const canSubmit = computed(() => !!cardCode.value.trim() && !loading.value)

function close() {
  if (loading.value)
    return
  emit('update:modelValue', false)
  errorMessage.value = ''
  cardCode.value = ''
}

async function submit() {
  if (!canSubmit.value)
    return
  loading.value = true
  errorMessage.value = ''
  try {
    const result = await userStore.renew(cardCode.value.trim())
    if (!result?.ok) {
      errorMessage.value = result?.error || '续费失败'
      return
    }
    toast.success('续费成功')
    await userStore.fetchUserInfo()
    close()
  }
  catch (error: any) {
    errorMessage.value = String(error?.response?.data?.error || error?.message || '续费失败')
  }
  finally {
    loading.value = false
  }
}
</script>

<template>
  <div
    v-if="props.modelValue"
    class="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
    @click.self="close"
  >
    <div class="ui-card-elevated w-full max-w-md rounded-2xl p-5 sm:p-6" :style="{ color: 'var(--theme-text)' }">
      <div class="mb-4 flex items-start justify-between gap-3">
        <div>
          <h2 class="text-lg font-semibold">
            账号续费
          </h2>
          <p class="mt-1 text-xs" :style="{ color: 'var(--muted-text)' }">
            当前账号：{{ userStore.username }} · {{ userStore.expireTimeText }}
          </p>
        </div>
        <button
          type="button"
          class="h-8 w-8 flex items-center justify-center rounded-lg transition hover:bg-gray-100 dark:hover:bg-gray-700"
          :disabled="loading"
          @click="close"
        >
          <div class="i-carbon-close" />
        </button>
      </div>

      <div class="flex flex-col gap-4">
        <BaseInput
          v-model="cardCode"
          label="续费卡密"
          placeholder="请输入时间卡密或额度卡密"
          :disabled="loading"
        />
        <p class="text-xs" :style="{ color: 'var(--muted-text)' }">
          时间卡密会增加有效期，额度卡密会增加可添加的游戏账号数量。
        </p>
        <p v-if="errorMessage" class="text-sm text-red-600 dark:text-red-400">
          {{ errorMessage }}
        </p>
        <div class="flex gap-3">
          <BaseButton type="button" variant="primary" :loading="loading" :disabled="!canSubmit" class="flex-1" @click="submit">
            立即续费
          </BaseButton>
          <BaseButton type="button" variant="ghost" :disabled="loading" @click="close">
            取消
          </BaseButton>
        </div>
      </div>
    </div>
  </div>
</template>
