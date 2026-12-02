const count = String.raw`(?:\d+(?:[.,]\d+)*|[零〇一二两三四五六七八九十百千万亿半]+)`
const range = String.raw`${count}(?:\s*(?:至|到|[-–~～])\s*${count})?`
const specifics = new RegExp(String.raw`第\s*${count}\s*(?:条(?:款)?|款)|(?:百分之|人民币|[￥¥$])\s*${count}|${range}\s*(?:%|％|元|块钱|天|小时|分钟|工作日|日内|课时|节课|周内|个月)`, 'gu')

export function redactAnalogicalSpecifics(text: string): string {
  return text.replace(specifics, '（以核实为准）')
}

export function quantitativeClaims(text: string): string[] {
  return [...text.matchAll(specifics)].map(match => match[0].normalize('NFKC').replace(/\s/g, ''))
}
