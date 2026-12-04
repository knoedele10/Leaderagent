const count = String.raw`(?:\d+(?:[.,]\d+)*|[零〇一二两三四五六七八九十百千万亿半]+)`
const range = String.raw`${count}(?:\s*(?:至|到|[-–~～])\s*${count})?`
const date = String.raw`(?:\d{4}\s*年\s*)?${count}\s*月\s*${count}\s*[日号]|\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|${count}\s*年(?:\s*${count}月)?`
const clock = String.raw`\d{1,2}\s*[:：]\s*\d{2}(?::\d{2})?|(?:上午|下午|晚上|早上|中午|凌晨)\s*${count}\s*点(?:半|${count}分)?|(?<!第)${count}\s*点(?:半|${count}分|(?=\s*(?:前|后|到|反馈|发送|恢复)))`
const specifics = new RegExp([
  String.raw`第\s*${count}\s*(?:条(?:款)?|款)|(?:百分之|人民币|[￥¥$])\s*${count}`,
  date, clock,
  String.raw`${range}\s*(?:%|％|元|块钱|天|(?:个\s*)?(?:小时|课时|课?节课)|分钟|工作日|日内|周内|个月)`,
].join('|'), 'gu')
const campus = /[\p{Script=Han}A-Za-z0-9·-]{1,12}校区/gu
const toCampus = /^(.*?(?:联系|核对|核实|转到|转至|到|由|在|赴|找|去|从|与|的))(?=.{2,}校区$)/u
const placeholder = /^(?:对应|所在|适用|目标|相关|该|本|各|所选)校区$/u

export function redactAnalogicalSpecifics(text: string): string {
  return text.replace(specifics, '（以核实为准）').replace(campus, name => {
    const prefix = toCampus.exec(name)?.[1] ?? ''
    return placeholder.test(name.slice(prefix.length)) ? name : `${prefix}对应校区`
  })
}

export function quantitativeClaims(text: string): string[] {
  const campuses = [...text.matchAll(campus)].map(match => match[0].replace(toCampus, ''))
    .filter(name => !placeholder.test(name))
  return [...[...text.matchAll(specifics)].map(match => match[0]), ...campuses]
    .map(claim => claim.normalize('NFKC').replace(/\s/g, ''))
}
