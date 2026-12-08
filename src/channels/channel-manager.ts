import { ChannelError } from '../core/errors.js'
import type { BinaryNode } from '../protocol/protocol-types.js'
import { getChild, getContentString } from '../protocol/binary-node.js'
import { S_WHATSAPP_NET } from '../protocol/stanza-builder.js'
import type { MessageCodec } from '../messages/message-parser.js'
import type { MessageContent } from '../messages/message-utils.js'
import {
  assertChannelJid,
  buildChannelMessage,
  buildChannelMessagesQuery,
  buildChannelReaction,
  buildLiveUpdates,
  parseChannelMessages,
} from './channel-messages.js'
import { DEFAULT_CHANNEL_QUERY_IDS, type ChannelInfo, type ChannelMessage, type ChannelMetadata, type ChannelOperation, type ChannelQueryIds, type ReactionCodes } from './channel-types.js'
import { channelUrl, parseChannelUrl } from './channel-url.js'

export interface MexResult {
  data?: Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  errors?: Array<{ message?: string; extensions?: { error_code?: number } }>
}

/** Query GraphQL-over-IQ (`w:mex`). */
export function buildMexQuery(queryId: string, variables: Record<string, unknown>, id: string): BinaryNode {
  return {
    tag: 'iq',
    attrs: { id, type: 'get', to: S_WHATSAPP_NET, xmlns: 'w:mex' },
    content: [{ tag: 'query', attrs: { query_id: queryId }, content: Buffer.from(JSON.stringify({ variables }), 'utf8') }],
  }
}

export function parseMexResult(result: BinaryNode): MexResult {
  const text = getContentString(getChild(result, 'result'))
  if (!text) throw new ChannelError('Empty mex response')
  let parsed: MexResult
  try {
    parsed = JSON.parse(text) as MexResult
  } catch (cause) {
    throw new ChannelError('Invalid mex response', { cause })
  }
  const first = parsed.errors?.[0]
  if (first) {
    throw new ChannelError(first.message ?? 'mex query failed', { statusCode: first.extensions?.error_code ?? 400, data: { errors: parsed.errors } })
  }
  return parsed
}

/**
 * Ekstrak metadata channel dari respons mex secara longgar (nama field mengikuti
 * respons GraphQL WhatsApp dan bisa berubah).
 */
export function extractChannelMetadata(node: Record<string, any> | undefined): ChannelMetadata | undefined { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!node?.id) return undefined
  const thread = node.thread_metadata ?? {}
  const viewer = node.viewer_metadata ?? {}
  const created = Number(thread.creation_time)
  const subscribers = Number(thread.subscribers_count)
  return {
    id: node.id,
    name: thread.name?.text,
    description: thread.description?.text,
    invite: thread.invite,
    subscribers: Number.isFinite(subscribers) ? subscribers : undefined,
    verified: thread.verification === 'VERIFIED',
    createdAt: Number.isFinite(created) ? created : undefined,
    pictureDirectPath: thread.picture?.direct_path,
    state: node.state?.type,
    role: viewer.role,
    muted: viewer.mute === undefined ? undefined : viewer.mute === 'ON',
  }
}

export interface ChannelManagerOptions {
  query: (node: BinaryNode, timeoutMs?: number) => Promise<BinaryNode>
  sendNode: (node: BinaryNode) => Promise<void>
  generateTag: () => string
  codec: MessageCodec
  /** Doc-ID `w:mex` per operasi; menimpa `DEFAULT_CHANNEL_QUERY_IDS`. */
  queryIds?: ChannelQueryIds
}

export class ChannelManager {
  readonly #opts: ChannelManagerOptions

  constructor(options: ChannelManagerOptions) {
    this.#opts = options
  }

