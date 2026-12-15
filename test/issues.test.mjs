/**
 * 回归测试（issue #3）：
 *   · Linux 凭据同时查 XDG_CONFIG_HOME 与 XDG_DATA_HOME（~/.local/share）；
 *   · Linux 可执行文件候选包含 /opt/WorkBuddy/workbuddy，且 WORKBUDDY_APP_EXECUTABLE 优先。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const ENV_KEYS = [
  'WORKBUDDY_AUTH_FILE', 'WORKBUDDY_PLUGIN_AUTH_FILE', 'WORKBUDDY_PLUGIN_DATA_DIR',
  'WORKBUDDY_APP_EXECUTABLE', 'WORKBUDDY_AT_REST_KEY', 'PI_CODING_AGENT_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA', 'APPDATA',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'PI_WORKBUDDY_DEBUG', 'WORKBUDDY_DEBUG', 'WORKBUDDY_MASK',
]

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'wbh-issue3-'))
  const agentDir = join(home, '.pi', 'agent')
  mkdirSync(join(agentDir, 'workbuddy', 'workbuddy-vault', 'cn'), { recursive: true })
  mkdirSync(join(agentDir, 'workbuddy', 'workbuddy-vault', 'global'), { recursive: true })
  process.env['HOME'] = home
  process.env['PI_CODING_AGENT_DIR'] = agentDir
  for (const key of ENV_KEYS) {
    if (key === 'HOME' || key === 'PI_CODING_AGENT_DIR') continue
    delete process.env[key]
  }
  return { home, agentDir }
}

function docOf(uid, domain, nickname) {
  return {
    format: 1,
    accountId: uid,
    auth: { accessToken: `token-${uid}`, refreshToken: `refresh-${uid}`, expiresAt: Date.now() + 86_400_000, domain },
    account: { uid, nickname },
  }
}

/** 临时把 process.platform 伪装成别的系统（模拟 Linux 行为；结束后恢复）。 */
async function withPlatform(platform, fn) {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await fn()
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true })
  }
}

test('#3 Linux 凭据候选同时包含 XDG_CONFIG_HOME 与 XDG_DATA_HOME', async () => {
  const { home } = sandbox()
  const { desktopAuthCandidates, defaultDesktopAuthDirs } = await import('../src/desktop.ts')
  const dirs = defaultDesktopAuthDirs('linux', home, {})
  assert.deepEqual(dirs, [
    join(home, '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  ])
  const candidates = desktopAuthCandidates('linux', home, {})
  assert.ok(candidates.includes(join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')))
  assert.ok(candidates.includes(join(home, '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')))

  const custom = desktopAuthCandidates('linux', home, {
    XDG_CONFIG_HOME: '/custom/config',
    XDG_DATA_HOME: '/custom/data',
  })
  assert.deepEqual(custom, [
    join('/custom/config', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    join('/custom/data', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
  ])
})

test('#3 WORKBUDDY_AUTH_FILE 仍然最高优先级（单文件覆盖）', async () => {
  const { home } = sandbox()
  const { desktopAuthCandidates } = await import('../src/desktop.ts')
  assert.deepEqual(desktopAuthCandidates('linux', home, { WORKBUDDY_AUTH_FILE: '/tmp/one.info', XDG_DATA_HOME: '/x' }), ['/tmp/one.info'])
})

test('#3 Linux 下只有 ~/.local/share 有文件时，账号层与 provider 都能读到', async () => {
  const { home } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  const dataAuth = join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  mkdirSync(dataAuth, { recursive: true })
  writeFileSync(join(dataAuth, 'workbuddy-desktop.info'), JSON.stringify(docOf('u-linux', 'www.codebuddy.cn', 'linux-cn')))

  await withPlatform('linux', async () => {
    const accountsPkg = await import('../src/accounts.ts')
    await accountsPkg.prepareAccounts()
    const desktop = accountsPkg.readDesktopAccount()
    assert.equal(desktop.account?.uid, 'u-linux')
    assert.ok(desktop.account?.filePath.includes(join('.local', 'share')))

    const list = accountsPkg.listAccounts()
    assert.equal(list.find(a => a.uid === 'u-linux')?.region, 'cn')

    const { readDesktopCredential } = await import('../src/provider/auth.ts')
    assert.equal(readDesktopCredential('cn').credential?.uid, 'u-linux')
  })
})

test('#3 Linux 可执行文件候选包含 /opt/WorkBuddy/workbuddy，且 env 覆盖优先', async () => {
  const { home } = sandbox()
  const { appExecutableCandidates } = await import('../src/at-rest.ts')
  const candidates = appExecutableCandidates('linux', home, {})
  assert.ok(candidates.includes('/opt/WorkBuddy/workbuddy'))
  const overridden = appExecutableCandidates('linux', home, { WORKBUDDY_APP_EXECUTABLE: '/custom/workbuddy' })
  assert.equal(overridden[0], '/custom/workbuddy')
})
