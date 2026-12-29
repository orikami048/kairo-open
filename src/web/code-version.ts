import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const CODE_EXTS = new Set(['.ts', '.js', '.mjs', '.cjs', '.json', '.html', '.css'])

function fingerprintDir(dir: string): string {
  if (!existsSync(dir)) return ''
  const entries: string[] = []
  const walk = (cur: string, relPrefix: string) => {
    let items
    try { items = readdirSync(cur, { withFileTypes: true }) } catch { return }
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      if (item.name.startsWith('.') || item.name === 'node_modules') continue
      const full = join(cur, item.name)
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name
      if (item.isDirectory()) {
        walk(full, rel)
      } else if (item.isFile()) {
        const dot = item.name.lastIndexOf('.')
        const ext = dot >= 0 ? item.name.slice(dot).toLowerCase() : ''
        if (!CODE_EXTS.has(ext)) continue
        try {
          const st = statSync(full)
          entries.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`)
        } catch {}
      }
    }
  }
  walk(dir, '')
  if (!entries.length) return ''
  return createHash('sha1').update(entries.join('\n')).digest('hex').slice(0, 12)
}

export interface CodeVersionSnapshot {
  uiVersion: string
  uiChanged: boolean
  codeVersion: string
  restartRequired: boolean
}

export function createCodeVersionMonitor(baseDir: string, throttleMs = 4_000) {
  const publicDir = join(baseDir, 'public')
  const srcDir = join(baseDir, 'src')
  const bootUi = fingerprintDir(publicDir)
  const bootCode = fingerprintDir(srcDir)
  let currentUi = bootUi
  let currentCode = bootCode
  let lastScanAt = Date.now()

  function scan(force = false): { snapshot: CodeVersionSnapshot, changed: boolean } {
    const now = Date.now()
    if (!force && now - lastScanAt < throttleMs) {
      return {
        changed: false,
        snapshot: {
          uiVersion: currentUi,
          uiChanged: Boolean(bootUi && currentUi && currentUi !== bootUi),
          codeVersion: currentCode,
          restartRequired: Boolean(bootCode && currentCode && currentCode !== bootCode),
        },
      }
    }
    lastScanAt = now
    const nextUi = bootUi ? fingerprintDir(publicDir) : ''
    const nextCode = bootCode ? fingerprintDir(srcDir) : ''
    const changed = (Boolean(nextUi) && nextUi !== currentUi) || (Boolean(nextCode) && nextCode !== currentCode)
    if (nextUi) currentUi = nextUi
    if (nextCode) currentCode = nextCode
    return {
      changed,
      snapshot: {
        uiVersion: currentUi,
        uiChanged: Boolean(bootUi && currentUi && currentUi !== bootUi),
        codeVersion: currentCode,
        restartRequired: Boolean(bootCode && currentCode && currentCode !== bootCode),
      },
    }
  }

  return {
    snapshot: (force = false) => scan(force).snapshot,
    pollChanged: () => scan(true).changed,
  }
}
