/**
 * 回归测试（issue #2 / #3 / #4）：
 *   · #2 Windows 版本化布局：找到 versions\<ver>\WorkBuddy-app.exe，过滤 .NET 启动器，
 *        失败原因可见；/wb add 后提示 /wb use；/wb doctor 检查 auth.json 准入；
 *   · #3 Linux：凭据同时查 XDG_CONFIG_HOME 与 XDG_DATA_HOME，可执行文件含 /opt/WorkBuddy/workbuddy；
 *   · #4 国际版登录态文件 workbuddy-desktop-ai.info 被账号层与 provider 同时识别。
 */

import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const ENV_KEYS = [
  'WORKBUDDY_AUTH_FILE', 'WORKBUDDY_PLUGIN_AUTH_FILE', 'WORKBUDDY_PLUGIN_DATA_DIR',
  'WORKBUDDY_CONFIG_DIR',
  'WORKBUDDY_APP_EXECUTABLE', 'WORKBUDDY_AT_REST_KEY', 'PI_CODING_AGENT_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA', 'APPDATA',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'PI_WORKBUDDY_DEBUG', 'WORKBUDDY_DEBUG', 'WORKBUDDY_MASK',
]

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'wbh-issue-'))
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

/** 临时把 process.platform 伪装成别的系统（模拟 Linux / Windows 行为；结束后恢复）。 */
async function withPlatform(platform, fn) {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await fn()
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true })
  }
}

// ---------------------------------------------------------------------------
// issue #3 / #4：桌面端凭据候选路径
// ---------------------------------------------------------------------------

