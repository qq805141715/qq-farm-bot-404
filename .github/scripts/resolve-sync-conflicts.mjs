// Resolve the known conflicts between upstream/main and the card-license customizations.
// Strategy: take upstream's latest version, then re-apply our maintained custom patch with
// `git apply --3way`. If upstream changed the same areas and the patch can no longer be
// applied, exit non-zero so the workflow aborts the merge and reports the conflicts instead
// of silently dropping either upstream features or card-license features.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' }
}

function fail(message, code = 1) {
  console.error(`::error::${message}`)
  process.exit(code)
}

const recipes = new Map([
  ['core/src/runtime/relogin-reminder.ts', '.github/sync-patches/relogin-reminder.patch'],
  ['web/src/components/Sidebar.vue', '.github/sync-patches/sidebar.patch'],
  ['web/src/router/menu.ts', '.github/sync-patches/menu.patch'],
  ['web/src/router/index.ts', '.github/sync-patches/router-index.patch'],
])

function conflicts() {
  return git(['diff', '--name-only', '--diff-filter=U']).stdout.split(/\r?\n/).filter(Boolean)
}

const conflicted = conflicts()
if (conflicted.length) {
  const unknown = conflicted.filter(file => !recipes.has(file))
  if (unknown.length) {
    fail(`No automatic resolution recipe for conflict(s): ${unknown.join(', ')}`)
  }

  for (const file of conflicted) {
    const patch = recipes.get(file)
    console.log(`Resolving ${file}: upstream version + ${patch}`)

    let result = git(['checkout', '--theirs', '--', file])
    if (result.status !== 0) {
      console.error(result.stderr)
      fail(`Could not take upstream side of ${file}`)
    }
    result = git(['add', '--', file])
    if (result.status !== 0) {
      console.error(result.stderr)
      fail(`Could not stage upstream side of ${file}`)
    }
    result = git(['apply', '--3way', '--whitespace=nowarn', patch])
    if (result.status !== 0) {
      console.error(result.stdout)
      console.error(result.stderr)
      fail(`Custom patch ${patch} no longer applies on ${file}; manual merge required`)
    }
    result = git(['add', '--', file])
    if (result.status !== 0) {
      console.error(result.stderr)
      fail(`Could not stage resolved ${file}`)
    }
  }
}

// Policy: upstream's sidebar GitHub-source link and its dedicated test stay removed.
const sidebarTest = 'web/tests/sidebar-github-link.test.mjs'
if (fs.existsSync(path.join(root, sidebarTest))) {
  const result = git(['rm', '-f', '--', sidebarTest])
  if (result.status !== 0) {
    console.error(result.stderr)
    fail(`Could not remove ${sidebarTest}`)
  }
  console.log(`Removed upstream-only policy test ${sidebarTest}`)
}

if (conflicts().length) {
  fail(`Unresolved conflicts remain: ${conflicts().join(', ')}`)
}

const sidebarFile = path.join(root, 'web/src/components/Sidebar.vue')
const sidebar = fs.readFileSync(sidebarFile, 'utf8')
if (sidebar.includes('i-carbon-logo-github') || /href="https:\/\/github\.com\/muyuewang\/qq-farm-bot-404"/.test(sidebar)) {
  fail('Policy check failed: Sidebar.vue still contains the upstream GitHub source link')
}

const menuFile = path.join(root, 'web/src/router/menu.ts')
const menu = fs.readFileSync(menuFile, 'utf8')
if (!menu.includes("path: 'admin'") || !menu.includes('restaurantView') || !menu.includes('getSceneMenuItems')) {
  fail('Policy check failed: menu.ts must expose both the restaurant scene routes and the card admin entry')
}

const routerIndexFile = path.join(root, 'web/src/router/index.ts')
const routerIndex = fs.readFileSync(routerIndexFile, 'utf8')
if (!routerIndex.includes('sceneRouteComponent(route)') || !routerIndex.includes('meta: { adminOnly: route.adminOnly === true }')) {
  fail('Policy check failed: router index.ts must keep scene route components and the admin-only route guard')
}
if (!routerIndex.includes("path: '/renewal', name: 'renewal'")) {
  fail('Policy check failed: router index.ts must keep the card renewal page route')
}

console.log('Upstream sync policy checks passed (sidebar link removed, scene routes + card admin + renewal route present).')
