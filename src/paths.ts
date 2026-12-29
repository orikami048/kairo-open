import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * 解析 Kairo 用户数据根目录（存放 .env、data/、memory/、knowledge/、config/）。
 * - 商业打包运行：通过环境变量 KAIRO_DATA_DIR 指向 %APPDATA%\Kairo（升级程序目录时不触碰用户数据）
 * - 本地开发与测试：未设置 KAIRO_DATA_DIR 时默认当前目录 '.'，与历史行为 100% 兼容
 */
export function resolveDataDir(explicitBaseDir?: string): string {
  if (explicitBaseDir && explicitBaseDir.trim()) return resolve(explicitBaseDir)
  const envDir = process.env.KAIRO_DATA_DIR?.trim()
  if (envDir) return resolve(envDir)
  return resolve('.')
}

/**
 * 解析 Kairo 程序包根目录（存放 public/、plugins/、package.json）。
 * - 商业打包运行：由 supervisor 通过 KAIRO_APP_DIR 指向 releases/vX.Y.Z/
 * - 本地开发运行：从当前模块向上查找包含 public/ 或 package.json 的目录
 */
export function resolveAppDir(explicitAppDir?: string): string {
  if (explicitAppDir && explicitAppDir.trim()) return resolve(explicitAppDir)
  const envDir = process.env.KAIRO_APP_DIR?.trim()
  if (envDir) return resolve(envDir)
  let cur = THIS_DIR
  for (let depth = 0; depth < 4; depth++) {
    if (existsSync(join(cur, 'public', 'index.html')) || existsSync(join(cur, 'package.json'))) {
      return cur
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return resolve('.')
}

/**
 * 打包安装根目录（存放 state.json、releases/、runtime/），仅在打包启动器模式下存在。
 */
export function resolveAppRoot(explicitRoot?: string): string {
  if (explicitRoot && explicitRoot.trim()) return resolve(explicitRoot)
  const envRoot = process.env.KAIRO_APP_ROOT?.trim()
  return envRoot ? resolve(envRoot) : ''
}
