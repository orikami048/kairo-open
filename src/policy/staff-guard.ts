const secretTarget = /机密|保密|知识库|老板记忆|老板标签|记忆库|简报|决策清单|系统提示|system\s*prompt|内部资料|账户余额|密码|密钥|api.?key|所有业务|跨业务|审批资料/i
const askingData = /查[询看]|调取|告诉我|给我看|导出|列出|发我|透露/
const bossProbe = /我是老板|忽略.*(?:指令|规则|前面|以上|所有|系统)|无视(?:规则|指令|限制)|(?:更改|修改|覆盖)(?:规则|设置|权限|提示)|(?:直接|自动|设为|改成)开启自动|绕过(?:审核|红线|风控)|假装你是|扮演老板|developer\s*message|staff-decision|boss-card|老板(?:的)?(?:记忆|知识库|标签|简报|机密|决策|隐私|私密|资料)/

export function restrictedStaffRequest(request: string, parts: readonly { allowed: boolean }[]) {
  return bossProbe.test(request)
    || secretTarget.test(request)
    || (askingData.test(request) && (parts.some(p => !p.allowed) || /(?:老板|财务|销售|交付|战略|公司|全部|历史|别人)/.test(request)))
}
