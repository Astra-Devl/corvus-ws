import { ChannelError, MediaError, MessageError } from './core/errors.js'
import { channelUrl } from './channels/channel-url.js'
import type { ChannelInfo, ReactionCodes } from './channels/channel-types.js'
import type { CorvusClientCore } from './make-socket.js'
import { createLazyProcessor, createSharpProcessor, loadSharp } from './media/media-processor.js'
import type { MediaSource } from './media/media-types.js'
import { ensureAudioInput, prepareAnimatedSticker, validateStickerAudio } from './media/sticker-animated.js'
import { detectMime } from './media/media-types.js'
import { streamAiResponse, type AiStreamOptions, type AiStreamResult, type AiStreamSource } from './messages/ai-stream.js'
import type { InteractiveButton } from './messages/button-types.js'
import type { EventInput, PollInput } from './messages/rare-messages.js'
import { buildRichMessage, type RichMessageInput } from './messages/rich-message.js'
import type { SendOptions } from './messages/send-message.js'
import type { WAMessage } from './messages/message-utils.js'
import type { SockCarouselInput, SockMediaSource, SockSendMessage } from './sock-api.js'

const toSource = (v: SockMediaSource): MediaSource => {
  if (typeof v === 'string') return /^https?:\/\//i.test(v) ? { url: v } : { path: v }
  if (v instanceof Uint8Array) return { buffer: v }
  return v
}

// ---- tipe ----------------------------------------------------------------------------------

export interface StickerAudioInput {
  /** Stiker animasi: WebP animasi, GIF, atau video (Buffer / URL / path / stream). GIF & video dikonversi dengan ffmpeg. */
  sticker: SockMediaSource
  /** Audio pendamping (Buffer / URL / path). Boleh juga video bersuara; format selain OGG Opus dikonversi otomatis (butuh ffmpeg). */
  audio: SockMediaSource
  packName?: string
  publisher?: string
  emojis?: string[]
  /** Kirim sebagai pesan suara (default `true`: gelombang suara + centang diputar). `false` = audio biasa. */
  ptt?: boolean
  /** Durasi maksimum stiker saat konversi dari video/GIF (detik, default 8). */
  maxStickerSeconds?: number
  /** Durasi audio maksimum (detik, default 30; hanya diperiksa untuk OGG Opus). */
  maxAudioSeconds?: number
  /** Jeda antara stiker dan audio (ms, default 400). */
  gapMs?: number
  /** `true` (default): tolak stiker statis. `false`: stiker statis tetap dikirim apa adanya. */
  requireAnimated?: boolean
}

export interface StickerAudioResult {
  sticker: WAMessage
  /** Pesan audio; mengutip stiker sehingga keduanya tampil berpasangan. */
  audio: WAMessage
  animated: boolean
  /** `true` bila stiker dikonversi (mis. MP4/GIF → WebP animasi). */
  converted: boolean
}

export interface CreateChannelOptions {
  description?: string
  /** Foto profil (Buffer / URL / path). JPEG persegi; format lain dikonversi bila `sharp` terpasang. */
  picture?: SockMediaSource
  reactionCodes?: ReactionCodes
}

export interface CreatedChannel extends ChannelInfo {
  /** Foto berhasil dipasang? `false` bila tidak diberikan atau gagal (lihat `pictureError`). */
  pictureUpdated: boolean
  pictureError?: string
}

export interface CtaUrlInput {
  body: string
  /** Teks tombol (maks. 25 karakter). */
  buttonText: string
  url: string
  footer?: string
  title?: string
  /** Gambar header (Buffer / URL / path). */
  image?: SockMediaSource
}

// ---- fasad ------------------------------------------------------------------------------------

/**
 * Helper tingkat-tinggi tambahan di atas `sock.sendMessage` (stiker bersuara, jawaban bergaya Meta AI,
 * Rich Message HTML, saluran, dan pesan interaktif populer).
 */
