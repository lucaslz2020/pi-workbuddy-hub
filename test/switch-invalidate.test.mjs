/**
 * 回归测试：切号后 provider 的进程内缓存必须真的被丢掉。
 *
 * 曾经的事故：`/wb use` 把 vault / 刷新副本 / auth.json 三处都写对了，界面也报
 * 「已切换」，但 provider 的 `WorkBuddyCredentialStore` 还缓存着上一个号，于是
 * **之后的请求仍然用旧 token 发出**，新号一直「失败」。根因是失效回调走
 * `getRegisteredNativeProvider(id).oauth.refreshToken()`，而本包用 legacy 的
 * `pi.registerProvider(id, config)` 注册，那个 getter 永远是 `undefined`。
 *
 * 用 Node 的 TypeScript 转换直接 import `src/*.ts`（pi 也是这么加载的）：
 *   node --experimental-transform-types --test test/
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

/** 每个用例一个独立 HOME，绝不碰用户真实的 ~/.pi。 */
function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'wbh-test-'))
  const agentDir = join(home, '.pi', 'agent')
  mkdirSync(join(agentDir, 'workbuddy', 'workbuddy-vault', 'cn'), { recursive: true })
  process.env['HOME'] = home
  process.env['PI_CODING_AGENT_DIR'] = agentDir
  for (const key of ['WORKBUDDY_AUTH_FILE', 'WORKBUDDY_PLUGIN_AUTH_FILE', 'WORKBUDDY_PLUGIN_DATA_DIR']) {
    delete process.env[key]
  }
  return {
    /** provider 自己的刷新副本（pickBest 的第一优先来源）。 */
    copyPath: join(agentDir, 'workbuddy', 'auth.cn.json'),
    /** pi 的 provider 凭据槽位。 */
    authPath: join(agentDir, 'auth.json'),
  }
}

/** 与 provider 读的文档格式一致（`credentialDocument()` 的产物）。 */
function documentOf(uid, accessToken) {
  return {
    format: 1,
    accountId: uid,
    auth: { accessToken, refreshToken: `refresh-${uid}`, expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
    account: { uid },
  }
}

/** 记录每个出站请求带的 Authorization，别真连网。 */
function stubFetch() {
  const seen = []
  globalThis.fetch = async (_url, init) => {
    const headers = init?.headers ?? {}
    seen.push(headers.Authorization ?? headers.authorization)
    return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
  }
  return seen
}

test('其它上下文改了磁盘：cache 自己校对出变化（跨进程切号也能生效）', async () => {
  const box = sandbox()
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-A')))

  const { WorkBuddyCredentialStore } = await import('../src/provider/store.ts')
  const store = new WorkBuddyCredentialStore('cn')

  assert.equal((await store.resolve()).accessToken, 'token-A')
  // 没经过本进程的 invalidate()：比如另一个 pi 窗口跑的 /wb use
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u2', 'token-B')))
  assert.equal(
    (await store.resolve()).accessToken,
    'token-B',
    '磁盘上换了 uid，缓存必须自己让位 —— 否则就是「切了还是上一个号」',
  )
})

test('同 uid 的续期不会让缓存失效（token 被合法改写不该触发重解析）', async () => {
  const box = sandbox()
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-A')))
  writeFileSync(box.authPath, JSON.stringify({
    workbuddy: { type: 'oauth', access: 'token-A', refresh: 'refresh-u1', expires: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'u1' },
  }))

  const { WorkBuddyCredentialStore } = await import('../src/provider/store.ts')
  const store = new WorkBuddyCredentialStore('cn')
  const first = await store.resolve()

  const renewed = { ...documentOf('u1', 'token-A2') }
  writeFileSync(box.copyPath, JSON.stringify(renewed))
  // 缓存的还是上一份 token：不因为 token 改了就去重读（那是续期自己写的）
  assert.equal((await store.resolve()).accessToken, first.accessToken)
})

test('invalidateCredentialCache() 让 provider 下一次请求真的用新号', async () => {
  const box = sandbox()
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-A')))
  const seen = stubFetch()

  const register = await import('../src/provider/register.ts')
  await register.refreshModelCatalog()                    // ① 让 provider 缓存住 A
  assert.equal(seen.at(-1), 'Bearer token-A')

  // ② 模拟 /wb use 的存储层：刷新副本 + auth.json 都写成 B
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u2', 'token-B')))
  writeFileSync(box.authPath, JSON.stringify({
    workbuddy: { type: 'oauth', access: 'token-B', refresh: 'refresh-u2', expires: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'u2' },
  }))

  assert.equal(register.invalidateCredentialCache('workbuddy'), true, 'workbuddy 是本扩展注册的 provider')
  await register.refreshModelCatalog()                    // ③ 下一次请求
  assert.equal(seen.at(-1), 'Bearer token-B', '切号后必须换号发出')
})

test('invalidateCredentialCache() 只认自己注册的 provider', async () => {
  sandbox()
  const register = await import('../src/provider/register.ts')
  assert.equal(register.invalidateCredentialCache('anthropic'), false)
  assert.equal(register.invalidateCredentialCache('workbuddy-global'), true)
  assert.equal(register.invalidateCredentialCache(), true, '不传参数 = 两个区域都丢')
})

test('provider 是按名字注册的，getRegisteredNativeProvider() 拿不到它（根因）', async () => {
  const box = sandbox()
  writeFileSync(box.authPath, '{}')

  // 深路径直接引：这个模块不在 package exports 里，但 model runtime 就在那儿
  const { ModelRuntime } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js')
  const runtime = await ModelRuntime.create({ authPath: box.authPath, modelsPath: null, refreshOnCreate: false })
  runtime.registerProvider('workbuddy', { name: 'WorkBuddy (CN)', api: 'openai-completions', models: [] })

  assert.equal(
    runtime.getRegisteredNativeProvider('workbuddy'),
    undefined,
    'legacy 注册落在 extensionProviders；native getter 永远返回 undefined',
  )
  assert.notEqual(runtime.getRegisteredProviderConfig('workbuddy'), undefined)
})

test('同 uid 时桌面端更新的登录态优先于 auth.cn.json；不同 uid 时仍以 auth.cn.json 为准', async () => {
  const box = sandbox()
  const desktopDir = join(process.env['HOME'], '.workbuddy', 'auth')
  mkdirSync(desktopDir, { recursive: true })
  const desktopFile = join(desktopDir, 'workbuddy-desktop.info')

  const now = Date.now()
  const olderPlugin = {
    format: 1,
    accountId: 'u1',
    auth: { accessToken: 'old-plugin-token', refreshToken: 'r1', expiresAt: now + 3_600_000, domain: 'www.workbuddy.cn' },
    account: { uid: 'u1' },
  }
  const newerDesktop = {
    format: 1,
    accountId: 'u1',
    auth: { accessToken: 'fresh-desktop-token', refreshToken: 'r2', expiresAt: now + 86_400_000, domain: 'www.workbuddy.cn' },
    account: { uid: 'u1' },
  }
  writeFileSync(box.copyPath, JSON.stringify(olderPlugin))
  writeFileSync(desktopFile, JSON.stringify(newerDesktop))

  const { WorkBuddyCredentialStore } = await import('../src/provider/store.ts')
  const sameUidStore = new WorkBuddyCredentialStore('cn')
  assert.equal((await sameUidStore.resolve()).accessToken, 'fresh-desktop-token')

  // 若用户 /wb use 切到了另一个账号 u2，桌面端的 u1 不能反客为主
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u2', 'u2-plugin-token')))
  const diffUidStore = new WorkBuddyCredentialStore('cn')
  assert.equal((await diffUidStore.resolve()).accessToken, 'u2-plugin-token')
})

test('oauthPoll 在 /login/account 失败时从 JWT payload 兜底提取 uid 和 nickname', async () => {
  const payload = Buffer.from(JSON.stringify({ sub: 'u-jwt-123', nickname: 'lucas-jwt' })).toString('base64url')
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/auth/state')) {
      return new Response(JSON.stringify({ code: 0, data: { state: 's1', authUrl: 'https://www.codebuddy.cn/login?state=s1' } }), { status: 200 })
    }
    if (u.includes('/auth/token')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { accessToken: jwt, refreshToken: 'r-jwt', expiresIn: 3600, domain: 'www.codebuddy.cn' },
      }), { status: 200 })
    }
    return new Response('<html>401</html>', { status: 401 })
  }

  const { oauthStart, oauthPoll } = await import('../src/provider/oauth.ts')
  const started = await oauthStart('cn')
  assert.ok('loginId' in started)
  const polled = await oauthPoll(started.loginId, 'cn')
  assert.equal(polled.done, true)
  assert.ok('account' in polled)
  assert.equal(polled.account.uid, 'u-jwt-123')
  assert.equal(polled.account.nickname, 'lucas-jwt')
})

