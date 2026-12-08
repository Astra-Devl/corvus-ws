import { createHash } from 'node:crypto'
import { ChannelError, MediaError, MessageError } from './core/errors.js'
import { channelUrl } from './channels/channel-url.js'
import type { ChannelInfo, ReactionCodes } from './channels/channel-types.js'
import type { CorvusClientCore } from './make-socket.js'
import { createLazyProcessor, createSharpProcessor, loadSharp } from './media/media-processor.js'
import type { MediaSource } from './media/media-types.js'
import { ensureAudioInput, prepareAnimatedSticker, validateStickerAudio } from './media/sticker-animated.js'
import { AIRichBuilder, decodeAIRich, readRichMessage, type AIRichBuildOptions, type AIRichOptions, type DecodedAIRich, type RichMessageSummary } from './messages/ai-rich/index.js'
import { convertVideoToSoundSticker, downloadVideoForSoundSticker, type SoundStickerConvertOptions, type SoundStickerDownloadOptions } from './media/sound-sticker.js'
import { detectMime } from './media/media-types.js'
import { streamAiResponse, type AiStreamOptions, type AiStreamResult, type AiStreamSource } from './messages/ai-stream.js'
import type { InteractiveButton } from './messages/button-types.js'
import type { EventInput, PollInput } from './messages/rare-messages.js'
import { buildRichMessage, type RichMessageInput } from './messages/rich-message.js'
import type { SendOptions } from './messages/send-message.js'
import type { MessageContent, WAMessage } from './messages/message-utils.js'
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
  /** Audio pendamping (Buffer / URL / path), maks. 10 dtk. Boleh juga video bersuara; format selain OGG Opus dikonversi otomatis (butuh ffmpeg). */
  audio: SockMediaSource
  packName?: string
  publisher?: string
  emojis?: string[]
  /** Kirim sebagai pesan suara (default `true`: gelombang suara + centang diputar). `false` = audio biasa. */
  ptt?: boolean
  /** Durasi maksimum stiker saat konversi dari video/GIF (detik, default 8). */
  maxStickerSeconds?: number
  /** Durasi audio maksimum (detik, default 10 — batas sound sticker; hanya diperiksa untuk OGG Opus, video dipotong). */
  maxAudioSeconds?: number
  /**
   * Bentuk pesan native. `compat` (default): field 24 tidak diisi, mengikuti implementasi yang dilaporkan berhasil
   * di Android & iOS (Evolution API). `strict`: field 24 = 0 seperti dump pesan asli. Coba `strict` bila `compat`
   * tidak memutar suara (dan sebaliknya).
   */
  variant?: 'compat' | 'strict'
  /** Unduh balik audio yang baru diunggah & cocokkan hash-nya sebelum mengirim (default `true`). */
  verify?: boolean
  /** `true`: kirim cara lama (stiker biasa + pesan suara terpisah) alih-alih sound sticker native. */
  separate?: boolean
  /** Jeda antara stiker dan audio pada mode `separate` (ms, default 400). */
  gapMs?: number
  /** `true` (default): tolak stiker statis. `false`: stiker statis tetap dikirim apa adanya. */
  requireAnimated?: boolean
}

export interface StickerAudioResult {
  /** Pesan stiker. Pada mode native, `sticker` dan `audio` menunjuk pesan yang sama. */
  sticker: WAMessage
  /** Pesan audio (hanya terpisah pada mode `separate`; mengutip stiker). */
  audio: WAMessage
  /** `true` = satu pesan sound sticker native. */
  native: boolean
  /** Audio terbukti bisa diunduh & didekripsi dari server WhatsApp (hash cocok). `undefined` bila `verify: false`. */
  audioVerified?: boolean
  animated: boolean
  /** `true` bila stiker dikonversi (mis. MP4/GIF → WebP animasi). */
  converted: boolean
}

export interface VideoSoundStickerInput extends SoundStickerConvertOptions {
  /** Unduh balik audio yang baru diunggah & cocokkan hash-nya sebelum mengirim (default `true`). */
  verify?: boolean
  /** Bentuk pesan native (lihat `StickerAudioInput.variant`). */
  variant?: 'compat' | 'strict'
}

export interface VideoSoundStickerResult {
  message: WAMessage
  seconds: number
  peakDb: number
  audioVerified?: boolean
}

