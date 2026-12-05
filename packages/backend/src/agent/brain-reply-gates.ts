import { quantitativeClaims } from './brain-claims.js'

export const sentenceEnd = /[。！？!?；;]/u
export const replyLimit = 2400
export const sentenceLimit = 640
export const hasSlot = (text: string) => /[⟦⟧]|\bSOURCE_\d+\b/u.test(text.normalize('NFKC'))
const unapprovedAction = /(?:已经批准|已审批通过|已经到账|(?:可以|直接|先)\s*(?:承诺|答应|代为付款)|(?:无需|不用|不必|免于)\s*(?:审批|核实|核对|确认)|(?:保证|担保).{0,12}(?:报销|到账|退款|赔付))/iu
const internalMarker = /\b(?:SELF-ARCH-|SKILL-|LOCAL-|selectedCitationIds|leader_system_prompt)|内部原则/iu

export function passesReplyGate(text: string, approvedClaims: ReadonlySet<string>): boolean {
  const canonical = text.normalize('NFKC')
  return !unapprovedAction.test(canonical) && !internalMarker.test(canonical)
    && quantitativeClaims(canonical).every(claim => approvedClaims.has(claim))
}

export function validCloudField(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text) && !/[\r\n\u0000]/u.test(text)
    && text.split(sentenceEnd).every(sentence => sentence.length <= sentenceLimit)
}
