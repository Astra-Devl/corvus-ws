import { spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MediaError } from '../core/errors.js'
import { normalizeMessageContent, type MessageContent, type WAMessage } from '../messages/message-utils.js'
import { downloadMedia, type DownloadableMedia } from './media-download.js'
import { resolveFfmpegPath } from './media-processor.js'
import { addStickerExif, STICKER_SIZE, type StickerMeta } from './stickers.js'
import { DEFAULT_MEDIA_HOST } from './media-types.js'

/**
 * Sound sticker dari VIDEO (port dari helper `whatsbibz`, disesuaikan dengan arsitektur corvus-ws).
 *
 * WebP tidak punya audio. `audioStickerMessage` membungkus stiker yang `audioMessage`-nya menunjuk ke klip
 * OGG/Opus yang diunggah terpisah. Tampil/bunyinya bergantung pada versi WhatsApp penerima.
 * Struktur kawat hasil pengamatan komunitas, bukan spesifikasi resmi.
 */

// ---- batas -------------------------------------------------------------------------------------

export const SOUND_STICKER_MAX_INPUT_BYTES = 20 * 1024 * 1024
export const SOUND_STICKER_MAX_WEBP_BYTES = 500 * 1024
export const SOUND_STICKER_MAX_AUDIO_BYTES = 4 * 1024 * 1024
export const SOUND_STICKER_MAX_ANIMATION_SECONDS = 5
export const SOUND_STICKER_MAX_AUDIO_SECONDS = 10 * 60
export const SOUND_STICKER_DEFAULT_PACK = 'Corvus'
export const SOUND_STICKER_DEFAULT_AUTHOR = 'corvus-ws'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_CONVERSION_TIMEOUT_MS = 120_000
const MAX_CONVERSION_TIMEOUT_MS = 300_000
const SILENCE_DB = -70

export type SoundStickerErrorCode =
  | 'BAD_OPTIONS'
  | 'INVALID_VIDEO'
  | 'VIDEO_TOO_LARGE'
  | 'VIDEO_NOT_FOUND'
  | 'VIDEO_METADATA_MISSING'
  | 'VIDEO_DOWNLOAD_FAILED'
  | 'UNSUPPORTED_VIDEO'
  | 'VIEW_ONCE_REJECTED'
  | 'MEDIA_INTEGRITY_FAILED'
  | 'NO_VIDEO'
  | 'NO_AUDIO'
  | 'SILENT_AUDIO'
  | 'INVALID_AUDIO'
  | 'STICKER_TOO_LARGE'
  | 'FFMPEG_NOT_FOUND'
  | 'FFMPEG_FAILED'
  | 'FFMPEG_TIMEOUT'

/** Error terstruktur: cek `error.soundStickerCode` untuk menentukan balasan ke pengguna. */
export class SoundStickerError extends MediaError {
  readonly soundStickerCode: SoundStickerErrorCode
  constructor(soundStickerCode: SoundStickerErrorCode, message: string, cause?: unknown) {
    super(message, { code: 'ERR_MEDIA', ...(cause !== undefined && { cause }), data: { soundStickerCode } })
    this.name = 'SoundStickerError'
    this.soundStickerCode = soundStickerCode
  }
}

const fail = (code: SoundStickerErrorCode, message: string, cause?: unknown): SoundStickerError => new SoundStickerError(code, message, cause)
const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array

function checkedTimeout(value: number | undefined, defaultMs: number, maxMs: number): number {
  const timeoutMs = value ?? defaultMs
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > maxMs) throw fail('BAD_OPTIONS', `timeoutMs harus bilangan bulat 1000–${maxMs}`)
  return timeoutMs
}

// ---- subproses ffmpeg (tanpa shell, tanpa path dari pengirim) ----------------------------------------

interface RunResult {
  stdout: Buffer
  stderr: string
  code: number | null
}