export interface SendAIRichOptions extends AIRichBuildOptions {
  /**
   * Setelah terkirim, kirim edit berisi konten yang sama (default `true`). Klien memakai ini agar isi rich
   * dimuat penuh; matikan bila tidak perlu.
   */
  bypassDownload?: boolean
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
   * Kirim **sound sticker**: SATU pesan stiker animasi yang memutar audio saat diketuk (klip diulang 3x,
   * bisu secara bawaan, ikon speaker kecil di stiker). Klien WhatsApp lama hanya menampilkan stiker animasi biasa.
   *
   * Format kawat (hasil reverse-engineering komunitas dari pesan asli, Nov 2026; bukan dokumen resmi):
   * `Message.audioStickerMessage(134) > Message > stickerMessage` dengan `stickerMessage.audioMessage(26)`
   * berisi audio OGG/Opus yang diunggah terpisah. Audio dibatasi ≤ 10 dtk.
   *
   * Opsi `separate: true` mengirim cara lama: stiker biasa lalu pesan suara yang mengutipnya.
   *
   * ```ts
   * await sock.sendStickerAudio(jid, { sticker: './kucing.mp4', audio: './meong.ogg', packName: 'Astra' })
   * await sock.sendStickerAudio(jid, { sticker: video, audio: video })   // video bersuara dipakai untuk keduanya
   * ```
   */
  async function sendStickerAudio(jid: string, input: StickerAudioInput, options: SendOptions = {}): Promise<StickerAudioResult> {
    assertChat(jid, 'sendStickerAudio')
    if (!input?.sticker || !input?.audio) throw new MessageError('"sticker" dan "audio" wajib diisi', { code: 'ERR_VALIDATION' })
    const maxAudio = input.maxAudioSeconds ?? 10

    // 1) siapkan & validasi keduanya SEBELUM mengirim apa pun (gagal cepat, tidak ada kiriman setengah jadi)
    const stickerBytes = await bytesOf(input.sticker)
    // audio boleh berupa video (mis. MP4 bersuara): suaranya diekstrak lebih dulu
    const audioBytes = await ensureAudioInput(await bytesOf(input.audio), { maxSeconds: maxAudio })
    validateStickerAudio(audioBytes, maxAudio)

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
    // 'ptt' memastikan audio berupa OGG/Opus (dikonversi bila perlu); penanda ptt & waveform dibuang di bawah
    const audioContent = await c.media.prepare('ptt', { buffer: audioBytes })

    if (input.separate) {
      const sticker = (await c.messages.send(jid, { raw: stickerContent }, options)).message!
      await sleep(input.gapMs ?? 400)
      const audio = (await c.messages.send(jid, { raw: audioContent }, { ...options, quoted: sticker })).message!
      return { sticker, audio, animated, converted, native: false }
    }

    const native = await sendNativeSoundSticker(jid, stickerContent, audioContent, { ptt: input.ptt === true, ...(input.variant && { variant: input.variant }), ...(input.verify !== undefined && { verify: input.verify }) }, options)
    return { sticker: native.message, audio: native.message, animated, converted, native: true, ...(native.audioVerified !== undefined && { audioVerified: native.audioVerified }) }
  }

  /**
   * Bagian bersama pengiriman sound sticker native: siapkan `audioMessage`, verifikasi unggahan, lalu kirim
   * `audioStickerMessage(134) > Message > stickerMessage(+audioMessage 26)` sebagai SATU pesan.
   */
  async function sendNativeSoundSticker(
    jid: string,
    stickerContent: Record<string, unknown>,
    audioContent: Record<string, unknown>,
    opts: { ptt?: boolean; variant?: 'compat' | 'strict'; verify?: boolean; seconds?: number },
    options: SendOptions,
  ): Promise<{ message: WAMessage; audioVerified?: boolean; seconds: number }> {
    const audioMessage: Record<string, unknown> = { ...(audioContent.audioMessage as Record<string, unknown>) }
    if (opts.ptt !== true) for (const key of ['ptt', 'waveform']) delete audioMessage[key] // sound sticker asli: tanpa ptt/waveform
    delete audioMessage.contextInfo
    // durasi 0 detik (klip < 1 dtk dibulatkan ke bawah) membuat klien menganggap audio kosong
    audioMessage.seconds = opts.seconds ?? Math.max(1, Math.round(Number(audioMessage.seconds ?? 1)))

    let audioVerified: boolean | undefined
    if (opts.verify !== false) {
      // bukti bahwa unggahan + enkripsi benar: unduh balik dari CDN, dekripsi, bandingkan SHA-256 plaintext
      const back = await c.media.downloadToBuffer({ audioMessage } as never).catch((error: unknown) => {
        throw new MediaError(`Audio yang diunggah tidak bisa diunduh balik dari server WhatsApp: ${error instanceof Error ? error.message : String(error)}`, { code: 'ERR_MEDIA', cause: error })
      })
      const expected = audioMessage.fileSha256 as Uint8Array | undefined
      if (expected && !createHash('sha256').update(back).digest().equals(Buffer.from(expected))) {
        throw new MediaError('Audio yang diunggah rusak: hash hasil unduhan tidak cocok dengan fileSha256', { code: 'ERR_MEDIA' })
      }
      audioVerified = true
    }

    const stickerMessage = { ...(stickerContent.stickerMessage as Record<string, unknown>), ...(opts.variant === 'strict' && { premium: 0 }), audioMessage }
    const message = (await c.messages.send(jid, { raw: { audioStickerMessage: { message: { stickerMessage } } } }, options)).message!
    c.config.logger.debug({ jid, variant: opts.variant ?? 'compat', seconds: audioMessage.seconds, mimetype: audioMessage.mimetype, fileLength: audioMessage.fileLength, audioVerified }, 'sound sticker sent')
    return { message, seconds: audioMessage.seconds as number, ...(audioVerified !== undefined && { audioVerified }) }
  }

