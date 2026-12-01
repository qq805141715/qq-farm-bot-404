import { useStorage } from '@vueuse/core'
import NProgress from 'nprogress'
import { createRouter, createWebHistory } from 'vue-router'
import { menuRoutes } from './menu'
import 'nprogress/nprogress.css'

NProgress.configure({ showSpinner: false })

const adminToken = useStorage('admin_token', '')

function readStoredUser(): any {
  try {
    return JSON.parse(localStorage.getItem('user_info') || 'null')
  }
  catch {
    return null
  }
}

function isStoredUserExpired(user: any): boolean {
  if (!user || user.role === 'admin')
    return false
  const card = user.card
  if (!card)
    return true
  if (card.enabled === false)
    return true
  return !!card.expiresAt && Date.now() > Number(card.expiresAt)
}

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    {
      path: '/',
      component: () => import('@/layouts/DefaultLayout.vue'),
      children: menuRoutes.map(route => ({
        path: route.path,
        name: route.name,
        component: route.component,
        meta: { adminOnly: route.adminOnly === true },
      })),
    },
    { path: '/login', name: 'login', component: () => import('@/views/Login.vue') },
    { path: '/renewal', redirect: '/' },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

router.beforeEach(async (to) => {
  NProgress.start()
  const storedUser = readStoredUser()
  const expired = isStoredUserExpired(storedUser)

  // 上游后端只签发 x-admin-token，没有免密入口；未登录时统一去登录页并记住来路。
  if (!adminToken.value && to.name !== 'login') {
    return { name: 'login', query: to.fullPath === '/' ? {} : { redirect: to.fullPath } }
  }
  if (adminToken.value && to.name === 'login') {
    // Expired users stay on the login page to redeem a renewal card.
    if (!expired)
      return { path: '/' }
    return true
  }
  if (adminToken.value && expired) {
    return { name: 'login', query: to.fullPath === '/' ? {} : { redirect: to.fullPath } }
  }
  if (to.meta.adminOnly && storedUser && storedUser.role !== 'admin')
    return { path: '/' }
  return true
})

router.afterEach(() => NProgress.done())

export default router
