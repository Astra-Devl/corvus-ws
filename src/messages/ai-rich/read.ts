import { normalizeMessageContent, type MessageContent } from '../message-utils.js'
import { META_AI_BOT_JID } from './builder.js'
import { verifyBotSignature, type BotSignatureResult } from './bot-signature.js'

type Json = Record<string, any>

export interface DecodedAIRich {
  responseId?: string
  title?: string
  /** Section view-model hasil parse `unifiedResponse` (kosong jika bukan JSON). */
  sections: Json[]
  submessages: Json[]
  contextInfo?: Json
  /** Teks datar (markdown) dari semua blok — aman untuk log/perintah bot. */
  text: string
  /** Hasil verifikasi tanda tangan Meta ASLI; `unsigned` bila pesan tidak membawa bukti. */
  signature: BotSignatureResult | { status: 'unsigned' }
}

const bytes = (v: unknown): Buffer | undefined => (v instanceof Uint8Array ? Buffer.from(v) : typeof v === 'string' && v ? Buffer.from(v, 'base64') : undefined)

function flattenSubmessage(sub: Json): string {
  if (typeof sub.messageText === 'string' && sub.messageText) return sub.messageText
  if (sub.codeMetadata) return '```' + (sub.codeMetadata.codeLanguage ?? '') + '\n' + (sub.codeMetadata.codeBlocks ?? []).map((b: Json) => b.codeContent ?? '').join('') + '\n```'
  if (sub.tableMetadata?.rows) {
    const rows: string[][] = sub.tableMetadata.rows.map((r: Json) => r.items ?? [])
    return rows.map((r, i) => `| ${r.join(' | ')} |` + (i === 0 ? `\n|${r.map(() => ' --- ').join('|')}|` : '')).join('\n')
  }
  if (sub.mapMetadata?.annotations) return sub.mapMetadata.annotations.map((a: Json) => `${a.annotationNumber}. ${a.title ?? ''}${a.body ? ' — ' + a.body : ''}`).join('\n')
  if (sub.latexMetadata?.text) return sub.latexMetadata.text
  return ''
}

/** Urai pesan rich AI (masuk/keluar) menjadi struktur datar yang mudah dipakai, termasuk verifikasi tanda tangan. */
export function decodeAIRich(input: { message?: MessageContent | null } | MessageContent): DecodedAIRich | null {
  const root: Json = ((input as Json)?.message ?? input) as Json
  const content = normalizeMessageContent(root as MessageContent) as Json | undefined
  const rich: Json | undefined = content?.richResponseMessage
  if (!rich) return null
  const botMetadata: Json = root?.messageContextInfo?.botMetadata ?? content?.messageContextInfo?.botMetadata ?? {}
  const raw = bytes(rich.unifiedResponse?.data)
  let sections: Json[] = []
  let responseId: string | undefined
  if (raw?.length) {
    try {
      const parsed = JSON.parse(raw.toString('utf8'))
      if (Array.isArray(parsed?.sections)) sections = parsed.sections
      responseId = parsed?.response_id
    } catch { /* abaikan */ }
  }
  const submessages: Json[] = rich.submessages ?? []
  const proof = (botMetadata.verificationMetadata?.proofs ?? [])[0]
  const botJid: string = rich.contextInfo?.forwardedAiBotMessageInfo?.botJid ?? META_AI_BOT_JID
  const signature = raw && proof ? verifyBotSignature({ botJid, unifiedResponseBytes: raw, proof }) : ({ status: 'unsigned' } as const)
  const text = submessages.map(flattenSubmessage).filter(Boolean).join('\n\n')
  return { ...(responseId && { responseId }), ...(botMetadata.messageDisclaimerText && { title: botMetadata.messageDisclaimerText }), sections, submessages, ...(rich.contextInfo && { contextInfo: rich.contextInfo }), text, signature }
}

export interface RichMessageSummary {
  kind: 'ai-rich' | 'interactive' | 'buttons' | 'list' | 'template'
  text: string
  title?: string
  footer?: string
  buttons: Array<{ id?: string; text?: string; name?: string; params?: Json }>
  decoded?: DecodedAIRich
}

/** Baca teks + tombol dari pesan rich/interaktif (AI rich, interactive/native-flow, buttons, list, template). */
export function readRichMessage(input: { message?: MessageContent | null } | MessageContent): RichMessageSummary | null {
  const root: Json = ((input as Json)?.message ?? input) as Json
  const content = normalizeMessageContent(root as MessageContent) as Json | undefined
  if (!content) return null
  const decoded = decodeAIRich(input)
  if (decoded) return { kind: 'ai-rich', text: decoded.text, ...(decoded.title && { title: decoded.title }), buttons: [], decoded }
  const parse = (s: unknown): Json | undefined => { try { return typeof s === 'string' ? JSON.parse(s) : undefined } catch { return undefined } }
  const interactive: Json | undefined = content.interactiveMessage
  if (interactive) {
    const buttons = (interactive.nativeFlowMessage?.buttons ?? []).map((b: Json) => ({ name: b.name, params: parse(b.buttonParamsJson), ...(parse(b.buttonParamsJson)?.id && { id: parse(b.buttonParamsJson)!.id }), ...(parse(b.buttonParamsJson)?.display_text && { text: parse(b.buttonParamsJson)!.display_text }) }))
    return { kind: 'interactive', text: interactive.body?.text ?? '', ...(interactive.header?.title && { title: interactive.header.title }), ...(interactive.footer?.text && { footer: interactive.footer.text }), buttons }
  }
  const b: Json | undefined = content.buttonsMessage
  if (b) return { kind: 'buttons', text: b.contentText ?? '', ...(b.text && { title: b.text }), ...(b.footerText && { footer: b.footerText }), buttons: (b.buttons ?? []).map((x: Json) => ({ id: x.buttonId, text: x.buttonText?.displayText })) }
  const l: Json | undefined = content.listMessage
  if (l) return { kind: 'list', text: l.description ?? '', ...(l.title && { title: l.title }), ...(l.footerText && { footer: l.footerText }), buttons: (l.sections ?? []).flatMap((s: Json) => (s.rows ?? []).map((r: Json) => ({ id: r.rowId, text: r.title }))) }
  const t: Json | undefined = content.templateMessage?.hydratedTemplate ?? content.templateMessage?.hydratedFourRowTemplate
  if (t) return { kind: 'template', text: t.hydratedContentText ?? '', ...(t.hydratedTitleText && { title: t.hydratedTitleText }), ...(t.hydratedFooterText && { footer: t.hydratedFooterText }), buttons: (t.hydratedButtons ?? []).map((x: Json) => ({ text: x.quickReplyButton?.displayText ?? x.urlButton?.displayText ?? x.callButton?.displayText, id: x.quickReplyButton?.id })) }
  return null
}
