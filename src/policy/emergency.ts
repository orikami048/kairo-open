export const EXPLICIT_URGENT_COMMAND = /^\/(?:urgent|紧急|加急)(?:\s+|$)/i

const SYSTEM_OUTAGE_INCIDENT = /停机|宕机|崩了|崩溃|打不开|无法访问|停服|停产|断网|掉线|封店|封号|非常紧急|十万火急|今晚必须|立刻恢复|马上恢复|线上故障|生产故障|系统故障|网络(?:波动|异常|中断|故障|瘫痪|断了)|服务器.{0,6}(?:坏了|断线|断开|掉线|异常|失联|连不上|瘫痪)|(?:服务|系统|接口|支付|下单).{0,4}(?:断线|中断|异常|故障|报错|瘫痪)/
const PHYSICAL_SAFETY_INCIDENT = /着火|起火|火灾|冒烟|失火|漏电|触电|燃气泄漏|煤气泄漏|中毒|晕倒|昏迷|受伤|流血|急救|叫120|打120|打119|打110|报警|坍塌|爆炸|人身安全|突发危急/
const NON_ACTIVE_DRILL_OR_RESOLVED = /消防演练|应急演练|安全演练|演习|模拟(?:演练|停服|故障|压测)|演练(?:顺利|已)?(?:结束|完成|正常)|已经?恢复|已解决|已修复|已解除|已处理完毕|危险已解除|一切正常|假设|假如|如果发生/

export function isExplicitUrgentCommand(text: string): boolean {
  return EXPLICIT_URGENT_COMMAND.test(text.trim())
}

export function isUrgentIncident(text: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  if (isExplicitUrgentCommand(clean)) return true
  if (NON_ACTIVE_DRILL_OR_RESOLVED.test(clean) && !/(?:真着火|真的着火|不是演练|实际发生|正在发生|又(?:停服|宕机|崩了|着火))/.test(clean)) {
    return false
  }
  return SYSTEM_OUTAGE_INCIDENT.test(clean) || PHYSICAL_SAFETY_INCIDENT.test(clean)
}
