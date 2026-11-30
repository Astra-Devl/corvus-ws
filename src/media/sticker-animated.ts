import { spawn } from 'node:child_process'
import { MediaError } from '../core/errors.js'
import { getOggOpusDuration } from './audio.js'
import { resolveFfmpegPath, withLocalFile, type MediaProcessor } from './media-processor.js'
import { detectMime } from './media-types.js'
import { addStickerExif, isAnimatedWebp, isWebp, STICKER_SIZE, type StickerMeta } from './stickers.js'
import { probeImageSize } from './image.js'

export interface AnimatedStickerOptions {
  /** Metadata paket stiker yang ditanam di EXIF. */
  meta?: StickerMeta
  /** Durasi maksimum stiker (detik, default 8; WhatsApp membatasi stiker animasi ±10 dtk). */
  maxSeconds?: number
  /** Frame per detik (default 15). */
  fps?: number
  /** Kualitas WebP 0-100 (default 50). */
  quality?: number
  /** Batas ukuran hasil (byte, default 500 KB; batas WhatsApp untuk stiker animasi). */
  maxBytes?: number
  /** Path ffmpeg (default: otomatis — `FFMPEG_PATH`, `ffmpeg` di PATH, lalu paket `ffmpeg-static`). */
  ffmpegPath?: string
  /** Processor media (sharp) untuk menormalkan WebP statis/animasi yang bukan 512×512. */
  processor?: MediaProcessor
}

export interface AnimatedSticker {
  data: Buffer
  mimetype: 'image/webp'
  width: number
  height: number
  isAnimated: boolean
  /** `true` bila data asli diubah (mis. MP4/GIF → WebP animasi). */
  converted: boolean
}

function runFfmpeg(ffmpegPath: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => err.push(c))
    child.on('error', (cause) => reject(new MediaError('Gagal menjalankan ffmpeg (diperlukan untuk konversi stiker animasi)', { cause, code: 'ERR_MEDIA_UNSUPPORTED' })))
    child.on('close', (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new MediaError(`ffmpeg selesai dengan kode ${code}: ${Buffer.concat(err).toString().slice(-300)}`)),
    )
  })
}

/**
 * Pastikan `data` menjadi stiker WebP **animasi** 512×512.
 *
 * - WebP animasi 512×512 → dipakai apa adanya (metadata EXIF ditambahkan bila diberikan).
 * - MP4/WebM/MOV/GIF → dikonversi dengan ffmpeg (`contain` + latar transparan, tanpa audio).
 * - WebP animasi bukan 512×512 → dinormalkan lewat `processor.toWebp` (sharp).
 * - Gambar statis → ditolak (stiker bersuara harus beranimasi).
 */