  async #mex(operation: ChannelOperation, variables: Record<string, unknown>): Promise<MexResult> {
    const queryId = this.#opts.queryIds?.[operation] ?? DEFAULT_CHANNEL_QUERY_IDS[operation]
    if (!queryId) {
      throw new ChannelError(`Channel operation "${operation}" needs a query id (queryIds.${operation})`, { code: 'ERR_NOT_CONFIGURED' })
    }
    try {
      return parseMexResult(await this.#opts.query(buildMexQuery(queryId, variables, this.#opts.generateTag())))
    } catch (cause) {
      if (cause instanceof ChannelError && cause.data && (cause.data as { operation?: string }).operation) throw cause
      const message = cause instanceof Error ? cause.message : String(cause)
      throw new ChannelError(`Channel "${operation}" gagal: ${message}`, {
        cause,
        code: (cause as { code?: string })?.code ?? 'ERR_CHANNEL',
        statusCode: (cause as { statusCode?: number })?.statusCode ?? 400,
        data: { operation, queryId, userOverride: Boolean(this.#opts.queryIds?.[operation]) },
      })
    }
  }

  /** Kegagalan koneksi tidak boleh memicu percobaan bentuk permintaan lain. */
  static #isConnectionFailure(error: unknown): boolean {
    return /closed|timed?\s?out|timeout|not connected|ECONN|ENOTFOUND/i.test(error instanceof Error ? error.message : String(error))
  }

  /** Coba beberapa bentuk `variables` berurutan; berhenti pada yang pertama diterima server. */
  async #mexFirst(operation: ChannelOperation, shapes: Array<Record<string, unknown>>): Promise<MexResult> {
    const failures: string[] = []
    for (const variables of shapes) {
      try {
        return await this.#mex(operation, variables)
      } catch (error) {
        if (ChannelManager.#isConnectionFailure(error)) throw error
        failures.push(error instanceof Error ? error.message : String(error))
      }
    }
    const last = failures.at(-1) ?? 'tidak diketahui'
    throw new ChannelError(`Channel "${operation}" ditolak server pada ${shapes.length} bentuk permintaan. Terakhir: ${last}. Kemungkinan Doc-ID kedaluwarsa: isi \`channelQueryIds.${operation}\` dengan ID terbaru.`, {
      code: 'ERR_CHANNEL',
      statusCode: 400,
      data: { operation, attempts: failures },
    })
  }

  async create(name: string, description?: string, reactionCodes: ReactionCodes = 'ALL'): Promise<ChannelMetadata | undefined> {
    if (!name.trim()) throw new ChannelError('Channel name must not be empty')
    const base = { name: name.trim(), description: description ?? null }
    // Bentuk `variables` berbeda antar-versi klien WhatsApp Web: coba yang terbaru dulu, lalu yang lama.
    const res = await this.#mexFirst('create', [
      { input: base },
      { input: { ...base, picture: null, settings: null } },
      { newsletter_input: { ...base, picture: null, settings: null } },
      { newsletter_input: { ...base, picture: null, settings: { reaction_codes: { value: reactionCodes } } } },
    ])
    return extractChannelMetadata(Object.values(res.data ?? {})[0] as Record<string, unknown> | undefined)
  }

  /** `key` = JID channel atau kode undangan. */
  async metadata(type: 'jid' | 'invite', key: string): Promise<ChannelMetadata | undefined> {
    if (type === 'jid') assertChannelJid(key)
    const res = await this.#mex('metadata', {
      fetch_creation_time: true,
      fetch_full_image: true,
      fetch_viewer_metadata: true,
      input: { key, type: type.toUpperCase(), view_role: 'GUEST' },
    })
    return extractChannelMetadata(Object.values(res.data ?? {})[0] as Record<string, unknown> | undefined)
  }

  /**
   * Cek saluran dari tautan (`https://whatsapp.com/channel/<kode>`) atau kode undangan:
   * mengembalikan ID saluran (`...@newsletter`), nama, deskripsi, jumlah pengikut, dst.
   * Melempar `ChannelError` bila saluran tidak ditemukan.
   */
  async info(urlOrCode: string): Promise<ChannelInfo> {
    const { code } = parseChannelUrl(urlOrCode)
    const meta = await this.metadata('invite', code)
    if (!meta?.id) throw new ChannelError('Saluran tidak ditemukan untuk URL/kode tersebut', { code: 'ERR_CHANNEL_NOT_FOUND', statusCode: 404, data: { code } })
    const invite = meta.invite ?? code
    return {
      ...meta,
      invite,
      url: channelUrl(invite),
      pictureUrl: meta.pictureDirectPath ? `https://pps.whatsapp.net${meta.pictureDirectPath}` : undefined,
    }
  }

  /**
   * Ganti foto saluran. `image` harus JPEG persegi (disarankan 640×640); `sock.newsletterCreate`
   * menyiapkannya otomatis bila `sharp` tersedia.
   */
  async updatePicture(jid: string, image: Uint8Array): Promise<void> {
    assertChannelJid(jid)
    if (!image?.length) throw new ChannelError('Gambar saluran kosong', { code: 'ERR_VALIDATION' })
    const picture = Buffer.from(image).toString('base64')
    await this.#mexFirst('update', [
      { newsletter_id: jid, updates: { picture, settings: null } },
      { newsletter_id: jid, updates: { picture } },
    ])
  }

  /** Hapus foto saluran. */
  async removePicture(jid: string): Promise<void> {
    assertChannelJid(jid)
    await this.#mexFirst('update', [{ newsletter_id: jid, updates: { picture: '', settings: null } }])
  }

  async follow(jid: string): Promise<void> {
    assertChannelJid(jid)
    await this.#mex('follow', { newsletter_id: jid })
  }
  async unfollow(jid: string): Promise<void> {
    assertChannelJid(jid)
    await this.#mex('unfollow', { newsletter_id: jid })
  }
  async mute(jid: string): Promise<void> {
    assertChannelJid(jid)
    await this.#mex('mute', { newsletter_id: jid })
  }
  async unmute(jid: string): Promise<void> {
    assertChannelJid(jid)
    await this.#mex('unmute', { newsletter_id: jid })
  }
  async delete(jid: string): Promise<void> {
    assertChannelJid(jid)
    await this.#mex('delete', { newsletter_id: jid })
  }
  async updateName(jid: string, name: string): Promise<void> {
    assertChannelJid(jid)
    await this.#mex('update', { newsletter_id: jid, updates: { name, settings: null } })
  }
  async updateDescription(jid: string, description: string): Promise<void> {
    assertChannelJid(jid)
    await this.#mex('update', { newsletter_id: jid, updates: { description, settings: null } })
  }

  /** Kirim pesan ke channel (hanya admin/pemilik). */
  async send(jid: string, content: MessageContent, id?: string): Promise<string> {
    const node = buildChannelMessage(jid, content, this.#opts.codec, id)
    await this.#opts.sendNode(node)
    return node.attrs.id!
  }

  async react(jid: string, serverId: string, code?: string): Promise<void> {
    await this.#opts.sendNode(buildChannelReaction(jid, serverId, code))
  }

  async fetchMessages(type: 'jid' | 'invite', key: string, count: number, after?: number): Promise<ChannelMessage[]> {
    const result = await this.#opts.query(buildChannelMessagesQuery(type, key, count, after !== undefined ? { after } : {}))
    return parseChannelMessages(result, type === 'jid' ? key : '', this.#opts.codec)
  }

  /** Mulai pembaruan langsung; mengembalikan durasi (detik) hingga perlu diperbarui lagi. */
  async subscribeLiveUpdates(jid: string): Promise<number | undefined> {
    const result = await this.#opts.query(buildLiveUpdates(jid))
    const duration = Number(getChild(result, 'live_updates')?.attrs.duration)
    return Number.isFinite(duration) ? duration : undefined
  }
}