  /**
   * Kirim **sound sticker dari satu video** (port helper `whatsbibz`): video diubah jadi WebP animasi (≤ 5 dtk)
   * + klip OGG/Opus (hingga 600 dtk, mulai dari titik yang sama), lalu dikirim sebagai SATU pesan.
   * Menolak video tanpa suara / hening. Butuh ffmpeg (`libwebp_anim`, `libopus`).
   *
   * ```ts
   * const video = await sock.downloadVideoForSoundSticker(m)          // video yang dibalas
   * await sock.sendVideoAsSoundSticker(jid, video, { quoted: m, maxAudioSeconds: 10 })
   * ```
   * Panjang audio > 10 dtk bersifat eksperimental: penerima bisa menolak/memotongnya.
   */
  async function sendVideoAsSoundSticker(jid: string, video: SockMediaSource, input: VideoSoundStickerInput = {}, options: SendOptions = {}): Promise<VideoSoundStickerResult> {
    assertChat(jid, 'sendVideoAsSoundSticker')
    const { verify, variant, ...convertOptions } = input
    const converted = await convertVideoToSoundSticker(await bytesOf(video), convertOptions)
    const stickerContent = await c.media.prepare('sticker', { buffer: converted.sticker })
    const audioContent = await c.media.prepare('ptt', { buffer: converted.audio })
    const native = await sendNativeSoundSticker(jid, stickerContent, audioContent, { seconds: converted.seconds, ...(variant && { variant }), ...(verify !== undefined && { verify }) }, options)
    return { message: native.message, seconds: native.seconds, peakDb: converted.peakDb, ...(native.audioVerified !== undefined && { audioVerified: native.audioVerified }) }
  }

  /** Unduh video yang dibalas/dikirim langsung untuk sound sticker (tanpa redirect, hash diverifikasi). */
  const downloadVideoForSticker = (message: WAMessage, options: SoundStickerDownloadOptions = {}): Promise<Buffer> =>
    downloadVideoForSoundSticker(message, options)

  /** Buat builder AI Rich yang sudah tahu cara mengunggah gambar (Buffer/path) lewat koneksi ini. */
  function createAIRich(options: AIRichOptions = {}): AIRichBuilder {
    return new AIRichBuilder({
      ...options,
      resolveMedia:
        options.resolveMedia ??
        (async (source, kind) => {
          const prepared = (await c.media.prepare(kind, typeof source === 'string' ? { url: source } : { buffer: source }, { newsletter: true })) as Record<string, any>
          return (prepared.imageMessage ?? prepared.videoMessage)?.url as string | undefined
        }),
    })
  }

  /**
   * Kirim respons AI Rich (teks/kode/tabel/peta/gambar/reels/saran). Tampil bergantung pada versi WhatsApp penerima.
   * Pesan tampil sebagai diteruskan dari Meta AI kecuali `forwarded: false`; jangan dipakai untuk menyamar.
   *
   * ```ts
   * const rich = sock.createAIRich().setTitle('Laporan').addText('**Halo** [docs](https://example.com)').addCode('ts', 'const a = 1').addTable([['Nama', 'Skor'], ['Ana', '90']])
   * await sock.sendAIRich(jid, rich, { quoted: m })
   * ```
   */
  async function sendAIRich(jid: string, builder: AIRichBuilder, input: SendAIRichOptions = {}, options: SendOptions = {}): Promise<WAMessage> {
    assertChat(jid, 'sendAIRich')
    const { bypassDownload = true, ...buildOptions } = input
    const content = await builder.build(buildOptions)
    const sent = (await c.messages.send(jid, { raw: content }, options)).message
    if (bypassDownload && sent.key?.id) {
      const edit = await builder.buildEdit(sent.key, { ...buildOptions, content })
      await c.messages.send(jid, { raw: edit }, {}).catch((error: unknown) => c.config.logger.warn({ error }, 'sendAIRich: edit bypassDownload gagal'))
    }
    return sent
  }

