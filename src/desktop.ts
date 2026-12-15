/**
 * 桌面端登录态文件的位置 —— **唯一一份**路径规则，账号层与 provider 共用。
 *
 * ## 为什么抽出来
 *
 * 以前 `accounts.ts` 的 `desktopAuthPath()` 与 `provider/auth.ts` 的
 * `defaultDesktopAuthDirs()` 各写了一遍平台路径，且 Linux 只查 `XDG_CONFIG_HOME`
 * （issue #3），两份实现还可能漂移，账号层与 provider 读到的就不是同一批文件。
 *
 * ## 覆盖的布局
 *
 * - 国内版客户端：`workbuddy-desktop.info`
 * - Windows：`%LOCALAPPDATA%`、`%APPDATA%`（默认 `~/AppData/Local`、`~/AppData/Roaming`）
 * - macOS：`~/Library/Application Support`
 * - Linux：`$XDG_CONFIG_HOME`（默认 `~/.config`）**和**
 *   `$XDG_DATA_HOME`（默认 `~/.local/share`）—— Arch 等系统包把登录态放在后者（issue #3）
 * - `WORKBUDDY_AUTH_FILE` 仍然优先级最高：设置了就只读这一个文件
 *   （单文件覆盖，兼容旧用法）。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** 桌面端 live 文件名（国内版）。 */
export const DESKTOP_AUTH_FILENAMES: readonly string[] = [
  'workbuddy-desktop.info',
]

/** 覆盖桌面端 auth 文件位置（单文件）。 */
export const WORKBUDDY_AUTH_FILE_ENV = 'WORKBUDDY_AUTH_FILE'

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** 桌面端 auth 文件的平台默认目录（不含文件名）。 */
export function defaultDesktopAuthDirs(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const tail = ['CodeBuddyExtension', 'Data', 'Public', 'auth']
  if (platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', ...tail)]
  }
  if (platform === 'win32') {
    const local = nonEmpty(env['LOCALAPPDATA']) ?? join(home, 'AppData', 'Local')
    const roaming = nonEmpty(env['APPDATA']) ?? join(home, 'AppData', 'Roaming')
    return [join(local, ...tail), join(roaming, ...tail)]
  }
  if (platform === 'linux') {
    const config = nonEmpty(env['XDG_CONFIG_HOME']) ?? join(home, '.config')
    const data = nonEmpty(env['XDG_DATA_HOME']) ?? join(home, '.local', 'share')
    // 两个根都查：不同发行版/打包方式落在不同位置；顺序固定，结果稳定
    const dirs = [join(config, ...tail), join(data, ...tail)]
    return [...new Set(dirs)]
  }
  return []
}

/**
 * live 文件的候选绝对路径（按探测顺序）。
 *
 * `WORKBUDDY_AUTH_FILE` 设置时**只**返回它（显式覆盖）；否则遍历平台目录 ×
 * live 文件名。
 */
export function desktopAuthCandidates(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const fromEnv = nonEmpty(env[WORKBUDDY_AUTH_FILE_ENV])
  if (fromEnv !== undefined) return [fromEnv]
  const out: string[] = []
  for (const dir of defaultDesktopAuthDirs(platform, home, env)) {
    for (const name of DESKTOP_AUTH_FILENAMES) {
      const candidate = join(dir, name)
      if (!out.includes(candidate)) out.push(candidate)
    }
  }
  return out
}
