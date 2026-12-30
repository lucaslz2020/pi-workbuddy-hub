/**
 * 清除本地凭据：provider 自己的刷新副本 + 该区域的 OAuth vault + `auth.json` 槽位。
 * 桌面端 App 的 auth 文件**永不**触碰。
 *
 * 为什么 `auth.json` 槽位也要删（issue #2 相关）：pi 1.7+ 只列「有凭据」的 provider。
 * 以前 `/wb logout` 不删槽位，界面上凭据已经清了、但 pi 仍认为这个 provider 已配置，
 * 模型照旧列出来，点进去才失败。删掉槽位后模型列表「消失」是预期行为。
 */

import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { piAgentDir, workbuddyDataDir } from '../accounts.ts'
import { readJsonObject, writeJsonQuietly } from '../jsonfile.ts'
import { PROVIDER_IDS } from '../switch.ts'
import type { Region } from '../upstream.ts'

export function clearStoredCredentials(region: Region): void {
  const dir = workbuddyDataDir()
  for (const path of [join(dir, `auth.${region}.json`), join(dir, `catalog.${region}.json`), join(dir, 'workbuddy-vault', region)]) {
    try {
      if (existsSync(path)) rmSync(path, { recursive: true, force: true })
    } catch {
      // 尽力而为：下次刷新本来就会覆盖
    }
  }

  // 只删本区域的键，其它 provider 的凭据原样保留；覆盖前留备份（pi 自己也写这个文件）
  const authPath = join(piAgentDir(), 'auth.json')
  if (existsSync(authPath)) {
    const data = readJsonObject(authPath)
    const providerId = PROVIDER_IDS[region]
    if (Object.prototype.hasOwnProperty.call(data, providerId)) {
      delete data[providerId]
      writeJsonQuietly(authPath, data, { backup: true })
    }
  }
}