  /** Edit respons AI Rich yang sudah terkirim (builder boleh hasil `loadFrom`). */
  async function editAIRich(jid: string, key: { remoteJid?: string | null; id?: string | null }, builder: AIRichBuilder, input: AIRichBuildOptions = {}): Promise<WAMessage> {
    assertChat(jid, 'editAIRich')
    return (await c.messages.send(jid, { raw: await builder.buildEdit(key, input) }, {})).message
  }

  const decodeAIRichMessage = (message: WAMessage | MessageContent): DecodedAIRich | null => decodeAIRich(message as never)
  const readRich = (message: WAMessage | MessageContent): RichMessageSummary | null => readRichMessage(message as never)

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

  /** Foto saluran: JPEG persegi 640×640 (sharp bila ada; tanpa sharp hanya JPEG yang diterima). */
  async function preparePicture(source: SockMediaSource): Promise<Uint8Array> {
    const raw = await bytesOf(source)
    const sharp = await loadSharp()
    if (sharp) {
      try {
        return await createSharpProcessor(sharp).resizeImage!(raw, { width: 640, height: 640, fit: 'cover', format: 'jpeg', quality: 80 })
      } catch (cause) {
        throw new MediaError('Foto saluran tidak valid atau formatnya tidak didukung', { code: 'ERR_VALIDATION', cause })
      }
    }
    if (detectMime(raw) === 'image/jpeg') return raw
    throw new MediaError('Foto saluran harus JPEG, atau pasang `sharp` agar dikonversi otomatis', { code: 'ERR_MEDIA_UNSUPPORTED' })
  }

  /** Cek saluran dari tautan/kode: ID (`...@newsletter`), nama, deskripsi, jumlah pengikut. */
  const getChannelInfo = (urlOrCode: string): Promise<ChannelInfo> => c.channels.info(urlOrCode)

  /**
   * Buat saluran baru. Mengembalikan data saluran + ID-nya (`id` = `...@newsletter`).
   * Foto dipasang sebagai langkah terpisah dan hasilnya dilaporkan di `pictureUpdated`.
   */
  async function createChannel(name: string, options: CreateChannelOptions = {}): Promise<CreatedChannel> {
    if (!name?.trim()) throw new ChannelError('Nama saluran tidak boleh kosong', { code: 'ERR_VALIDATION' })

    // siapkan foto dulu: gagal di sini tidak meninggalkan saluran tanpa foto yang tak disengaja
    const picture = options.picture ? await preparePicture(options.picture) : undefined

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
    // respons `create` sering belum memuat kode undangan/foto: ambil ulang (opsional, kegagalan diabaikan)
    const fresh = await c.channels.metadata('jid', meta.id).catch(() => undefined)
    const full = fresh?.id ? { ...meta, ...Object.fromEntries(Object.entries(fresh).filter(([, v]) => v !== undefined)) } : meta
    return {
      ...full,
      url: full.invite ? channelUrl(full.invite) : undefined,
      pictureUrl: full.pictureDirectPath ? `https://pps.whatsapp.net${full.pictureDirectPath}` : undefined,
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

  /** Ganti foto saluran (Buffer / URL / path; dikonversi ke JPEG 640×640 bila `sharp` ada). */
  async function newsletterUpdatePicture(jid: string, picture: SockMediaSource): Promise<void> {
    await c.channels.updatePicture(jid, await preparePicture(picture))
  }

  return { newsletterUpdatePicture, newsletterRemovePicture: (jid: string) => c.channels.removePicture(jid), newsletterCreate: (name: string, description?: string, reactionCodes?: ReactionCodes, picture?: SockMediaSource) => createChannel(name, { ...(description !== undefined && { description }), ...(reactionCodes && { reactionCodes }), ...(picture && { picture }) }), sendStickerAudio, createAIRich, sendAIRich, editAIRich, decodeAIRich: decodeAIRichMessage, readRichMessage: readRich, sendVideoAsSoundSticker, downloadVideoForSoundSticker: downloadVideoForSticker, convertVideoToSoundSticker, sendAiResponse, sendRichMessage, getChannelInfo, createChannel, sendPoll, sendEvent, sendCarousel, sendCtaUrl }
}

export type SockExtras = ReturnType<typeof createSockExtras>
