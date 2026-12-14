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

function isElevatedRole(role: unknown): boolean {
  return role === 'admin' || role === 'super_admin'
}

function isStoredUserExpired(user: any): boolean {
  if (!user || isElevatedRole(user.role))
    return false
  const card = user.card
  if (!card)
    return true
  if (card.enabled === false)
    return false
  if (card.isPermanent === true || card.days === -1 || card.expiresAt === null || card.expiresAt === undefined)
    return false
  return Date.now() > Number(card.expiresAt)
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
    // 后台管理由 menuRoutes 提供，作为 DefaultLayout 的子路由，复用外层滚动容器。
    { path: '/renewal', name: 'renewal', component: () => import('@/views/Renewal.vue') },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

router.beforeEach(async (to) => {
  NProgress.start()
  const storedUser = readStoredUser()
  const expired = isStoredUserExpired(storedUser)

  // 未登录：登录页与续费中心可访问，其余跳登录并记住来路。
  if (!adminToken.value && to.name !== 'login' && to.name !== 'renewal') {
    return { name: 'login', query: to.fullPath === '/' ? {} : { redirect: to.fullPath } }
  }
  if (adminToken.value && to.name === 'login') {
    return expired ? { name: 'renewal' } : { path: '/' }
  }
  if (adminToken.value && expired && to.name !== 'renewal') {
    return { name: 'renewal', query: to.fullPath === '/' ? undefined : { redirect: to.fullPath } }
  }
  if (to.meta.adminOnly && storedUser && !isElevatedRole(storedUser.role)) {
    return { path: '/' }
  }
  return true
})

router.afterEach(() => NProgress.done())

export default router
