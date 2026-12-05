import type { CitationItem } from '@leader/shared'

const metadataTitle = /^(?:(?:资料|文档|文件|截图)?(?:目录|索引)(?:\s*(?:摘要|清单|导航|一览))?|(?:转录|脱敏|匿名化|OCR|校对)(?:\s*(?:规则(?:说明)?|说明|口径|方法|摘要|清单)))\s*[。.：:]?$/iu
const metadataLine = /按截图顺序整理|文字为\s*OCR\s*初稿|文字分辨率不足|对话按原截图顺序连续阅读|原截图左侧标为学生|无法判断消息位置时直接保留正文|同图也出现在|部分考试成绩和具体地址等使用占位符|只记录可见文字或类型|只(?:标记|记录)可见内容|截图中单独出现.{0,70}以类型标注|正文中的.{0,40}尽量保留|(?:姓名|地址|日期|账号).{0,24}(?:统一替换|改用占位符|已作脱敏)|使用占位符代替/u
const links = /!?\[([^\]\n]+)\]\([^\n)]*\)/gu
const markers = /【(?:聊天记录|联系人|日期|姓名|图片或表情|表情|引用|学校|地址|事项|时间|金额|号码|证件|手机号|链接或账号已隐去|已隐去|表格附件[^】]*)】|\[(?:姓名(?:已脱敏)?|联系人|日期|手机已脱敏|联系方式已脱敏|金额|地址|凭据|密钥)\]/gu
const missingSpecific = /(?:截止到|截止至|最晚在|不晚于|在|截至|由|联系|支付|收取|退回)\s*【(?:日期|时间|金额|联系人|姓名|地址)】/u
const plainNoise = /^(?:\s|[-*#>_:：·，,。.!！?？；;、（）()\[\]【】])+$/u
// Form records carry several slots plus arithmetic or money fields; a bare transfer/approval request has no explanation.
const recordFields = /【[^】]{1,10}】/gu
const recordAmount = /(?:[×*]|[=＝]\s*[¥￥]?\d|(?:[¥￥]\s*)?\d+(?:\.\d+)?\s*(?:元|块))|(?:单价|数量|合计|小计)[：:]\s*[¥￥]?\d/u
const transferRequest = /^(?:请|麻烦|烦请|望|申请|需要|把)\s*.{0,30}(?:审批|批准|转办|转交|转给|代为处理).{0,12}[。.!！]?$/u
// An ad-hoc request about one case lacks an explanation and is not a reusable rule.
const caseRequest = /(?:这边|我们这边|该|此|当地|校区).{0,20}(?:申请|转|调|提交).{0,20}(?:审批|批准|同意)|(?:(?:麻烦|烦请|望|帮我)|(?<![申提])请).{0,10}(?:审批|批准|同意)(?:一下|下)?/u
const explanation = /(?:因为|所以|如果|当|规则|规定|制度|流程|步骤|条件|材料|标准|应当|不得|可以按|依据|范围|适用|核对|清单|记录|责任)/u
const radical = /[\u2E80-\u2FFF\u31C0-\u31EF]/u
const slotOnly = /^【[^】]{1,12}】$/u
const redactionNote = /^【[^】]{1,60}(?:已隐去|已脱敏|已省略|已略去|图片或表情|截图|聊天记录|申请表截图|语音)[^】]{0,20}】$/u
const titleBracket = /^《[^》]{1,24}》$/u
const labelLead = /^【[^】]{1,12}】/u
const stampOnly = /^\*?\d{1,2}:\d{2}(?::\d{2})?\*?$/u
const arithmeticOnly = /^(?:[¥￥]?\d+(?:\.\d+)?\s*(?:[×*]|[=＝])\s*)+[¥￥]?\d+(?:\.\d+)?\s*(?:元|块)?$/u

function stripBullet(line: string): string {
  return line.replace(/^\s*(?:[-*+]\s+|#{1,6}\s+)/u, '').trim()
}

function structuralNonEvidence(body: string): boolean {
  const fields = body.match(recordFields)?.length ?? 0
  if (fields >= 3 && recordAmount.test(body)) return true
  if (body.length <= 60 && transferRequest.test(body) && !explanation.test(body) && !/[？?]/u.test(body)) return true
  return body.length <= 80 && caseRequest.test(body) && !explanation.test(body) && !/[？?]/u.test(body)
}

export function isEvidenceMetadataTitle(title: string): boolean {
  return metadataTitle.test(title.trim())
}

export function cleanEvidenceLine(raw: string, polishCase = false): string {
  const value = raw.trim()
  const body = value.replace(/^\s*(?:[-*+]\s+|#{1,6}\s+)/u, '').trim()
  if (!body || metadataTitle.test(body) || metadataLine.test(body) || structuralNonEvidence(body)
    || radical.test(body) || slotOnly.test(body) || redactionNote.test(body) || titleBracket.test(body) || arithmeticOnly.test(body)
    || /^\*?\d{1,2}:\d{2}(?::\d{2})?\*?$/u.test(body)
    || /^\*{0,2}(?:老师|学生|家长|日期|联系人|聊天记录)\*{0,2}[\s:：]*$/u.test(body)) return ''

  const unlinked = body.replace(links, '').trim()
  if (unlinked !== body && (!unlinked || /^(?:[·—|、，,\s]*)(?:\d+\s*(?:张截图|个附件|份文件|页))?$/u.test(unlinked))) return ''
  const count = (body.match(markers)?.length ?? 0) + (body.match(/（以核实为准）/gu)?.length ?? 0)
  if (count >= 3 || missingSpecific.test(body)) return ''
  const unmasked = body.replace(markers, '').replace(/（以核实为准）/gu, '')
  if (!/[\p{L}\p{N}]/u.test(unmasked) || (count >= 2 && unmasked.replace(/[^\p{L}\p{N}]/gu, '').length < 18)) return ''
  if (!polishCase) return value

  const cleaned = body.replace(links, '$1').replace(/【学校】\s*出版社/gu, '合作出版社').replace(markers, '')
    .replace(/\*\*(老师|学生|家长)\*\*\s*/gu, '$1：').replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/(^|[：:，,。；;！？!?\s])[0０][Kk](?=[\s，,。！？!?、哦吗呢吧啊呀哈]|$|好|可以|先|的)/gu, '$1OK')
    .replace(/【[^】]*$/u, '').replace(/\s+/gu, ' ').trim().replace(/[，,、]+$/u, '。')
  return cleaned && !plainNoise.test(cleaned) ? cleaned : ''
}

function usablePassage(text: string, polishCase: boolean): string {
  const lines = text.split(/\r?\n/u).map(stripBullet).filter(Boolean)
  // A form broken over lines carries the same structure as a one-line record.
  const slots = lines.filter(line => slotOnly.test(line) || titleBracket.test(line)).length
  const money = lines.filter(line => recordAmount.test(line)).length
  const record = slots >= 3 && money >= 1
  const kept: string[] = []
  for (const line of lines) {
    if (slotOnly.test(line) || redactionNote.test(line) || titleBracket.test(line) || stampOnly.test(line)) continue
    if (record && (labelLead.test(line) || recordAmount.test(line) || line.length < 12)) continue
    const cleaned = cleanEvidenceLine(line, polishCase)
    if (cleaned) kept.push(cleaned)
  }
  return kept.join('\n')
}

/** Answer-side projection only: retain the original citation ID, stored version and preview. */
export function answerEvidence(item: CitationItem): CitationItem | null {
  if (isEvidenceMetadataTitle(item.title)) return null
  // Formal excerpts are left intact apart from the omission of non-evidentiary lines.
  const polish = item.kind !== 'policy'
  const snippet = item.snippet === undefined ? undefined : usablePassage(item.snippet, polish)
  const context = item.context === undefined ? undefined : usablePassage(item.context, polish)
  if (snippet === undefined ? !cleanEvidenceLine(item.title, polish) : !snippet) return null
  return { ...item, ...(snippet !== undefined ? { snippet } : {}), ...(context !== undefined ? { context: context || undefined } : {}) }
}