function run(binary: string, args: string[], timeoutMs: number, options: { acceptExit?: readonly number[] } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (cause) {
      reject(fail('FFMPEG_NOT_FOUND', 'Tidak bisa menjalankan ffmpeg', cause))
      return
    }
    const out: Buffer[] = []
    let outSize = 0
    let err = Buffer.alloc(0)
    let settled = false
    const finish = (error: Error | null, value?: RunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value!)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(fail('FFMPEG_TIMEOUT', 'ffmpeg melewati batas waktu'))
    }, timeoutMs)
    child.stdout!.on('data', (chunk: Buffer) => {
      outSize += chunk.length
      if (outSize > 256 * 1024) {
        child.kill('SIGKILL')
        finish(fail('FFMPEG_FAILED', 'ffmpeg menghasilkan keluaran berlebihan'))
      } else out.push(chunk)
    })
    // stderr bisa memuat path sementara: simpan ekor terbatas dan jangan dikembalikan ke pengguna
    child.stderr!.on('data', (chunk: Buffer) => {
      err = Buffer.concat([err, chunk]).subarray(-64 * 1024)
    })
    child.once('error', (cause: NodeJS.ErrnoException) => finish(fail(cause.code === 'ENOENT' ? 'FFMPEG_NOT_FOUND' : 'FFMPEG_FAILED', 'Tidak bisa menjalankan ffmpeg', cause)))
    child.once('close', (code) => {
      if (code !== 0 && !(code !== null && options.acceptExit?.includes(code))) finish(fail('FFMPEG_FAILED', 'ffmpeg gagal memproses video'))
      else finish(null, { stdout: Buffer.concat(out), stderr: err.toString('utf8'), code })
    })
  })
}

interface ProbeInfo {
  hasVideo: boolean
  hasAudio: boolean
  width?: number
  height?: number
  duration?: number
}

/** Probe memakai `ffmpeg -i` (tanpa perlu ffprobe, sehingga cocok dengan `ffmpeg-static`). */
async function probe(ffmpeg: string, file: string, timeoutMs: number, format?: string): Promise<ProbeInfo> {
  const args = ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file,pipe', ...(format === 'mov' ? ['-f', 'mov', '-enable_drefs', '0'] : format ? ['-f', format] : []), '-i', file]
  const { stderr } = await run(ffmpeg, args, timeoutMs, { acceptExit: [1] })
  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
  const size = /Stream #\d+:\d+[^\n]*Video:[^\n]*?,\s*(\d{2,5})x(\d{2,5})/.exec(stderr)
  return {
    hasVideo: /Stream #\d+:\d+[^\n]*: Video:/.test(stderr) && !/Video: (?:mjpeg|png)[^\n]*attached pic/.test(stderr),
    hasAudio: /Stream #\d+:\d+[^\n]*: Audio:/.test(stderr),
    ...(size && { width: Number(size[1]), height: Number(size[2]) }),
    ...(duration && { duration: Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) }),
  }
}

