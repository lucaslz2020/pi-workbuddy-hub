/**
 * 启动模型目录缓存与 PI_OFFLINE 行为测试：
 *   1. 首次无缓存：同步拉取并写入 catalog.<region>.json
 *   2. 缓存未过期：直接用磁盘缓存注册，零网络请求
 *   3. 缓存已过期：先用磁盘缓存立即注册（不阻塞启动），后台刷新变更后重注册
 *   4. PI_OFFLINE=1：不发网络请求，优先用磁盘缓存，无缓存退回静态 fallback
 *   5. 损坏的磁盘缓存：安全忽略并回落到拉取
 *   6. cancelBackgroundCatalogRefresh()：取消在途后台刷新，不再触发回落或重注册
 *   7. clearLocalCredentials()：删除对应区域的 catalog.<region>.json
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'wbh-catalog-test-'))
  const agentDir = join(home, '.pi', 'agent')
  const wbDir = join(agentDir, 'workbuddy')
  mkdirSync(join(wbDir, 'workbuddy-vault', 'cn'), { recursive: true })
  process.env['HOME'] = home
  process.env['PI_CODING_AGENT_DIR'] = agentDir
  delete process.env['PI_OFFLINE']
  for (const key of ['WORKBUDDY_AUTH_FILE', 'WORKBUDDY_PLUGIN_AUTH_FILE', 'WORKBUDDY_PLUGIN_DATA_DIR']) {
    delete process.env[key]
  }
  return {
    copyPath: join(wbDir, 'auth.cn.json'),
    cachePath: join(wbDir, 'catalog.cn.json'),
  }
}

function documentOf(uid, accessToken) {
  return {
    format: 1,
    accountId: uid,
    auth: { accessToken, refreshToken: `refresh-${uid}`, expiresAt: Date.now() + 86_400_000, domain: 'www.codebuddy.cn' },
    account: { uid },
  }
}

function fakePi() {
  const registered = []
  return {
    registered,
    registerProvider(id, config) {
      registered.push({ id, modelIds: config.models.map(m => m.id) })
    },
  }
}

function upstreamBody(models) {
  return JSON.stringify({
    code: 0,
    data: {
      models: models.map(m => ({
        id: m.id,
        name: m.name,
        maxInputTokens: m.contextWindow,
        maxOutputTokens: m.maxTokens,
      })),
    },
  })
}

const register = await import('../src/provider/register.ts')

test('首次无缓存时同步拉取并写入 catalog.cn.json', async () => {
  const box = sandbox()
  register.clearLocalCredentials('cn')
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-1')))

  const liveModels = [{ id: 'hy4.1-flash', name: 'Hy4.1-Flash', contextWindow: 128000, maxTokens: 32000 }]
  let fetchCount = 0
  globalThis.fetch = async () => {
    fetchCount += 1
    return new Response(upstreamBody(liveModels), { status: 200 })
  }

  const pi = fakePi()
  await register.default(pi)

  assert.equal(fetchCount, 1)
  assert.equal(existsSync(box.cachePath), true)
  const saved = JSON.parse(readFileSync(box.cachePath, 'utf8'))
  assert.deepEqual(saved.models.map(m => m.id), ['hy4.1-flash'])
  assert.deepEqual(pi.registered.find(r => r.id === 'workbuddy')?.modelIds, ['hy4.1-flash'])
})

test('新鲜磁盘缓存直接注册，启动不发起网络请求', async () => {
  const box = sandbox()
  register.clearLocalCredentials('cn')
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-1')))
  writeFileSync(box.cachePath, JSON.stringify({
    fetchedAt: Date.now(),
    models: [{ id: 'cached-model', name: 'Cached', contextWindow: 64000, maxTokens: 8192 }],
  }))

  let fetchCount = 0
  globalThis.fetch = async () => {
    fetchCount += 1
    throw new Error('should not fetch when cache is fresh')
  }

  const pi = fakePi()
  await register.default(pi)

  assert.equal(fetchCount, 0)
  assert.deepEqual(pi.registered.find(r => r.id === 'workbuddy')?.modelIds, ['cached-model'])
})

test('过期磁盘缓存先注册旧目录不阻塞，后台拉取完成后更新缓存与 provider', async () => {
  const box = sandbox()
  register.clearLocalCredentials('cn')
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-1')))
  writeFileSync(box.cachePath, JSON.stringify({
    fetchedAt: Date.now() - 11 * 60 * 1000,
    models: [{ id: 'stale-model', name: 'Stale', contextWindow: 64000, maxTokens: 8192 }],
  }))

  let releaseFetch
  const fetchStarted = new Promise((resolve) => {
    globalThis.fetch = async () => {
      resolve()
      await new Promise(r => { releaseFetch = r })
      return new Response(upstreamBody([
        { id: 'fresh-model', name: 'Fresh', contextWindow: 128000, maxTokens: 16384 },
      ]), { status: 200 })
    }
  })

  const pi = fakePi()
  await register.default(pi)

  // registerWorkBuddyProviders 必须在 fetch 返回前就完成并先注册了 stale-model
  assert.deepEqual(pi.registered.find(r => r.id === 'workbuddy')?.modelIds, ['stale-model'])
  await fetchStarted
  assert.equal(typeof releaseFetch, 'function')
  releaseFetch()

  // 等待后台刷新落盘并重注册
  await new Promise(resolve => setTimeout(resolve, 40))
  const saved = JSON.parse(readFileSync(box.cachePath, 'utf8'))
  assert.deepEqual(saved.models.map(m => m.id), ['fresh-model'])
  const wbRegs = pi.registered.filter(r => r.id === 'workbuddy')
  assert.deepEqual(wbRegs.at(-1)?.modelIds, ['fresh-model'])
})

test('PI_OFFLINE=1 时跳过网络请求（有缓存用缓存，无缓存用 fallback）', async () => {
  const box = sandbox()
  register.clearLocalCredentials('cn')
  process.env['PI_OFFLINE'] = '1'
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-1')))

  let fetchCount = 0
  globalThis.fetch = async () => {
    fetchCount += 1
    throw new Error('should not fetch when PI_OFFLINE=1')
  }

  // 无缓存 → fallback
  const pi1 = fakePi()
  await register.default(pi1)
  assert.equal(fetchCount, 0)
  assert.ok((pi1.registered.find(r => r.id === 'workbuddy')?.modelIds.length ?? 0) > 0)

  // 有过期缓存 → 仍直接用缓存且不请求
  writeFileSync(box.cachePath, JSON.stringify({
    fetchedAt: 0,
    models: [{ id: 'offline-cached', name: 'Offline Cached', contextWindow: 64000, maxTokens: 8192 }],
  }))
  const pi2 = fakePi()
  await register.default(pi2)
  assert.equal(fetchCount, 0)
  assert.deepEqual(pi2.registered.find(r => r.id === 'workbuddy')?.modelIds, ['offline-cached'])
  delete process.env['PI_OFFLINE']
})

test('损坏的磁盘缓存会被安全忽略', async () => {
  const box = sandbox()
  register.clearLocalCredentials('cn')
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-1')))
  writeFileSync(box.cachePath, '{not valid json')

  let fetchCount = 0
  globalThis.fetch = async () => {
    fetchCount += 1
    return new Response(upstreamBody([
      { id: 'recovered-model', name: 'Recovered', contextWindow: 64000, maxTokens: 8192 },
    ]), { status: 200 })
  }

  const pi = fakePi()
  await register.default(pi)
  assert.equal(fetchCount, 1)
  assert.deepEqual(pi.registered.find(r => r.id === 'workbuddy')?.modelIds, ['recovered-model'])
})

test('cancelBackgroundCatalogRefresh 会中止在途后台刷新且不触发 CN 回落请求', async () => {
  const box = sandbox()
  register.clearLocalCredentials('cn')
  writeFileSync(box.copyPath, JSON.stringify(documentOf('u1', 'token-1')))
  writeFileSync(box.cachePath, JSON.stringify({
    fetchedAt: Date.now() - 11 * 60 * 1000,
    models: [{ id: 'stale-model', name: 'Stale', contextWindow: 64000, maxTokens: 8192 }],
  }))

  let fetchCalls = 0
  let aborted = false
  const fetchStarted = new Promise((resolve) => {
    globalThis.fetch = async (_url, init) => {
      fetchCalls += 1
      resolve()
      return new Promise((_res, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    }
  })

  const pi = fakePi()
  await register.default(pi)
  await fetchStarted
  register.cancelBackgroundCatalogRefresh()
  await new Promise(resolve => setTimeout(resolve, 30))

  assert.equal(aborted, true)
  assert.equal(fetchCalls, 1, '取消后不应再回落请求第二个目录接口')
  assert.equal(pi.registered.filter(r => r.id === 'workbuddy').length, 1)
})

test('clearLocalCredentials 会删除对应的 catalog.<region>.json', async () => {
  const box = sandbox()
  writeFileSync(box.cachePath, JSON.stringify({
    fetchedAt: Date.now(),
    models: [{ id: 'm1', name: 'M1', contextWindow: 64000, maxTokens: 8192 }],
  }))
  assert.equal(existsSync(box.cachePath), true)
  register.clearLocalCredentials('cn')
  assert.equal(existsSync(box.cachePath), false)
})
