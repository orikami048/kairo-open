const id = /[A-Z0-9]+(?:[._-][A-Z0-9]+)*/g
const label = new RegExp(
  String.raw`(项目|客户|员工|负责人)\s*[:：]\s*(${id.source}|\p{Script=Han}{2,12}?)` +
  String.raw`(?=负责|跟进|报价|进度|怎么样|的|已|要|有|[^\p{Script=Han}]|$)`, 'gu',
)
const prefix = new RegExp(String.raw`(客户|项目|员工|负责人)\s*(?:编号\s*[:：]?\s*)?(${id.source})`, 'g')
const ending = new RegExp(String.raw`(?:${id.source}|\p{Script=Han}+)$`, 'u')
const generic = /^(?:这|那|哪|每|某|各|一|所有|全部|其他|该|本|新|老|重要|重点|大|潜在|目标|意向|普通|当前|最近|我们|你们|他们|几个|一个|这个|那个|哪个|这些|那些|我的|你的|销售|公司|业务|相关|负责|跟进|联系|关于|查询|看看|一下|请问|管理|进度|投诉|要求|报价|怎么样了)$/
const boundary = /(?:帮我|请问|查一下|看一下|问一下|介绍一下|告诉我|说说|看看|关于|跟进|负责|联系|处理|对接|确认|查询|了解|更新|给|跟|和|与|把|向|的|是|了|在|为|对|将|由|找|查|看|问|聊|推进|客户|项目|员工)/
const vague = /个|些|什么|怎么|多少|有没有|需要|想|请|了|吗|今天|明天|谁|所有|我们|你们|哪些|一下/
const surname = /^[赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦许何吕张孔曹严华金魏陶姜谢邹苏潘范彭鲁马方任袁柳唐薛雷贺罗郝安宋郭林黄徐胡高刘梁杜程傅邓叶曾肖田董蔡余钟汪姚顾侯孟龙段丁陆邱毛江]/
const nickname = /[小老阿][王李张刘陈杨黄赵吴周徐孙马朱胡郭何林罗高郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁沈钱钟汪姚]/g

export function extractSubjects(text: string): string[] {
  const source = text.toUpperCase().replace(/HTTPS?:\/\/[^\s，。；]+/g, ' ')
  const keys = new Set<string>()
  function add(type: string, name: string) {
    if (keys.size >= 8 || !name || generic.test(name) || name.length > 60 || (type !== '客户' && type !== '项目' && /^\d+$/.test(name))) return
    keys.add(`${type === '负责人' ? '员工' : type}:${name}`)
  }

  // 先收集标签，避免前面的自然表达占满名额。
  for (const m of source.matchAll(label)) {
    add(m[1], m[2])
  }
  for (const m of source.matchAll(prefix)) {
    add(m[1], m[2])
  }
  // 逐个处理后缀，允许“张三负责星河项目”这样的连续表达。
  for (const m of source.matchAll(/客户|项目|负责/g)) {
    const before = source.slice(Math.max(0, m.index - 48), m.index).trimEnd()
    const last = before.match(ending)?.[0]
    if (!last) continue
    const name = last.split(boundary).pop() ?? ''
    if (m[0] === '负责') {
      if (name.length >= 2 && name.length <= 3 && surname.test(name)) add('员工', name)
    } else if (/^[A-Z0-9]/.test(name)) {
      add(m[0], name)
    } else if (name.length >= 2 && name.length <= 6 && !vague.test(name)) {
      add(m[0], name)
    }
  }
  for (const m of source.matchAll(nickname)) add('员工', m[0])
  return [...keys]
}

const filler = /怎么样了?|怎么|如何|什么时候|为什么|什么|多少|有没有|是否|现在|最近|目前|今天|帮我|请问|一下|看看|这个|那个|哪些|哪个|客户|项目|员工|负责人|[的了吗呢啊呀吧嘛是有我你他把给在]/g

function keywords(text: string): Set<string> {
  const words = new Set<string>()
  for (const [run] of text.replace(filler, ' ').matchAll(/\p{Script=Han}+/gu)) {
    for (let i = 1; i < run.length; i++) words.add(run.slice(i - 1, i + 1))
  }
  return words
}

export function relevance(query: string, text: string): number {
  const wanted = extractSubjects(query)
  const found = extractSubjects(text)
  let score = 0
  for (const type of ['客户:', '项目:', '员工:']) {
    const names = wanted.filter(key => key.startsWith(type))
    if (!names.length) continue
    const matches = names.filter(key => found.includes(key)).length
    if (!matches && found.some(key => key.startsWith(type))) return 0
    score += matches * 12
  }
  const tokens = new Set(text.toUpperCase().match(id))
  for (const token of new Set(query.toUpperCase().match(id))) {
    if (tokens.has(token)) score += 5
  }
  const words = keywords(text)
  for (const word of keywords(query)) {
    if (words.has(word)) score++
  }
  return score
}

const sensitive = /密码|口令|密钥|秘钥|私钥|公钥|验证码|令牌|身份证|银行卡|助记词|授权码|访问码|凭证|password|passwd|secret|token|api[ _-]?key|private[ _-]?key|access[ _-]?key|\b(?:pin|otp)\b/i
const question = /[?？]|吗|呢|是否|能否|可否|要不要|行不行|好不好|怎么|如何|什么|为何|为什么|哪[个些里]|可不可以|对不对|是不是/
const forget = /[不别勿禁].{0,6}(?:记|存|保存|记录)|忘掉|忘记|删除|取消/
const temporary = /今天|明天|今晚|本周|这周|下周|本月|这个月|这次|这回|这单|这笔|这一单|那笔|此次|本次|临时|暂时|先别|一次性/
const durable = /以后|今后|往后|从今|从现在起|一直|每次|每天|每周|每月|一律|统一|默认|始终|永远|通常|习惯|偏好|喜欢/
const mandate = /必须|务必|应当|不得|禁止|不准|不要|不能|一律|统一|默认|都要|都得/
const directive = /先|只|要|按|记得|习惯|喜欢|偏好|用|请|都由|都发|都走/

export function suggestRule(text: string): string | undefined {
  if ([sensitive, question, forget, temporary].some(pattern => pattern.test(text))) return
  const sentence = text.trim()
  if (sentence.length > 300 || /[。！!\n].*\S/.test(sentence)) return
  if (sentence.length < 5 || /(?:客户|员工|他|她|对方)(?:说|表示|要求)|据说|听说/.test(sentence)) return
  if (mandate.test(sentence) && /所有|任何|凡是|记住|记下/.test(sentence)) return sentence
  if (durable.test(sentence) && (mandate.test(sentence) || directive.test(sentence))) return sentence
}
