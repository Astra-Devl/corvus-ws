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
 * Doc-ID bawaan (nilai yang lazim dipakai klien WhatsApp Web/Baileys). TIDAK dijamin masih berlaku:
 * WhatsApp mengganti ID ini mengikuti versi klien. Bila operasi gagal dengan "query not found" atau
 * sejenisnya, ambil ID terbaru dari WhatsApp Web dan berikan lewat opsi `channelQueryIds`
 * (nilai Anda selalu menimpa bawaan).
 */
export const DEFAULT_CHANNEL_QUERY_IDS: Readonly<ChannelQueryIds> = Object.freeze({
  create: '6996806640408138',
  metadata: '6620195908089573',
  follow: '7871414976211147',
  unfollow: '7238632346214362',
  mute: '25151904754424642',
  unmute: '7337137176362961',
  delete: '8316537688363079',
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
