// Best-effort recognition, not a claim that the remaining text is free of personal data.
const redactions: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, '[密钥]'],
  [/(?:密码|口令|API\s*Key|Access\s*Token)\s*[:=]\s*[^\s，。；,;、]+/giu, '[凭据]'],
  [/(?<!\d)\d{17}[\dX](?![\dX])/giu, '[证件号]'],
  [/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d(?:[ -]?\d){8}(?!\d)/gu, '[手机号]'],
  [/(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)/gu, '[账号]'],
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, '[邮箱]'],
  [/(?:微信号?|WeChat|QQ号?)\s*[:=]\s*[\w-]{4,30}/giu, '[联系方式]'],
  [/(?:订单|退款单|学员|工单)(?:编号|号|ID)\s*[:#=]?\s*[A-Z0-9][A-Z0-9_-]{3,}/giu, '[业务编号]'],
  [/\b(?:SELF-ARCH|SKILL|LOCAL)-[A-Z0-9_-]+\b/giu, '[内部标识]'],
]
const ambiguous = '何和万方周全高常应解任安平易温向申'
const common = '王李张刘陈杨黄赵吴徐孙马朱胡郭林罗梁宋郑谢唐许韩邓曹彭曾萧肖田董潘袁蔡蒋余于杜叶程苏魏吕丁沈戴卢姜崔钟谭陆汪范金石廖贾夏韦付傅邹熊孟秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵姚伍聂赖白乔耿管钱冯褚卫孔严华陶汤莫谷路文霍'
const surname = `(?:欧阳|司马|上官|[${common}${ambiguous}])`
const boundary = String.raw`(?=没|不|未|已|刚|今|昨|明|上|下|本|来|去|问|说|想|找|要|在|正|反|投|申|报|退|换|转|续|试|的|了|很|太|给|对|跟|向|把|被|\P{Script=Han}|$)`
const explicitName = new RegExp(String.raw`(?:家长姓名|学员姓名|学生姓名|联系人|姓名)\s*[:=]\s*[\p{Script=Han}·]{2,3}?${boundary}`, 'gu')
const labelledName = new RegExp(String.raw`(?:家长|学员|学生)\s*[:=]\s*(${surname}\p{Script=Han}{1,2}?)${boundary}`, 'gu')
const namedRole = new RegExp(String.raw`((?:欧阳|司马|上官|[${common}]|(?<!\p{Script=Han})[${ambiguous}])\p{Script=Han}{1,2}?)(?:同学|家长)`, 'gu')
const ordinary = /^(?:不满意|已开课|未开课|抱怨|全部|全班|全校|全国|全程|全年|周[末六日一二三四五]|高[一二三]|初[一二三]|平时|平常|常见|常规|解答|解释|万一|任何|方便|方法|应该|应当|如何|为何|回复|安抚|联系|通知|跟进|沟通|提醒|告知|这位|该位|老学员|新学员|试听|在读|报名|退费|所有|各位|部分|每个|其他|不同|普通|个别)$/u
const mask = (whole: string, name: string) => ordinary.test(name) ? whole : '[姓名]'

export function redactCloudQuestion(text: string): string {
  let question = text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/gu, '')
  for (const [pattern, replacement] of redactions) question = question.replace(pattern, replacement)
  question = question.replace(explicitName, '[姓名]').replace(labelledName, mask).replace(namedRole, mask)
  return question.trim().slice(0, 1600)
}
