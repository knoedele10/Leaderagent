// Upload-side structural pre-check only. It does not decide answer text; Python owns card hygiene.
const links = /!?\[([^\]\n]+)\]\([^\n)]*\)/gu
const metadata = /按截图顺序整理|文字为\s*OCR|分辨率不足|使用占位符|统一替换|只记录可见文字|以类型标注|尽量保留|脱敏|匿名化/u
const slotLine = /^【[^】]{1,12}】$/u
const titleLine = /^《[^》]{1,24}》$/u
const stampLine = /^\*?\d{1,2}:\d{2}(?::\d{2})?\*?$/u
const amount = /\d+(?:\.\d+)?\s*(?:元|块)|[×*]\s*\d|[=＝]\s*[¥￥]?\d/u
const transfer = /^(?:请|麻烦|烦请|望|申请|需要|把)\s*.{0,30}(?:审批|批准|转办|转交|转给|代为处理).{0,12}[。.!！]?$/u
const caseRequest = /(?:这边|我们这边|该|此|当地|校区).{0,20}(?:申请|转|调|提交).{0,20}(?:审批|批准|同意)|(?:(?:麻烦|烦请|望|帮我)|(?<![申提])请).{0,10}(?:审批|批准|同意)(?:一下|下)?/u
const explanation = /因为|所以|如果|当|规则|规定|制度|流程|步骤|条件|材料|标准|应当|不得|依据|范围|适用|核对|清单|记录|责任/u
const noise = /[\u2E80-\u2FFF\u31C0-\u31EF]/u
const speaker = /\*\*(?:老师|学生|家长)\*\*|^(?:老师|学生|家长)[：:]/u
const attachment = /^【[^】]{1,32}(?:附件|截图|图片)/u

export interface UploadHygiene {
  decision: 'accept' | 'reject'
  reason?: 'manifest' | 'voucher' | 'noise'
  hygieneSummary: { lines: number; links: number; metadataLines: number; voucherFields: number; droppedNoise: number }
}

export function assessUpload(name: string, text: string): UploadHygiene {
  const lines = text.split(/\r?\n/u).map(line => line.replace(/^\s*(?:[-*+]\s+|#{1,6}\s+)/u, '').trim()).filter(Boolean)
  const linkCount = lines.reduce((sum, line) => sum + [...line.matchAll(links)].length, 0)
  const metadataLines = lines.filter(line => metadata.test(line)).length
  const slots = lines.filter(line => slotLine.test(line) || titleLine.test(line)).length
  const money = lines.filter(line => amount.test(line)).length
  const droppedNoise = lines.filter(line => !line.trim() || stampLine.test(line) || noise.test(line)).length
  const summary = { lines: lines.length, links: linkCount, metadataLines, voucherFields: slots, droppedNoise }
  const multiTurn = lines.filter(line => speaker.test(line) || line === '【联系人】').length >= 2
  if (!lines.length || (!linkCount && !slots && droppedNoise === lines.length)) {
    return { decision: 'reject', reason: 'noise', hygieneSummary: summary }
  }
  if (linkCount >= 2 || /^(?:资料|文档|文件|截图)?(?:目录|索引)(?:摘要|清单)?$/u.test(name.replace(/\.[^.]+$/u, '').trim())) {
    return { decision: 'reject', reason: 'manifest', hygieneSummary: summary }
  }
  if (metadataLines >= 2 && lines.length <= 12) return { decision: 'reject', reason: 'manifest', hygieneSummary: summary }
  if (lines.some(line => attachment.test(line)) && lines.length <= 8) {
    return { decision: 'reject', reason: 'voucher', hygieneSummary: summary }
  }
  if (!multiTurn && lines.length <= 25 && slots >= 3 && money >= 1 && slots / Math.max(1, lines.length) >= 0.25) {
    return { decision: 'reject', reason: 'voucher', hygieneSummary: summary }
  }
  if (lines.length > 6) return { decision: 'accept', hygieneSummary: summary }
  const voucher = lines.some(line => line.length <= 80 && !explanation.test(line) && !/[？?]/u.test(line)
    && (transfer.test(line) || caseRequest.test(line)))
  return { decision: voucher ? 'reject' : 'accept', ...(voucher ? { reason: 'voucher' as const } : {}), hygieneSummary: summary }
}