test('#3 Linux 凭据候选：现行 ~/.workbuddy/auth 排最前，其后是 XDG_CONFIG_HOME 与 XDG_DATA_HOME（两个文件名）', async () => {
  const { home } = sandbox()
  const { desktopAuthCandidates, defaultDesktopAuthDirs } = await import('../src/desktop.ts')
  const currentAuthDir = join(home, '.workbuddy', 'auth')
  const dirs = defaultDesktopAuthDirs('linux', home, {})
  assert.deepEqual(dirs, [
    currentAuthDir,
    join(home, '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  ])
  const candidates = desktopAuthCandidates('linux', home, {})
  assert.ok(candidates.includes(join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')))
  assert.ok(candidates.includes(join(home, '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info')))
  assert.ok(candidates.includes(join(currentAuthDir, 'workbuddy-desktop.info')))
  assert.ok(candidates.includes(join(currentAuthDir, 'workbuddy-desktop-ai.info')))
  assert.equal(candidates.length, 6)
  assert.equal(candidates[0], join(currentAuthDir, 'workbuddy-desktop.info'), '现行路径必须排第一（新登录态优先于旧目录快照）')
  assert.equal(candidates[1], join(currentAuthDir, 'workbuddy-desktop-ai.info'))

  const custom = desktopAuthCandidates('linux', home, {
    XDG_CONFIG_HOME: '/custom/config',
    XDG_DATA_HOME: '/custom/data',
  })
  assert.deepEqual(custom, [
    join(currentAuthDir, 'workbuddy-desktop.info'),
    join(currentAuthDir, 'workbuddy-desktop-ai.info'),
    join('/custom/config', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    join('/custom/config', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info'),
    join('/custom/data', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    join('/custom/data', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info'),
  ])
})

test('5.13.1 迁移后的现行目录：~/.workbuddy/auth 的 live 文件被账号层与 provider 同时读到（旧目录过期快照不抢）', async () => {
  const { home } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  const accountsPkg = await import('../src/accounts.ts')

  // 平台对应的旧目录（迁移前遗留）：另一个号的过期快照
  await withPlatform('darwin', async () => {
    const legacyDir = join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'workbuddy-desktop.info'), JSON.stringify(docOf('u-legacy', 'www.workbuddy.cn', 'legacy-ghost')))
    // 现行目录：迁移后桌面端真正在写的文件
    const currentDir = join(home, '.workbuddy', 'auth')
    mkdirSync(currentDir, { recursive: true })
    writeFileSync(join(currentDir, 'workbuddy-desktop.info'), JSON.stringify(docOf('u-current', 'www.workbuddy.cn', 'lucas177')))
    writeFileSync(join(currentDir, 'workbuddy-desktop.info.migrated'), '{"version":1,"result":"copied"}')

    await accountsPkg.prepareAccounts()
    const desktop = accountsPkg.readDesktopAccount()
    assert.equal(desktop.account?.uid, 'u-current', '第一个可读的桌面端账号必须来自现行目录')
    assert.ok(desktop.account?.filePath.includes(join('.workbuddy', 'auth')))
    const legacy = desktop.accounts?.find(a => a.uid === 'u-legacy')
    assert.ok(legacy, '旧目录文件仍被读出（兼容未清理的残留）')
    assert.equal(desktop.accounts?.length, 2)

    const { readDesktopCredential } = await import('../src/provider/auth.ts')
    assert.equal(readDesktopCredential('cn').credential?.uid, 'u-current')
  })
})

test('5.13.1 WORKBUDDY_CONFIG_DIR 覆盖 config 目录（~/.workbuddy 的自定义位置）', async () => {
  const { home } = sandbox()
  const { desktopAuthCandidates, defaultDesktopAuthDirs } = await import('../src/desktop.ts')
  const custom = desktopAuthCandidates('darwin', home, { WORKBUDDY_CONFIG_DIR: '/custom/wb' })
  assert.equal(custom[0], join('/custom/wb', 'auth', 'workbuddy-desktop.info'))
  assert.ok(custom.includes(join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')))
  assert.equal(defaultDesktopAuthDirs('darwin', home, { WORKBUDDY_CONFIG_DIR: '/custom/wb' })[0], join('/custom/wb', 'auth'))
})

test('macOS 凭据候选：~/.workbuddy/auth 在 ~/Library/Application Support/CodeBuddyExtension 之前', async () => {
  const { home } = sandbox()
  const { desktopAuthCandidates } = await import('../src/desktop.ts')
  const candidates = desktopAuthCandidates('darwin', home, {})
  assert.deepEqual(candidates, [
    join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info'),
    join(home, '.workbuddy', 'auth', 'workbuddy-desktop-ai.info'),
    join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info'),
  ])
})

test('#4 WORKBUDDY_AUTH_FILE 仍然最高优先级（单文件覆盖）', async () => {
  const { home } = sandbox()
  const { desktopAuthCandidates } = await import('../src/desktop.ts')
  assert.deepEqual(desktopAuthCandidates('linux', home, { WORKBUDDY_AUTH_FILE: '/tmp/one.info', XDG_DATA_HOME: '/x' }), ['/tmp/one.info'])
})

test('#4 Windows：现行 %USERPROFILE%\\.workbuddy\\auth 最前，再探测 LOCALAPPDATA / APPDATA 与国内、国际两个文件名', async () => {
  const { home } = sandbox()
  const { desktopAuthCandidates } = await import('../src/desktop.ts')
  const candidates = desktopAuthCandidates('win32', home, { LOCALAPPDATA: '/L', APPDATA: '/R' })
  assert.equal(candidates.length, 6)
  assert.equal(candidates[0], join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info'))
  assert.equal(candidates[1], join(home, '.workbuddy', 'auth', 'workbuddy-desktop-ai.info'))
  assert.ok(candidates[2].endsWith(join('CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')))
  assert.ok(candidates[3].endsWith(join('CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info')))
  assert.ok(candidates[4].startsWith('/R'))
})

test('#3+#4 Linux 下 ~/.local/share 的国内版文件 + 国际版 -ai 文件都被读出且区域正确', async () => {
  const { home, agentDir } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  const dataAuth = join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  mkdirSync(dataAuth, { recursive: true })
  writeFileSync(join(dataAuth, 'workbuddy-desktop.info'), JSON.stringify(docOf('u-cn', 'www.codebuddy.cn', 'cn-desktop')))
  writeFileSync(join(dataAuth, 'workbuddy-desktop-ai.info'), JSON.stringify(docOf('u-ai', 'www.workbuddy.ai', 'ai-desktop')))

  await withPlatform('linux', async () => {
    const accountsPkg = await import('../src/accounts.ts')
    await accountsPkg.prepareAccounts()
    const desktop = accountsPkg.readDesktopAccount()
    assert.equal(desktop.accounts?.length, 2, '两个文件都要读出来')
    assert.equal(desktop.account?.id !== undefined, true)

    const list = accountsPkg.listAccounts()
    const cn = list.find(a => a.uid === 'u-cn')
    const ai = list.find(a => a.uid === 'u-ai')
    assert.equal(cn?.region, 'cn')
    assert.equal(ai?.region, 'global')
    assert.equal(ai?.source, 'desktop')
    assert.ok(ai?.filePath.endsWith('workbuddy-desktop-ai.info'))

    // provider 侧同一套候选：按区域各取各的（国际版不会因为只扫一个文件名而漏掉）
    const { readDesktopCredential } = await import('../src/provider/auth.ts')
    const globalCred = readDesktopCredential('global')
    assert.equal(globalCred.credential?.uid, 'u-ai')
    assert.equal(globalCred.credential?.domain, 'www.workbuddy.ai')
    assert.ok(globalCred.credential?.filePath.endsWith('workbuddy-desktop-ai.info'))
    const cnCred = readDesktopCredential('cn')
    assert.equal(cnCred.credential?.uid, 'u-cn')
    assert.equal(agentDir !== '', true)
  })
})

test('#3 Linux 上只有 ~/.local/share 有文件时 provider 也能读到（不再只查 ~/.config）', async () => {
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

    const { readDesktopCredential } = await import('../src/provider/auth.ts')
    assert.equal(readDesktopCredential('cn').credential?.uid, 'u-linux')
  })
})

// ---------------------------------------------------------------------------
// issue #2：Windows 版本化布局 + Electron 特征过滤 + 失败原因
// ---------------------------------------------------------------------------

test('#2 Windows 版本化布局：versions\\<ver>\\WorkBuddy-app.exe 优先，.NET 启动器被过滤', async () => {
  const { home } = sandbox()
  const { appExecutableCandidates } = await import('../src/at-rest.ts')
  const programFiles = join(home, 'ProgramFiles')
  const root = join(programFiles, 'WorkBuddy')
  const versionDir = join(root, 'versions', '5.12.3')
  mkdirSync(join(versionDir, 'resources'), { recursive: true })
  writeFileSync(join(versionDir, 'resources', 'app.asar'), 'asar')
  writeFileSync(join(versionDir, 'WorkBuddy-app.exe'), 'electron')
  // 根目录的 .NET 启动器：存在，但没有 Electron 特征
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'WorkBuddy.exe'), 'dotnet-launcher')
  writeFileSync(join(root, 'activation.record'), 'WB-ACTIVATION-1 / 3 / healthy / 5.12.3 / - / 0')

  const env = { ProgramFiles: programFiles }
  const candidates = appExecutableCandidates('win32', home, env)
  const versioned = join(versionDir, 'WorkBuddy-app.exe')
  const launcher = join(root, 'WorkBuddy.exe')
  assert.ok(candidates.includes(versioned), '必须包含版本化目录里的真正主程序')
  assert.equal(candidates.includes(launcher), false, '没有 Electron 特征的 WorkBuddy.exe 必须被过滤（它不是 Electron）')
  assert.equal(candidates[0], versioned, '版本化主程序是第一个默认候选')

  // 给根目录补上 Electron 特征：这时它才是可用候选，但必须排在版本化之后
  mkdirSync(join(root, 'resources'), { recursive: true })
  writeFileSync(join(root, 'resources', 'app.asar'), 'asar')
  const withLegacy = appExecutableCandidates('win32', home, env)
  assert.ok(withLegacy.includes(versioned))
  assert.ok(withLegacy.includes(launcher))
  assert.ok(withLegacy.indexOf(versioned) < withLegacy.indexOf(launcher), '版本化主程序必须排在 legacy 启动器之前')
})

test('#2 Windows 多个版本：activation.record 指向的当前版本排最前，其余按版本号倒序', async () => {
  const { home } = sandbox()
  const { appExecutableCandidates } = await import('../src/at-rest.ts')
  const programFiles = join(home, 'ProgramFiles')
  const root = join(programFiles, 'WorkBuddy')
  for (const version of ['5.9.0', '5.12.3', '5.11.1']) {
    const dir = join(root, 'versions', version)
    mkdirSync(join(dir, 'resources'), { recursive: true })
    writeFileSync(join(dir, 'resources', 'app.asar'), 'asar')
    writeFileSync(join(dir, 'WorkBuddy-app.exe'), 'electron')
  }
  // 5.11.1 不是最高版本，但 activation.record 说它当前生效
  writeFileSync(join(root, 'activation.record'), 'WB-ACTIVATION-1 / 3 / healthy / 5.11.1 / - / 0')
  const candidates = appExecutableCandidates('win32', home, { ProgramFiles: programFiles })
  assert.equal(candidates[0], join(root, 'versions', '5.11.1', 'WorkBuddy-app.exe'))
  assert.equal(candidates[1], join(root, 'versions', '5.12.3', 'WorkBuddy-app.exe'))
  assert.equal(candidates[2], join(root, 'versions', '5.9.0', 'WorkBuddy-app.exe'))
})

test('#2 国际版版本化布局也识别 WorkBuddyAI-app.exe', async () => {
  const { home } = sandbox()
  const { appExecutableCandidates } = await import('../src/at-rest.ts')
  const local = join(home, 'Local')
  const dir = join(local, 'Programs', 'WorkBuddyAI', 'versions', '5.12.3')
  mkdirSync(join(dir, 'resources'), { recursive: true })
  writeFileSync(join(dir, 'resources', 'app.asar'), 'asar')
  writeFileSync(join(dir, 'WorkBuddyAI-app.exe'), 'electron')
  const candidates = appExecutableCandidates('win32', home, { LOCALAPPDATA: local })
  assert.ok(candidates.includes(join(dir, 'WorkBuddyAI-app.exe')))
})

test('#3 Linux 可执行文件候选包含 /opt/WorkBuddy/workbuddy，且 env 覆盖优先', async () => {
  const { home } = sandbox()
  const { appExecutableCandidates } = await import('../src/at-rest.ts')
  const candidates = appExecutableCandidates('linux', home, { WORKBUDDY_APP_EXECUTABLE: '/custom/workbuddy' })
  assert.equal(candidates[0], '/custom/workbuddy')
  assert.ok(candidates.includes('/opt/WorkBuddy/workbuddy'))
})

test('#2 探测到 .NET 启动器（输出不是 JSON）时不再静默吞错，失败原因可见', async () => {
  const { home } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  const fake = join(home, 'WorkBuddy.exe')
  writeFileSync(fake, '#!/bin/sh\necho "activation-log launch version=5.12.3 pendingRevision=0"\necho "activation-log launch child-started pid=25688"\n')
  chmodSync(fake, 0o755)
  process.env['WORKBUDDY_APP_EXECUTABLE'] = fake

  const key = await atRest.ensureAtRestKey()
  assert.equal(key, undefined)
  const text = atRest.describeAtRestKey()
  assert.match(text, /不是 JSON/)
  assert.match(text, /activation-log launch version=5\.12\.3/)
  assert.match(text, /WorkBuddy\.exe/)
  const diag = atRest.describeAtRestKeyDiagnostics().join('\n')
  assert.match(diag, /上次探测失败/)
  assert.ok(diag.includes(fake))
  atRest.resetAtRestKeyCache()
})

test('#2 真正的 Electron 主程序输出 JSON 时正常拿到密钥', async () => {
  const { home } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  const fake = join(home, 'WorkBuddy-app.exe')
  writeFileSync(fake, '#!/bin/sh\necho \'{"version":1,"atRestSecretKey":"dGVzdC1zZWNyZXQ="}\'\n')
  chmodSync(fake, 0o755)
  process.env['WORKBUDDY_APP_EXECUTABLE'] = fake

  const key = await atRest.ensureAtRestKey()
  assert.equal(key?.origin, 'app')
  assert.equal(key?.secret, 'dGVzdC1zZWNyZXQ=')
  assert.match(atRest.describeAtRestKey(), /已就绪（读自桌面端/)
  atRest.resetAtRestKeyCache()
})

test('#2 加密凭据缺密钥时提示按平台给出（Windows 不再只提 macOS 脚本），并带上探测原因', async () => {
  const { home } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  const fake = join(home, 'WorkBuddy.exe')
  writeFileSync(fake, '#!/bin/sh\necho "activation-log launch version=5.12.3"\n')
  chmodSync(fake, 0o755)
  process.env['WORKBUDDY_APP_EXECUTABLE'] = fake

  const authDir = join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  mkdirSync(authDir, { recursive: true })
  writeFileSync(join(authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: { $wbEncrypted: 1, envelope: 'e30=' }, refreshToken: '', domain: 'www.codebuddy.cn' },
    account: { uid: 'u1' },
  }))
  await withPlatform('win32', async () => {
    await atRest.ensureAtRestKey()
    const accountsPkg = await import('../src/accounts.ts')
    const result = accountsPkg.readDesktopAccount()
    assert.equal(result.encrypted, true)
    assert.match(result.reason, /密钥探测失败|不是 JSON/)
    assert.doesNotMatch(result.reason, /取密钥（一次性，需 Node ≥ 21）：node bin\/extract-at-rest-key\.mjs/)
    assert.match(result.reason, /WORKBUDDY_APP_EXECUTABLE/)
    assert.match(result.reason, /bin\/extract-at-rest-key\.mjs/)
    const diagnostics = atRest.describeAtRestKeyDiagnostics().join('\n')
    assert.match(diagnostics, /上次探测失败/)
  })
  atRest.resetAtRestKeyCache()
})

// ---------------------------------------------------------------------------
// issue #2 第二问：/wb add 后的准入提示、/wb doctor 准入检查、/wb logout 清槽位
// ---------------------------------------------------------------------------

function hub() {
  const notices = []
  const ctx = {
    ui: {
      notify: (message, type) => notices.push({ message, type }),
      select: async () => undefined,
      confirm: async () => true,
      input: async () => undefined,
    },
  }
  return { ctx, notices, last: () => notices.at(-1)?.message ?? '' }
}

test('#2 /wb add 成功后提示还要 /wb use（pi 1.7+ 只列有 auth.json 凭据的 provider）', async () => {
  const { agentDir } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  const commands = await import('../src/commands.ts')
  const { ctx, last } = hub()
  const state = commands.initialState()
  await commands.dispatch(ctx, `add ${JSON.stringify(docOf('u1', 'www.codebuddy.cn', 'alice'))}`, state, () => {})
  assert.match(last(), /已添加/)
  assert.match(last(), /\/wb use/)
  assert.match(last(), /auth\.json/)
  assert.match(last(), /workbuddy 还没有 auth\.json 凭据槽位/)
  assert.equal(existsSync(join(agentDir, 'auth.json')), false, '/wb add 仍然只入库，不写 auth.json')
})

test('#2 /wb use 写出 auth.json 槽位后：/wb doctor 显示 ✓，/wb add 不再催 use', async () => {
  const { agentDir } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  globalThis.fetch = async () => new Response('{"code":401,"msg":"unauthorized"}', { status: 401 })
  const commands = await import('../src/commands.ts')
  const { ctx, notices, last } = hub()
  const state = commands.initialState()
  await commands.dispatch(ctx, `add ${JSON.stringify(docOf('u1', 'www.codebuddy.cn', 'alice'))}`, state, () => {})
  notices.length = 0

  // 激活前：doctor 必须警告 auth.json 缺槽位、模型不会列出
  await commands.dispatch(ctx, 'doctor', state, () => {})
  const before = notices.map(n => n.message).join('\n')
  assert.match(before, /provider 准入/)
  assert.match(before, /⚠ workbuddy：auth\.json 没有可用凭据槽位/)
  assert.match(before, /\/wb use/)
  assert.match(before, /at-rest 密钥/)

  // /wb use 激活
  notices.length = 0
  await commands.dispatch(ctx, 'use u1', state, () => {})
  const auth = JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8'))
  assert.equal(auth.workbuddy.uid, 'u1')
  assert.match(last(), /已把.*设为 workbuddy 的当前账号/)

  notices.length = 0
  await commands.dispatch(ctx, 'doctor', state, () => {})
  const after = notices.map(n => n.message).join('\n')
  assert.match(after, /✓ workbuddy：auth\.json 已有凭据槽位/)
  assert.doesNotMatch(after, /⚠ workbuddy：auth\.json 没有可用凭据槽位/)

  // 已激活账号再加一次：提示已激活，而不是继续催 use
  notices.length = 0
  await commands.dispatch(ctx, `add ${JSON.stringify(docOf('u1', 'www.codebuddy.cn', 'alice'))}`, state, () => {})
  assert.match(last(), /已激活为 workbuddy 的当前账号/)

  // /wb logout cn：删掉 workbuddy 槽位，其它 provider 的凭据保留
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    ...auth,
    deepseek: { type: 'api_key', key: 'keep-me' },
    'workbuddy-global': { type: 'oauth', access: 'g', refresh: 'g', expires: Date.now() + 1000, uid: 'u9' },
  }))
  notices.length = 0
  await commands.dispatch(ctx, 'logout cn', state, () => {})
  const afterLogout = JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8'))
  assert.equal(afterLogout.workbuddy, undefined, 'logout 要清掉该区域的 auth.json 槽位')
  assert.equal(afterLogout.deepseek.key, 'keep-me', '不能碰别的 provider')
  assert.equal(afterLogout['workbuddy-global'].uid, 'u9', '不能碰另一个区域')
  assert.match(last(), /不会再列出它的模型/)
})

test('#2 /wb key 打印密钥来源、候选路径与探测详情（不含密钥本身）', async () => {
  const { home } = sandbox()
  const atRest = await import('../src/at-rest.ts')
  atRest.resetAtRestKeyCache()
  const fake = join(home, 'WorkBuddy-app.exe')
  writeFileSync(fake, '#!/bin/sh\necho \'{"atRestSecretKey":"c2VjcmV0"}\'\n')
  chmodSync(fake, 0o755)
  process.env['WORKBUDDY_APP_EXECUTABLE'] = fake
  await atRest.ensureAtRestKey()

  const commands = await import('../src/commands.ts')
  const { ctx, last } = hub()
  await commands.dispatch(ctx, 'key', commands.initialState(), () => {})
  const text = last()
  assert.match(text, /at-rest 密钥：已就绪（读自桌面端/)
  assert.ok(text.includes(fake))
  assert.match(text, /探测过的候选/)
  assert.doesNotMatch(text, /c2VjcmV0/, '诊断输出绝不能包含密钥本身')
  atRest.resetAtRestKeyCache()
  rmSync(home, { recursive: true, force: true })
})
