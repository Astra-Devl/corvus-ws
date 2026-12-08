export type ChannelRole = 'OWNER' | 'ADMIN' | 'SUBSCRIBER' | 'GUEST' | (string & {})
export type ReactionCodes = 'ALL' | 'BASIC' | 'NONE'

export interface ChannelMetadata {
  id: string
  name: string | undefined
  description: string | undefined
  /** Kode undangan (bagian dari URL whatsapp.com/channel/<kode>). */
  invite: string | undefined
  subscribers: number | undefined
  verified: boolean
  /** Epoch detik. */
  createdAt: number | undefined
  pictureDirectPath: string | undefined
  state: string | undefined
  role: ChannelRole | undefined
  muted: boolean | undefined
}

export type ChannelOperation =
  | 'create'
  | 'metadata'
  | 'follow'
  | 'unfollow'
  | 'mute'
  | 'unmute'
  | 'delete'
  | 'update'

/**
 * Doc-ID query `w:mex` per operasi. Nilainya berubah mengikuti versi klien
 * WhatsApp Web, jadi HARUS diisi oleh pemakai library.
 */
export type ChannelQueryIds = Partial<Record<ChannelOperation, string>>

/**
 * Doc-ID bawaan, mengikuti `QueryIds` di @whiskeysockets/baileys 7.0.0-rc.9 (Types/Newsletter).
 * WhatsApp mengganti ID ini mengikuti versi klien (mis. `create`, `metadata`, `mute`, `unmute`, `delete`
 * berubah dari nilai Baileys 6.7.x), jadi ID lama menghasilkan "Bad Request". Bila operasi gagal lagi,
 * ambil ID terbaru dan berikan lewat `channelQueryIds` (nilai Anda selalu menimpa bawaan).
 */
export const DEFAULT_CHANNEL_QUERY_IDS: Readonly<ChannelQueryIds> = Object.freeze({
  create: '8823471724422422',
  metadata: '6563316087068696',
  follow: '7871414976211147',
  unfollow: '7238632346214362',
  mute: '29766401636284406',
  unmute: '9864994326891137',
  delete: '30062808666639665',
  update: '24250201037901610',
})

/** Hasil pengecekan saluran dari tautan/kode (`ChannelManager.info`). */
export interface ChannelInfo extends ChannelMetadata {
  /** URL kanonis saluran (`https://whatsapp.com/channel/<kode>`), bila kode undangan diketahui. */
  url: string | undefined
  /** URL foto saluran (CDN WhatsApp), bila ada. */
  pictureUrl: string | undefined
}

export interface ChannelMessage {
  /** ID pesan di server channel. */
  serverId: string
  /** ID pesan sisi-klien (bila ada). */
  id: string | undefined
  channelJid: string
  timestamp: number | undefined
  message: Record<string, unknown> | undefined
  views: number | undefined
  reactions: Array<{ code: string; count: number }>
}