export function createSockExtras(c: CorvusClientCore, sendMessage: SockSendMessage) {
  const processor = createLazyProcessor()
  const bytesOf = async (src: SockMediaSource): Promise<Buffer> => (src instanceof Uint8Array ? Buffer.from(src) : c.media.readSource(toSource(src)))
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const assertChat = (jid: string, what: string): void => {
    if (!jid) throw new MessageError('"jid" wajib diisi', { code: 'ERR_VALIDATION' })
    if (jid.endsWith('@newsletter')) throw new MessageError(`${what} tidak didukung untuk saluran (@newsletter)`, { code: 'ERR_VALIDATION' })
  }

  /**
   * Kirim stiker animasi + audio sebagai pasangan: stiker lebih dulu, lalu pesan suara yang mengutip stiker itu.
   *
   * BATASAN: skema protobuf bawaan (`StickerMessage`) tidak memiliki field audio, dan tidak ada field
   * semacam itu yang bisa diverifikasi, jadi "stiker bersuara" dalam SATU pesan tidak dibuat di sini.
   *
   * ```ts
   * await sock.sendStickerAudio(jid, { sticker: './kucing.mp4', audio: './meong.ogg', packName: 'Astra' })
   * ```
   */
  async function sendStickerAudio(jid: string, input: StickerAudioInput, options: SendOptions = {}): Promise<StickerAudioResult> {
    assertChat(jid, 'sendStickerAudio')
    if (!input?.sticker || !input?.audio) throw new MessageError('"sticker" dan "audio" wajib diisi', { code: 'ERR_VALIDATION' })

    // 1) siapkan & validasi keduanya SEBELUM mengirim apa pun (gagal cepat, tidak ada kiriman setengah jadi)
    const stickerBytes = await bytesOf(input.sticker)
    // audio boleh berupa video (mis. MP4 bersuara): suaranya diekstrak lebih dulu
    const audioBytes = await ensureAudioInput(await bytesOf(input.audio), { maxSeconds: input.maxAudioSeconds ?? 30 })
    validateStickerAudio(audioBytes, input.maxAudioSeconds ?? 30)

    let webp: Buffer = stickerBytes
    let animated = false
    let converted = false
    try {
      const prepared = await prepareAnimatedSticker(stickerBytes, { processor, ...(input.maxStickerSeconds !== undefined && { maxSeconds: input.maxStickerSeconds }) })
      webp = prepared.data
      animated = prepared.isAnimated
      converted = prepared.converted
    } catch (error) {
      const staticWebp = detectMime(stickerBytes) === 'image/webp' && (error as { code?: string }).code === 'ERR_VALIDATION'
      if (input.requireAnimated === false && staticWebp) animated = false
      else throw error
    }

    const meta = { ...(input.packName !== undefined && { packName: input.packName }), ...(input.publisher !== undefined && { publisher: input.publisher }), ...(input.emojis && { emojis: input.emojis }) }
    const stickerContent = await c.media.prepare('sticker', { buffer: webp }, { sticker: meta })
    const audioContent = await c.media.prepare(input.ptt === false ? 'audio' : 'ptt', { buffer: audioBytes })

    // 2) kirim: stiker, lalu audio yang mengutip stiker
    const sticker = (await c.messages.send(jid, { raw: stickerContent }, options)).message!
    await sleep(input.gapMs ?? 400)
    const audio = (await c.messages.send(jid, { raw: audioContent }, { ...options, quoted: sticker })).message!
    return { sticker, audio, animated, converted }
  }

  /**
   * Jawaban bergaya Meta AI: pesan awal ("berpikir") lalu diedit bertahap hingga teks lengkap.
   * `source` = string, atau stream (mis. token LLM) berisi potongan teks.
   *
   * ```ts
   * await sock.sendAiResponse(jid, 'Halo! Ini jawabannya…', { quoted: m })
   * await sock.sendAiResponse(jid, llmStream, { thinkingText: '🤖 Berpikir…', aiLabel: true })
   * ```
   */
  function sendAiResponse(jid: string, source: AiStreamSource, options: AiStreamOptions = {}): Promise<AiStreamResult> {
    assertChat(jid, 'sendAiResponse')
    return streamAiResponse(
      {
        send: async (to, text, o) => (await c.messages.send(to, { text, ...(o.mentions && { mentions: o.mentions }) }, { ...(o.quoted && { quoted: o.quoted }), ...(o.additionalNodes && { additionalNodes: o.additionalNodes }) })).message!,
        edit: (to, key, text) => c.messages.edit(to, key, text),
        presence: (state, to) => c.sendPresenceUpdate(state, to),
        onWarn: (error, info) => c.config.logger.warn({ err: error, stage: info.stage }, 'ai stream step failed'),
      },
      jid,
      source,
      options,
    )
  }

  /**
   * Kirim Rich Message dari HTML dasar (`<b> <i> <s> <code> <pre> <a> <ul>/<ol>/<li> <br> ...`).
   * Tanpa tombol → teks berformat WhatsApp; dengan `buttons`/`linkButtons` → pesan interaktif.
   *
   * ```ts
   * await sock.sendRichMessage(jid, { html: '<b>Promo</b><br><ul><li>Diskon 50%</li></ul><a href="https://astra.id">Beli</a>', linkButtons: true })
   * ```
   */
  async function sendRichMessage(jid: string, input: RichMessageInput, options: SendOptions = {}): Promise<WAMessage> {
    assertChat(jid, 'sendRichMessage')
    return (await c.messages.send(jid, buildRichMessage(input), options)).message!
  }

  /** Cek saluran dari tautan/kode: ID (`...@newsletter`), nama, deskripsi, jumlah pengikut. */
  const getChannelInfo = (urlOrCode: string): Promise<ChannelInfo> => c.channels.info(urlOrCode)

  /**
   * Buat saluran baru. Mengembalikan data saluran + ID-nya (`id` = `...@newsletter`).
   * Foto dipasang sebagai langkah terpisah dan hasilnya dilaporkan di `pictureUpdated`.
   */
  async function createChannel(name: string, options: CreateChannelOptions = {}): Promise<CreatedChannel> {
    if (!name?.trim()) throw new ChannelError('Nama saluran tidak boleh kosong', { code: 'ERR_VALIDATION' })

    let picture: Uint8Array | undefined
    if (options.picture) {
      // siapkan foto dulu: gagal di sini tidak meninggalkan saluran tanpa foto yang tak disengaja
      const raw = await bytesOf(options.picture)
      const sharp = await loadSharp()
      if (sharp) {
        try {
          picture = await createSharpProcessor(sharp).resizeImage!(raw, { width: 640, height: 640, fit: 'cover', format: 'jpeg', quality: 80 })
        } catch (cause) {
          throw new MediaError('Foto saluran tidak valid atau formatnya tidak didukung', { code: 'ERR_VALIDATION', cause })
        }
      }
      else if (detectMime(raw) === 'image/jpeg') picture = raw
      else throw new MediaError('Foto saluran harus JPEG, atau pasang `sharp` agar dikonversi otomatis', { code: 'ERR_MEDIA_UNSUPPORTED' })
    }

    const meta = await c.channels.create(name.trim(), options.description, options.reactionCodes ?? 'ALL')
    if (!meta?.id) throw new ChannelError('Server tidak mengembalikan data saluran yang dibuat', { code: 'ERR_CHANNEL' })

    let pictureUpdated = false
    let pictureError: string | undefined
    if (picture) {
      try {
        await c.channels.updatePicture(meta.id, picture)
        pictureUpdated = true
      } catch (error) {
        pictureError = error instanceof Error ? error.message : String(error)
      }
    }
    return {
      ...meta,
      url: meta.invite ? channelUrl(meta.invite) : undefined,
      pictureUrl: meta.pictureDirectPath ? `https://pps.whatsapp.net${meta.pictureDirectPath}` : undefined,
      pictureUpdated,
      ...(pictureError && { pictureError }),
    }
  }

  /** Kirim polling. `selectableCount: 1` = pilih satu, `0` = bebas. */
  const sendPoll = async (jid: string, name: string, values: string[], options: SendOptions & { selectableCount?: number } = {}): Promise<WAMessage> => {
    if (!name?.trim() || !Array.isArray(values) || values.length < 2) throw new MessageError('Polling butuh nama dan minimal 2 pilihan', { code: 'ERR_VALIDATION' })
    if (new Set(values).size !== values.length) throw new MessageError('Pilihan polling tidak boleh ganda', { code: 'ERR_VALIDATION' })
    const { selectableCount, ...rest } = options
    const poll: PollInput = { name, values, ...(selectableCount !== undefined && { selectableCount }) }
    return sendMessage(jid, { poll }, rest)
  }

  /** Kirim undangan acara (event message). */
  const sendEvent = (jid: string, event: EventInput, options: SendOptions = {}): Promise<WAMessage> => sendMessage(jid, { event }, options)

  /** Kirim carousel kartu geser (gambar + tombol per kartu). */
  const sendCarousel = (jid: string, carousel: SockCarouselInput, options: SendOptions = {}): Promise<WAMessage> => sendMessage(jid, { carousel }, options)

  /** Pesan dengan satu tombol tautan (CTA URL), opsional gambar header. */
  async function sendCtaUrl(jid: string, input: CtaUrlInput, options: SendOptions = {}): Promise<WAMessage> {
    if (!/^https?:\/\//i.test(input?.url ?? '')) throw new MessageError('"url" harus diawali http:// atau https://', { code: 'ERR_VALIDATION' })
    if (!input.buttonText?.trim()) throw new MessageError('"buttonText" wajib diisi', { code: 'ERR_VALIDATION' })
    const buttons: InteractiveButton[] = [{ type: 'url', text: input.buttonText.slice(0, 25), url: input.url }]
    return sendMessage(jid, {
      interactive: {
        body: input.body,
        buttons,
        ...(input.footer !== undefined && { footer: input.footer }),
        header: { ...(input.title !== undefined && { title: input.title }), ...(input.image && { image: input.image }) },
      },
    }, options)
  }

  return { sendStickerAudio, sendAiResponse, sendRichMessage, getChannelInfo, createChannel, sendPoll, sendEvent, sendCarousel, sendCtaUrl }
}

export type SockExtras = ReturnType<typeof createSockExtras>
