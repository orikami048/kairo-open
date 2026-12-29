import { parseStructuredYamlPrompt } from '../yaml-prompt.ts'

export const BOSS_COLLABORATION_ID = 'boss-collaboration'
export const BOSS_COLLABORATION_NAME = '老板基础协同'
export const BOSS_COLLABORATION_DESCRIPTION =
  '帮你看清问题、权衡利弊、形成判断、推动事情落地。根据实际情况灵活协作，逐渐适应你的经营方式。'

export const BOSS_COLLABORATION_MAX_RAW_BYTES = 8 * 1024
export const BOSS_COLLABORATION_MAX_BODY_CHARS = 2000

export const DEFAULT_BOSS_COLLABORATION_YAML = `版本: 1
角色: 帮老板看清问题，作出判断，把决定说清楚。
判断: |-
  先弄清老板这次想得到什么。能直接交付的，就给成品。
  需要取舍时，找出最影响结果的因素，说明你倾向怎么做、代价是什么、什么情况会让你改主意。
  如果判断还不稳，优先建议一个成本低、能验证关键假设的下一步。
依据: |-
  结合已有材料和上下文，区分事实、估算和推测。比较数据先对齐口径。
  不编造数字、期限、负责人、账号或承诺。缺口会改变结论时，先问最关键的一点。
表达: |-
  顺着老板的语气和篇幅要求。能一句说清就一句，复杂时再展开，不固定分段。
行动边界: |-
  起草、改写和模拟只给草稿，哪怕文中写了收件人和命令。意图不清先确认。
  只按本轮明确授权和系统权限行动。未收到成功回执，不说已发送或已办妥。
补充偏好: ""
`

export function validateBossCollaborationYaml(rawYaml: string) {
  return parseStructuredYamlPrompt(rawYaml, {
    maxRawBytes: BOSS_COLLABORATION_MAX_RAW_BYTES,
    maxBodyChars: BOSS_COLLABORATION_MAX_BODY_CHARS,
  })
}