export async function prepareAnimatedSticker(data: Buffer, options: AnimatedStickerOptions = {}): Promise<AnimatedSticker> {
  const maxBytes = options.maxBytes ?? 500 * 1024
  const mime = detectMime(data)
  let webp: Buffer
  let converted = false

  if (mime === 'image/webp') {
    if (!isAnimatedWebp(data)) throw new MediaError('Stiker bersuara harus WebP animasi (WebP ini statis)', { code: 'ERR_VALIDATION' })
    const size = probeImageSize(data)
    if (size?.width === STICKER_SIZE && size.height === STICKER_SIZE) webp = data
    else if (options.processor?.toWebp) {
      webp = await options.processor.toWebp(data, { size: STICKER_SIZE, animated: true })
      converted = true
    } else throw new MediaError('WebP animasi harus 512×512; sediakan processor dengan toWebp (sharp) atau kirim video/GIF agar dikonversi ffmpeg', { code: 'ERR_MEDIA_UNSUPPORTED' })
  } else if (mime === 'image/gif' || mime?.startsWith('video/')) {
    const seconds = Math.max(1, Math.min(options.maxSeconds ?? 8, 10))
    const fps = Math.max(1, Math.min(options.fps ?? 15, 30))
    const filter = `fps=${fps},scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p`
    // turunkan kualitas bertahap sampai muat di batas ukuran
    let quality = Math.max(1, Math.min(options.quality ?? 50, 100))
    const ffmpegPath = options.ffmpegPath ?? (await resolveFfmpegPath())
    if (!ffmpegPath) throw new MediaError('ffmpeg tidak ditemukan: pasang ffmpeg, atau `npm i ffmpeg-static`, atau set FFMPEG_PATH', { code: 'ERR_MEDIA_UNSUPPORTED' })
    let out: Buffer | undefined
    for (let attempt = 0; attempt < 4; attempt++) {
      out = await withLocalFile({ buffer: data }, (path) =>
        runFfmpeg(ffmpegPath, ['-v', 'error', '-i', path, '-t', String(seconds), '-vf', filter, '-an', '-loop', '0', '-c:v', 'libwebp', '-q:v', String(quality), '-compression_level', '6', '-f', 'webp', '-']),
      )
      if (out.length <= maxBytes) break
      quality = Math.max(5, quality - 15)
    }
    webp = out!
    converted = true
  } else {
    throw new MediaError(`Format stiker tidak dikenali (${mime ?? 'tidak diketahui'}); gunakan WebP animasi, GIF, atau video`, { code: 'ERR_VALIDATION' })
  }

  if (!isWebp(webp) || !isAnimatedWebp(webp)) throw new MediaError('Hasil konversi bukan WebP animasi', { code: 'ERR_MEDIA' })
  if (options.meta) webp = addStickerExif(webp, options.meta)
  if (webp.length > maxBytes) throw new MediaError(`Stiker animasi terlalu besar (${webp.length} byte; maks. ${maxBytes}). Pendekkan durasi atau turunkan kualitas`, { code: 'ERR_MEDIA_TOO_LARGE' })
  return { data: webp, mimetype: 'image/webp', width: STICKER_SIZE, height: STICKER_SIZE, isAnimated: true, converted }
}

/**
 * Validasi cepat audio untuk pasangan stiker bersuara. Mengembalikan durasi (detik) bila bisa dibaca
 * tanpa ffmpeg (OGG Opus); `undefined` untuk format lain (akan dikonversi oleh `media.prepare`).
 */
export function validateStickerAudio(audio: Uint8Array, maxSeconds = 30): number | undefined {
  const mime = detectMime(audio)
  if (!mime?.startsWith('audio/') && mime !== 'video/mp4' && mime !== 'video/webm') {
    throw new MediaError(`Berkas audio tidak dikenali (${mime ?? 'tidak diketahui'})`, { code: 'ERR_VALIDATION' })
  }
  const seconds = getOggOpusDuration(audio)
  if (seconds !== undefined && seconds > maxSeconds) {
    throw new MediaError(`Audio terlalu panjang (${seconds} dtk; maks. ${maxSeconds} dtk)`, { code: 'ERR_VALIDATION' })
  }
  return seconds
}

/**
 * Pastikan data audio berupa berkas audio. Bila yang diberikan video (MP4/WebM/MOV/GIF-video), suaranya
 * diekstrak menjadi OGG Opus dengan ffmpeg; data audio dikembalikan apa adanya.
 */
export async function ensureAudioInput(data: Buffer, options: { maxSeconds?: number; ffmpegPath?: string } = {}): Promise<Buffer> {
  const mime = detectMime(data)
  if (!mime?.startsWith('video/')) return data
  const ffmpegPath = options.ffmpegPath ?? (await resolveFfmpegPath())
  if (!ffmpegPath) throw new MediaError('ffmpeg tidak ditemukan: pasang ffmpeg, atau `npm i ffmpeg-static`, atau set FFMPEG_PATH', { code: 'ERR_MEDIA_UNSUPPORTED' })
  const args = ['-v', 'error', '-i']
  let out: Buffer
  try {
    out = await withLocalFile({ buffer: data }, (path) =>
      runFfmpeg(ffmpegPath, [...args, path, '-vn', '-t', String(options.maxSeconds ?? 30), '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', '-f', 'ogg', '-']),
    )
  } catch (cause) {
    throw new MediaError('Video tidak memiliki suara yang bisa diambil', { code: 'ERR_VALIDATION', cause })
  }
  if (out.length === 0) throw new MediaError('Video tidak memiliki suara yang bisa diambil', { code: 'ERR_VALIDATION' })
  return out
}
