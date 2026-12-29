import { execFile } from 'node:child_process'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import type { AgentTurnResult, RunnerOptions, EngineAdapter } from './types.ts'
import { parseModelList } from './models.ts'
import { childEnv, executable, invoke } from './process.ts'

function parseAgy(stdout: string, exitCode: number | null): AgentTurnResult {
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.event !== 'result') continue
    const r = event.result
    if (exitCode === 0 && r?.status === 'SUCCESS' && typeof r.response === 'string' && r.response.trim()) {
      return { ok: true, text: r.response.trim() }
    }
    break
  }
  return { ok: false, text: '', error: 'AGY 未完成，请检查登录与连接' }
}

export async function loginAgy(options: RunnerOptions) {
  try {
    const { command, prefix } = executable(options.agyBin || 'agy')
    await promisify(execFile)(command, [...prefix, 'login'], {
      windowsHide: true, timeout: 120000, maxBuffer: 65536, env: childEnv(true),
    })
  } catch {
    return { ok: false, account: 'unknown', detail: '未完成登录，请在终端运行 agy login 后重新验证' }
  }
  return agyAdapter.check(options)
}

export const agyAdapter: EngineAdapter = {
  async models({ agyBin }) {
    const { command, prefix } = executable(agyBin || 'agy')
    for (const args of [['models','--json'], ['models']]) {
      try {
        const { stdout } = await promisify(execFile)(command, [...prefix, ...args], {
          encoding:'utf8', windowsHide:true, timeout:12000, maxBuffer:1024*1024, env: childEnv(true),
        })
        const list = parseModelList(stdout)
        if (list.length) return list
      } catch (error) {
        if ((error as { killed?: boolean }).killed) break
      }
    }
    return []
  },
  async check(options) {
    try {
      const { command, prefix } = executable(options.agyBin || 'agy')
      const args = ['--version']
      const { stdout, stderr } = await promisify(execFile)(command, [...prefix, ...args], {
        encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536, env: childEnv(true),
      })
      const version = (stdout || stderr).match(/\b\d+\.\d+(?:\.\d+)?\b/)?.[0]
      const cli = version ? 'CLI ' + version : 'AGY CLI'
      try {
        await promisify(execFile)(command, [...prefix, 'login', '--status'], {
          windowsHide: true, timeout: 12000, maxBuffer: 65536, env: childEnv(true),
        })
        return { ok: true, account: 'verified', detail: cli + ' · 账号已登录' }
      } catch (error) {
        if ((error as { code?: number }).code === 1)
          return { ok: false, account: 'signedOut', detail: cli + ' · 未登录，请先登录账号' }
        return { ok: false, account: 'unknown', detail: cli + ' · 无法确认登录状态，请重试 agy login --status' }
      }
    } catch {
      return { ok: false, detail: '请检查 PATH 或 KAIRO_AGY_BIN' }
    }
  },
  async execute({ request, options, stdinText, timeout }) {
    // 独立空目录、一次性 stdin。业务数据不进进程参数，不复用其他客户端的 conversation。
    const dir = mkdtempSync(join(tmpdir(), 'kairo-agy-'))
    try {
      const input = JSON.stringify({ event: 'user', message: { role: 'user', content: stdinText } }) + '\n'
      return await invoke(parseAgy, options.agyBin || 'agy', ['--sandbox','--disable-slash-commands',
        ...(request.chatOnly ? ['--mode','plan'] : []),
        ...(options.agyModel ? ['--model', options.agyModel] : []),
        '--input-format','stream-json','--output-format','stream-json','--print',''], dir, timeout, input, 'agy', { signal: request.signal })
    } finally {
      try { rmdirSync(dir) } catch { /* 不删除执行器可能写入的文件 */ }
    }
  },
}