/** Urai chunk RIFF tingkat atas (bukan mencari penanda di byte terkompresi). */
export function isStrictAnimatedWebp(buffer: Buffer): boolean {
  if (buffer.length < 20 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP' || buffer.readUInt32LE(4) + 8 !== buffer.length) return false
  let position = 12
  let animation = false
  let frames = 0
  while (position + 8 <= buffer.length) {
    const name = buffer.toString('ascii', position, position + 4)
    const size = buffer.readUInt32LE(position + 4)
    const end = position + 8 + size
    if (end > buffer.length) return false
    if (name === 'ANIM') animation = true
    if (name === 'ANMF') frames += 1
    position = end + (size % 2)
  }
  return position === buffer.length && animation && frames >= 2
}

// ---- konversi ------------------------------------------------------------------------------------

export interface SoundStickerConvertOptions {
  /** Posisi awal bersama untuk video dan audio (detik, default 0). */
  startSeconds?: number
  /** Batas klip audio, bilangan bulat 1–600 detik (default 600). */
  maxAudioSeconds?: number
  /** Batas waktu PER subproses (1000–300000 ms, default 120000). */
  timeoutMs?: number
  /** Path ffmpeg tepercaya (default: otomatis — `FFMPEG_PATH`, PATH, lalu `ffmpeg-static`). */
  ffmpegPath?: string
  packName?: string
  publisher?: string
  emojis?: string[]
  packId?: string
}

export interface SoundStickerMedia {
  /** WebP animasi 512×512 (sudah berisi EXIF). */
  sticker: Buffer
  /** OGG/Opus mono 48 kHz. */
  audio: Buffer
  /** Durasi audio dibulatkan ke atas (≥ 1). */
  seconds: number
  peakDb: number
  width: 512
  height: 512
  isAnimated: true
}

/**
 * Ubah buffer MP4/MOV menjadi satu WebP animasi + satu klip OGG/Opus. Tidak menghubungi WhatsApp.
 * Menolak video tanpa audio atau audio praktis hening (tidak ada fallback ke stiker bisu).
 */
export async function convertVideoToSoundSticker(video: Uint8Array, options: SoundStickerConvertOptions = {}): Promise<SoundStickerMedia> {
  if (!isBytes(video) || video.byteLength === 0) throw fail('INVALID_VIDEO', 'Berikan buffer video MP4/MOV yang tidak kosong')
  if (video.byteLength > SOUND_STICKER_MAX_INPUT_BYTES) throw fail('VIDEO_TOO_LARGE', 'Video melebihi batas 20 MiB')
  const timeoutMs = checkedTimeout(options.timeoutMs, DEFAULT_CONVERSION_TIMEOUT_MS, MAX_CONVERSION_TIMEOUT_MS)
  const start = options.startSeconds ?? 0
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 0 || start > 86_400) throw fail('BAD_OPTIONS', 'startSeconds harus angka 0–86400')
  const maxAudioSeconds = options.maxAudioSeconds ?? SOUND_STICKER_MAX_AUDIO_SECONDS
  if (!Number.isInteger(maxAudioSeconds) || maxAudioSeconds < 1 || maxAudioSeconds > SOUND_STICKER_MAX_AUDIO_SECONDS) {
    throw fail('BAD_OPTIONS', `maxAudioSeconds harus bilangan bulat 1–${SOUND_STICKER_MAX_AUDIO_SECONDS}`)
  }
  const ffmpeg = options.ffmpegPath ?? (await resolveFfmpegPath())
  if (!ffmpeg) throw fail('FFMPEG_NOT_FOUND', 'ffmpeg tidak ditemukan: pasang ffmpeg, atau `npm i ffmpeg-static`, atau set FFMPEG_PATH')
  const meta: StickerMeta = {
    packName: options.packName ?? SOUND_STICKER_DEFAULT_PACK,
    publisher: options.publisher ?? SOUND_STICKER_DEFAULT_AUTHOR,
    ...(options.emojis && { emojis: options.emojis }),
    ...(options.packId && { packId: options.packId }),
  }
  for (const [label, value] of [['packName', meta.packName], ['publisher', meta.publisher], ['packId', meta.packId]] as const) {
    if (value !== undefined && Buffer.byteLength(value) > 128) throw fail('BAD_OPTIONS', `${label} maksimal 128 byte UTF-8`)
  }
  if (meta.emojis && (meta.emojis.length > 8 || meta.emojis.some((e) => Buffer.byteLength(e) > 32))) throw fail('BAD_OPTIONS', 'emojis maksimal 8 item @ 32 byte')

  const dir = await mkdtemp(path.join(tmpdir(), 'corvus-sound-'))
  try {
    await chmod(dir, 0o700)
    const input = path.join(dir, 'input.mp4')
    const webpPath = path.join(dir, 'sticker.webp')
    const audioPath = path.join(dir, 'audio.ogg')
    await writeFile(input, video, { mode: 0o600, flag: 'wx' })

    const source = await probe(ffmpeg, input, timeoutMs, 'mov')
    if (!source.hasVideo) throw fail('NO_VIDEO', 'Sumber tidak punya stream video')
    if (!source.hasAudio) throw fail('NO_AUDIO', 'Sumber tidak punya stream audio; tidak ada fallback stiker bisu')
    if (!source.width || !source.height || source.width > 4096 || source.height > 4096) throw fail('INVALID_VIDEO', 'Dimensi video tidak didukung')
    const duration = source.duration
    if (duration === undefined || !Number.isFinite(duration) || duration <= start + 0.1) throw fail('INVALID_VIDEO', 'Durasi video atau posisi awal tidak valid')

    // visual pendek, audio boleh lebih panjang; keduanya mulai dari timestamp sumber yang sama
    const animationSeconds = Math.min(SOUND_STICKER_MAX_ANIMATION_SECONDS, duration - start)
    const common = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-max_alloc', '67108864', '-threads', '2', '-protocol_whitelist', 'file,pipe', '-f', 'mov', '-enable_drefs', '0', '-i', input, '-ss', String(start)]

    // CBR 48 kbps: sepuluh menit tetap di bawah 4 MiB; -fs membatasi keluaran saat encoding
    await run(ffmpeg, [...common, '-t', String(maxAudioSeconds), '-map', '0:a:0', '-vn', '-c:a', 'libopus', '-b:a', '48k', '-vbr', 'off', '-ac', '1', '-ar', '48000', '-fs', String(SOUND_STICKER_MAX_AUDIO_BYTES), '-f', 'ogg', '-y', audioPath], timeoutMs)
    const audioStat = await stat(audioPath)
    if (!audioStat.size || audioStat.size > SOUND_STICKER_MAX_AUDIO_BYTES) throw fail('INVALID_AUDIO', 'Audio hasil encode kosong atau terlalu besar')
    const encoded = await probe(ffmpeg, audioPath, timeoutMs, 'ogg')
    if (!encoded.hasAudio || encoded.duration === undefined || encoded.duration <= 0 || encoded.duration > maxAudioSeconds + 0.1) throw fail('INVALID_AUDIO', 'Audio hasil encode bukan klip OGG/Opus yang valid')

    const volume = await run(ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-protocol_whitelist', 'file,pipe', '-f', 'ogg', '-i', audioPath, '-af', 'volumedetect', '-f', 'null', '-'], timeoutMs)
    const match = /max_volume:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dB/i.exec(volume.stderr)
    if (!match) throw fail('INVALID_AUDIO', 'Tidak bisa memverifikasi level audio')
    const peakDb = match[1]!.toLowerCase() === '-inf' ? -Infinity : Number(match[1])
    if (!Number.isFinite(peakDb) || peakDb <= SILENCE_DB) throw fail('SILENT_AUDIO', `Audio yang dipilih hening (≤ ${SILENCE_DB} dB); stiker bisu tidak dikirim`)

    // turunkan kualitas bertahap sampai WebP + EXIF muat 500 KiB; metadata tidak pernah dibuang diam-diam
    let sticker: Buffer | undefined
    for (const [fps, quality] of [[12, 70], [12, 55], [10, 42], [8, 30], [6, 20]] as const) {
      const filter = `fps=${fps},scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
      await run(ffmpeg, [...common, '-t', String(animationSeconds), '-map', '0:v:0', '-an', '-vf', filter, '-c:v', 'libwebp_anim', '-q:v', String(quality), '-loop', '0', '-compression_level', '5', '-y', webpPath], timeoutMs)
      const candidate = await readFile(webpPath)
      if (!candidate.length || candidate.length > SOUND_STICKER_MAX_WEBP_BYTES) continue
      if (!isStrictAnimatedWebp(candidate)) throw fail('INVALID_VIDEO', 'Hasil bukan WebP animasi multi-frame yang valid')
      const tagged = addStickerExif(candidate, meta)
      if (tagged.length > SOUND_STICKER_MAX_WEBP_BYTES) continue
      sticker = tagged
      break
    }
    if (!sticker) throw fail('STICKER_TOO_LARGE', 'Stiker animasi + metadata tidak muat di 500 KiB')
    const audio = await readFile(audioPath)
    // pre-skip Opus menambah ±6,5 ms pada durasi kontainer
    const seconds = Math.max(1, Math.min(maxAudioSeconds, Math.ceil(encoded.duration - 0.02)))
    return { sticker, audio, seconds, peakDb, width: 512, height: 512, isAnimated: true }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---- unduh video dari pesan ---------------------------------------------------------------------------

export interface SoundStickerDownloadOptions {
  /** Batas waktu unduh (1000–120000 ms, default 30000). */
  timeoutMs?: number
  /** Hostname CDN WhatsApp/Meta tepercaya. Default: host media bawaan library. */
  mediaHost?: string
  /** Fetch kustom (untuk pengujian/proxy). Redirect selalu ditolak. */
  fetch?: typeof fetch
}

const VIEW_ONCE_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'] as const
const TRUSTED_HOST = /^(?:[a-z0-9-]+\.)*(?:whatsapp\.net|whatsapp\.com|fbcdn\.net|fbsbx\.com)$/i
const WEBSOCKET_HOST = /^(?:a|web)\.whatsapp\.(?:net|com)$/i

const hasViewOnce = (content: MessageContent | null | undefined): boolean => {
  let current = content ?? undefined
  for (let depth = 0; current && depth < 8; depth++) {
    if (VIEW_ONCE_WRAPPERS.some((w) => current![w])) return true
    if (current.imageMessage?.viewOnce || current.videoMessage?.viewOnce || current.audioMessage?.viewOnce) return true
    const wrapper = ['ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage', 'deviceSentMessage'].find((w) => current![w]?.message)
    if (!wrapper) break
    current = current[wrapper].message as MessageContent
  }
  return false
}

export interface SoundStickerSource {
  video: DownloadableMedia & { fileSha256: Uint8Array; fileLength?: unknown; mimetype?: string }
  /** Kunci pesan video asal (id pesan yang dikutip). */
  key: { remoteJid: string; id: string; participant?: string }
}

/**
 * Pilih video dari pesan perintah: video langsung (caption) atau video yang DIBALAS (quoted).
 * Menolak view-once, video lintas chat, dan metadata tak lengkap. URL dari pengirim diabaikan total.
 */
export function selectSoundStickerVideo(message: WAMessage): SoundStickerSource {
  if (!message?.key?.remoteJid || !message.message) throw fail('VIDEO_NOT_FOUND', 'Balas sebuah pesan video')
  if (hasViewOnce(message.message)) throw fail('VIEW_ONCE_REJECTED', 'Media view-once tidak didukung')
  const current = normalizeMessageContent(message.message)
  let source: MessageContent | undefined = current
  let id: string | undefined = message.key.id ?? undefined
  let participant: string | undefined = message.key.participant ?? undefined
  if (!current?.videoMessage) {
    const context = current?.extendedTextMessage?.contextInfo as { quotedMessage?: MessageContent; stanzaId?: string; participant?: string; remoteJid?: string } | undefined
    source = context?.quotedMessage
    id = context?.stanzaId
    participant = context?.participant
    if (!source || !id) throw fail('VIDEO_NOT_FOUND', 'Balas sebuah pesan video')
    if (context?.remoteJid && context.remoteJid !== message.key.remoteJid) throw fail('VIDEO_NOT_FOUND', 'Video yang dibalas harus berada di chat yang sama')
  }
  if (hasViewOnce(source)) throw fail('VIEW_ONCE_REJECTED', 'Media view-once tidak didukung')
  const video = normalizeMessageContent(source)?.videoMessage
  if (!video) throw fail('VIDEO_NOT_FOUND', 'Balas sebuah pesan video')
  if (video.mimetype && !/^video\/(mp4|quicktime)(?:\s*;|$)/i.test(video.mimetype)) throw fail('UNSUPPORTED_VIDEO', 'Hanya video MP4/MOV yang didukung')
  if (!video.directPath || !isBytes(video.mediaKey) || video.mediaKey.length !== 32 || !isBytes(video.fileSha256) || video.fileSha256.length !== 32) {
    throw fail('VIDEO_METADATA_MISSING', 'Video tidak punya directPath/mediaKey/SHA-256. Minta pengirim mengirim ulang')
  }
  // abaikan URL buatan pengirim: hanya directPath ke CDN WhatsApp yang dipakai
  return { video: { ...video, url: undefined } as SoundStickerSource['video'], key: { remoteJid: message.key.remoteJid, id: id!, ...(participant && { participant }) } }
}

/**
 * Unduh video yang dibalas (atau video langsung). Tanpa redirect, ukuran dibatasi, hash terenkripsi dan
 * SHA-256 plaintext diverifikasi (gagal → `MEDIA_INTEGRITY_FAILED`, tidak pernah mengembalikan data belum terverifikasi).
 */
export async function downloadVideoForSoundSticker(message: WAMessage, options: SoundStickerDownloadOptions = {}): Promise<Buffer> {
  const { video } = selectSoundStickerVideo(message)
  const timeoutMs = checkedTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS, 120_000)
  const host = options.mediaHost ?? DEFAULT_MEDIA_HOST
  if (typeof host !== 'string' || !TRUSTED_HOST.test(host) || WEBSOCKET_HOST.test(host)) throw fail('BAD_OPTIONS', 'mediaHost harus hostname CDN WhatsApp/Meta tepercaya')
  const length = Number(video.fileLength?.toString?.() ?? 0)
  if (Number.isFinite(length) && length > SOUND_STICKER_MAX_INPUT_BYTES) throw fail('VIDEO_TOO_LARGE', 'Video melebihi batas 20 MiB')

  const base = options.fetch ?? fetch
  const noRedirect: typeof fetch = (input, init) => base(input, { ...init, redirect: 'error' })
  let stream: Awaited<ReturnType<typeof downloadMedia>> | undefined
  try {
    stream = await downloadMedia(video, 'video', { host, fetch: noRedirect, timeoutMs })
    const chunks: Buffer[] = []
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of stream) {
      const buf = chunk as Buffer
      size += buf.length
      if (size > SOUND_STICKER_MAX_INPUT_BYTES) {
        stream.destroy()
        throw fail('VIDEO_TOO_LARGE', 'Video hasil unduhan melebihi batas 20 MiB')
      }
      hash.update(buf)
      chunks.push(buf)
    }
    const digest = hash.digest()
    const expected = Buffer.from(video.fileSha256)
    if (!size || digest.length !== expected.length || !timingSafeEqual(digest, expected)) throw fail('MEDIA_INTEGRITY_FAILED', 'Video hasil unduhan tidak cocok dengan SHA-256 di pesan')
    return Buffer.concat(chunks, size)
  } catch (cause) {
    if (cause instanceof SoundStickerError) throw cause
    if ((cause as { code?: string })?.code === 'ERR_MEDIA_HASH') throw fail('MEDIA_INTEGRITY_FAILED', 'Hash media terenkripsi tidak cocok', cause)
    throw fail('VIDEO_DOWNLOAD_FAILED', 'Gagal mengunduh video. Minta pengirim mengirim ulang', cause)
  } finally {
    stream?.destroy()
  }
}
