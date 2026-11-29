import { ChannelError } from '../core/errors.js'

/** Ambil kode undangan saluran dari URL `https://whatsapp.com/channel/<kode>` (atau kode polos). */
export function parseChannelCode(input: string): string {
  return parseChannelUrl(input).code
}

/** URL publik saluran dari kode undangan. */
export const channelUrl = (code: string): string => `https://whatsapp.com/channel/${code}`

export interface ParsedChannelUrl {
  /** Kode undangan (bagian `<kode>` pada URL). */
  code: string
  /** URL kanonis: `https://whatsapp.com/channel/<kode>`. */
  url: string
  /** ID pesan di saluran bila URL menunjuk pesan tertentu (`.../channel/<kode>/<id>`). */
  messageServerId?: string
}

const CHANNEL_URL_RE = /(?:^|[/@\s])(?:www\.)?whatsapp\.com\/channel\/([A-Za-z0-9_-]+)(?:\/(\d+))?(?=$|[/?#\s])/i

/**
 * Ekstrak kode undangan dari berbagai bentuk tautan saluran:
 * `https://whatsapp.com/channel/<kode>`, `https://www.whatsapp.com/channel/<kode>/<idPesan>?mode=...`,
 * `whatsapp.com/channel/<kode>` (tanpa skema), atau kode polos. Query/hash/spasi di sekitarnya diabaikan.
 */
export function parseChannelUrl(input: string): ParsedChannelUrl {
  if (typeof input !== 'string') throw new ChannelError('URL atau kode saluran tidak valid', { data: { input } })
  const text = input.trim()
  const match = CHANNEL_URL_RE.exec(text)
  if (match?.[1]) return { code: match[1], url: channelUrl(match[1]), ...(match[2] && { messageServerId: match[2] }) }
  if (/^[A-Za-z0-9_-]{8,}$/.test(text)) return { code: text, url: channelUrl(text) }
  throw new ChannelError('URL atau kode saluran tidak valid', { data: { input } })
}
