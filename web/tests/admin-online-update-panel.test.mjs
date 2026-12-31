import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const webRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.join(webRoot, '..')
const read = rel => fs.readFileSync(path.join(webRoot, rel), 'utf8')
const readRepo = rel => fs.readFileSync(path.join(repoRoot, rel), 'utf8')

test('后台面板提供在线更新标签并接入检查/一键更新接口', () => {
  const tabs = read('src/components/admin/AdminPanelTabs.vue')
  assert.match(tabs, /'update'/)
  const admin = read('src/views/AdminPanel.vue')
  assert.match(admin, /import AdminOnlineUpdatePanel/)
  assert.match(admin, /key: 'update', label: '在线更新'/)
  assert.match(admin, /<AdminOnlineUpdatePanel v-else-if="activeTab === 'update'" \/>/)

  const panel = read('src/components/admin/AdminOnlineUpdatePanel.vue')
  assert.match(panel, /检查更新/)
  assert.match(panel, /一键更新/)
  assert.match(panel, /qq805141715\/qq-farm-bot-404/)
  assert.match(panel, /docs\/online-update\.md/)

  const composable = read('src/composables/useAdminOnlineUpdate.ts')
  assert.match(composable, /api\.get\('\/api\/update\/status'/)
  assert.match(composable, /api\.post\('\/api\/update\/check'/)
  assert.match(composable, /api\.post\('\/api\/update\/apply'/)
  assert.match(composable, /checkedAt/)
})

test('在线更新宿主机脚本与 systemd 请求触发配置随仓库提供', () => {
  const script = readRepo('tools/online-update/qq-farm-online-update.py')
  assert.match(script, /REPO = os\.environ\.get\("UPDATE_REPO", "qq805141715\/qq-farm-bot-404"\)/)
  assert.match(script, /BRANCH = os\.environ\.get\("UPDATE_BRANCH", "custom"\)/)
  assert.match(script, /update-check-request/)
  assert.match(script, /update-request\.json/)
  assert.match(script, /update-status\.json/)
  assert.match(script, /def check_remote/)
  assert.match(script, /def apply_update/)
  assert.match(script, /AUTO_APPLY/)
  assert.match(script, /unattended = AUTO_APPLY and not check_requested and not apply_requested/)
  assert.match(readRepo('tools/online-update/systemd/qq-farm-online-update.service'), /qq-farm-online-update\.py --once/)
  assert.match(readRepo('tools/online-update/systemd/qq-farm-online-update.path'), /update-request\.json/)
  assert.match(readRepo('docs/online-update.md'), /后台 → 在线更新/)
})