test('listAccounts 在同账号下优先采用更新到期的 vault/desktop 凭据而非过期 book', async () => {
  const box = sandbox()
  const multiDir = join(process.env['PI_CODING_AGENT_DIR'], 'workbuddy', 'multi')
  const vaultDir = join(process.env['PI_CODING_AGENT_DIR'], 'workbuddy', 'workbuddy-vault', 'cn')
  mkdirSync(multiDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })

  const { accountIdOf, listAccounts } = await import('../src/accounts.ts')
  const id = accountIdOf({ uid: 'u1' })
  const now = Date.now()
  writeFileSync(join(multiDir, `${id}.json`), JSON.stringify({
    format: 1,
    accountId: id,
    auth: { accessToken: 'old-book', refreshToken: 'r1', expiresAt: now + 1000, domain: 'www.workbuddy.cn' },
    account: { uid: 'u1', nickname: 'lucas186' },
  }))
  writeFileSync(join(vaultDir, `${id}.json`), JSON.stringify({
    format: 1,
    accountId: id,
    auth: { accessToken: 'new-vault', refreshToken: 'r2', expiresAt: now + 86_400_000, domain: 'www.workbuddy.cn' },
    account: { uid: 'u1', nickname: 'lucas186' },
  }))

  const accounts = listAccounts()
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].accessToken, 'new-vault')
  void box
})

test('acceptOAuthCredential 同步写 auth.<region>.json，宿主改写 auth.json 后不会退回旧 token', async () => {
  const box = sandbox()
  writeFileSync(box.copyPath, JSON.stringify(documentOf('old-u', 'old-token')))
  writeFileSync(box.authPath, JSON.stringify({
    workbuddy: { type: 'oauth', access: 'old-token', refresh: 'r-old', expires: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'old-u' },
  }))

  const { WorkBuddyCredentialStore } = await import('../src/provider/store.ts')
  const store = new WorkBuddyCredentialStore('cn')
  store.acceptOAuthCredential({
    accessToken: 'fresh-oauth-token',
    refreshToken: 'r-new',
    expiresAtMs: Date.now() + 86_400_000,
    domain: 'www.codebuddy.cn',
    uid: 'new-u',
    source: 'oauth',
    filePath: '(oauth)',
  })

  // 模拟宿主在 oauth.login() 返回后把新 uid 写入 auth.json
  writeFileSync(box.authPath, JSON.stringify({
    workbuddy: { type: 'oauth', access: 'fresh-oauth-token', refresh: 'r-new', expires: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'new-u' },
  }))

  assert.equal((await store.resolve()).accessToken, 'fresh-oauth-token')
})
