import { EFFORT_MODES } from './types.ts'
import type { CodexEffort } from './types.ts'

export function parseModelList(text: string, codex = false) {
  const models = new Map<string, string>()
  const levels = new Map<string, CodexEffort[]>()
  function add(id: unknown, name: unknown) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/.test(id)) return
    const label = typeof name === 'string' && name.trim() ? name.trim().slice(0,160) : id
    models.set(id, label)
  }
  try {
    const data = JSON.parse(text)
    const rows = Array.isArray(data) ? data : data?.models
    if (Array.isArray(rows)) for (const row of rows) {
      if (!row || (codex && row.visibility && row.visibility !== 'list')) continue
      if (typeof row === 'string') add(row, row)
      else {
        const id = row.slug || row.id || row.modelId || row.model_id || row.name || row.model
        add(id, row.display_name || row.displayName || row.display || row.label || row.name)
        if (codex && Array.isArray(row.supported_reasoning_levels)) {
          const supported = new Set(row.supported_reasoning_levels.map((level: { effort?: string }) => level?.effort))
          const efforts = EFFORT_MODES.filter(value => supported.has(value))
          if (efforts.length) levels.set(id, efforts)
        }
      }
    }
  } catch {
    if (!codex) for (const line of text.split(/\r?\n/)) {
      const match = line.trim().replace(/^[*•-]\s+/, '').match(/^([\w.:/+]+-[\w.:/+-]+)(?:\s+(?:[-–—]\s+)?(.+))?$/)
      if (match) add(match[1], match[2])
    }
  }
  return Array.from(models, ([id, label]) => levels.has(id) ? { id, label, efforts: levels.get(id) } : { id, label })
}
