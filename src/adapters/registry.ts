import type { Engine, EngineAdapter, RunnerOptions } from './types.ts'
import { workbuddyAdapter } from './workbuddy.ts'
import { agyAdapter } from './agy.ts'
import { codexAdapter } from './codex.ts'
import { dshAdapter } from './dsh.ts'

export const adapters: Record<Engine, EngineAdapter> = {
  default: codexAdapter, agy: agyAdapter, workbuddy: workbuddyAdapter, dsh: dshAdapter,
}

export function discoverModels(
  engine: Engine,
  agyBin?: string,
  workbuddyBin?: string,
  dshBin?: string,
  extra?: Pick<RunnerOptions, 'workbuddyKey' | 'workbuddyAuthMode' | 'dshKey' | 'dshAuthMode'>,
) {
  return adapters[engine].models({ agyBin, workbuddyBin, dshBin, ...extra })
}
