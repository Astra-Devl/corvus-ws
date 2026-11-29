import { MessageError } from '../core/errors.js'
import type { BinaryNode } from '../protocol/protocol-types.js'
import type { MessageKey } from './message-key.js'
import type { WAMessage } from './message-utils.js'

/**
 * Percakapan bergaya Meta AI: jawaban "diketik" bertahap lewat edit pesan.
 *
 * CATATAN: ini memakai fitur edit pesan WhatsApp yang sah (pesan sendiri, ≤ 15 menit). Skema protobuf
 * bawaan library TIDAK memuat pesan khusus Meta AI (`botInvokeMessage`, `richResponseMessage`,
 * `botMetadata`), sehingga tampilan kartu AI asli dari server Meta tidak dibuat ulang di sini.
 */

/** Node `<bot biz_bot="1"/>` (sama seperti opsi `bizBot` pada pesan interaktif); belum diverifikasi ke server. */
export const AI_BOT_NODE: BinaryNode = { tag: 'bot', attrs: { biz_bot: '1' } }

export type AiTextChunk = string | { text: string }
export type AiStreamSource = string | Iterable<AiTextChunk> | AsyncIterable<AiTextChunk>

export interface AiStreamDeps {
  /** Kirim pesan awal. */
  send(jid: string, text: string, options: { quoted?: WAMessage; mentions?: string[]; additionalNodes?: BinaryNode[] }): Promise<WAMessage>
  /** Edit pesan yang sudah terkirim. */
  edit(jid: string, key: MessageKey, text: string): Promise<unknown>
  /** Indikator mengetik (opsional). */
  presence?(state: 'composing' | 'paused', jid: string): Promise<void>
  /** Logger opsional untuk kegagalan edit sementara. */
  onWarn?(error: unknown, info: { stage: 'edit' | 'presence' }): void
}

export interface AiStreamOptions {
  /** Pesan yang di-quote. */
  quoted?: WAMessage
  /** JID yang di-`@mention` di pesan awal. */
  mentions?: string[]
  /** Teks sementara sebelum jawaban pertama tiba (default `'…'`). Kosongkan untuk langsung memakai potongan pertama. */
  thinkingText?: string
  /** Kursor yang ditempel selama streaming (default `' ▍'`; isi `''` untuk mematikan). */
  cursor?: string
  /** Jeda minimum antar-edit, ms (default 450; di bawah ±300 berisiko dibatasi server). */
  intervalMs?: number
  /** Untuk sumber `string`: jumlah karakter per langkah (default 24, dibulatkan ke batas kata). */
  chunkSize?: number
  /** Batas jumlah edit untuk sumber `string` (default 40); langkah dibesarkan otomatis bila perlu. */
  maxEdits?: number
  /** `delta` (default): tiap potongan ditambahkan. `snapshot`: tiap potongan = teks lengkap sejauh ini. */
  mode?: 'delta' | 'snapshot'
  /** Tampilkan indikator mengetik selama streaming (default `true`). */
  typing?: boolean
  /** Sertakan `<bot biz_bot="1"/>` pada pesan awal (opt-in, eksperimental). */
  aiLabel?: boolean
  /** Hentikan streaming; teks yang sudah terkumpul tetap difinalkan. */
  signal?: AbortSignal
}

export interface AiStreamResult {
  /** Pesan awal (key dipakai untuk semua edit). */
  message: WAMessage
  /** Teks akhir. */
  text: string
  /** Jumlah edit yang berhasil dikirim. */
  edits: number
  /** Jumlah edit sementara yang gagal (dilewati). */
  failedEdits: number
  /** `true` bila edit akhir gagal sehingga teks lengkap dikirim sebagai pesan baru. */
  fellBack: boolean
  /** `true` bila dihentikan lewat `signal`. */
  aborted: boolean
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })

/** Pecah `text` menjadi potongan ±`size` karakter pada batas kata/baris. */
export function splitForStreaming(text: string, size: number): string[] {
  const step = Math.max(Math.floor(size), 1)
  const parts: string[] = []
  let rest = text
  while (rest.length > 0) {
    if (rest.length <= step) {
      parts.push(rest)
      break
    }
    let cut = step
    const back = Math.max(rest.lastIndexOf(' ', step), rest.lastIndexOf('\n', step))
    if (back > step / 2) cut = back + 1
    else {
      // tidak ada batas kata yang cukup dekat di belakang: cari ke depan (maks. 12 karakter)
      const ahead = [rest.indexOf(' ', step), rest.indexOf('\n', step)].filter((i) => i >= 0 && i <= step + 12)
      if (ahead.length > 0) cut = Math.min(...ahead) + 1
    }
    // jangan memotong di tengah pasangan surrogate (emoji)
    const code = rest.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut++
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  return parts
}

async function* toChunks(source: AiStreamSource, options: { chunkSize: number; maxEdits: number }): AsyncGenerator<string> {
  if (typeof source === 'string') {
    const size = Math.max(options.chunkSize, Math.ceil(source.length / Math.max(options.maxEdits, 1)))
    for (const part of splitForStreaming(source, size)) yield part
    return
  }
  for await (const item of source as AsyncIterable<AiTextChunk>) yield typeof item === 'string' ? item : item.text
}

/**
 * Kirim jawaban bertahap: pesan awal → edit berkala → edit akhir (tanpa kursor).
 * Edit sementara yang gagal dilewati; bila edit akhir gagal (dicoba ulang sekali), teks lengkap
 * dikirim sebagai pesan baru.
 *
 * ```ts
 * await streamAiResponse(deps, jid, 'Halo! Ini jawaban panjang…', { quoted: m })
 * await streamAiResponse(deps, jid, llmTokenStream(), { thinkingText: '🤖 Berpikir…' })
 * ```
 */
export async function streamAiResponse(deps: AiStreamDeps, jid: string, source: AiStreamSource, options: AiStreamOptions = {}): Promise<AiStreamResult> {
  if (!jid) throw new MessageError('"jid" wajib diisi', { code: 'ERR_VALIDATION' })
  if (typeof source === 'string' && !source.trim()) throw new MessageError('Teks jawaban tidak boleh kosong', { code: 'ERR_VALIDATION' })

  const cursor = options.cursor ?? ' ▍'
  const thinking = options.thinkingText ?? '…'
  const intervalMs = Math.max(options.intervalMs ?? 450, 0)
  const mode = options.mode ?? 'delta'
  const { signal } = options
  const chunks = toChunks(source, { chunkSize: options.chunkSize ?? 24, maxEdits: options.maxEdits ?? 40 })

  const typing = options.typing !== false && deps.presence !== undefined
  const setPresence = async (state: 'composing' | 'paused'): Promise<void> => {
    if (!typing) return
    try {
      await deps.presence!(state, jid)
    } catch (error) {
      deps.onWarn?.(error, { stage: 'presence' })
    }
  }

  let text = ''
  let shown = ''
  let message: WAMessage | undefined
  let edits = 0
  let failedEdits = 0
  let lastEditAt = 0
  let lastPresenceAt = 0
  let aborted = false

  const sendInitial = async (body: string): Promise<void> => {
    message = await deps.send(jid, body, {
      ...(options.quoted && { quoted: options.quoted }),
      ...(options.mentions && { mentions: options.mentions }),
      ...(options.aiLabel && { additionalNodes: [AI_BOT_NODE] }),
    })
    shown = body
    lastEditAt = Date.now()
  }
  const push = async (body: string, final = false): Promise<boolean> => {
    if (body === shown) return true
    try {
      await deps.edit(jid, message!.key, body)
      shown = body
      edits++
      lastEditAt = Date.now()
      return true
    } catch (error) {
      if (!final) {
        failedEdits++
        deps.onWarn?.(error, { stage: 'edit' })
      }
      return false
    }
  }

  await setPresence('composing')
  lastPresenceAt = Date.now()
  try {
    if (thinking) await sendInitial(thinking)

    for await (const piece of chunks) {
      if (signal?.aborted) {
        aborted = true
        break
      }
      text = mode === 'snapshot' ? piece : text + piece
      if (!message) {
        await sendInitial(text + cursor)
        continue
      }
      const wait = intervalMs - (Date.now() - lastEditAt)
      if (wait > 0) {
        // untuk string kita yang mengatur tempo; untuk stream eksternal, potongan yang datang saat
        // masih dalam jeda cukup digabung ke edit berikutnya (tidak perlu menunggu)
        if (typeof source === 'string') await sleep(wait, signal)
        else continue
      }
      if (Date.now() - lastPresenceAt > 5_000) {
        await setPresence('composing')
        lastPresenceAt = Date.now()
      }
      await push(text + cursor)
    }
    if (signal?.aborted) aborted = true

    if (!text) throw new MessageError('Sumber jawaban tidak menghasilkan teks', { code: 'ERR_VALIDATION' })
    if (!message) await sendInitial(text)

    // edit akhir: tanpa kursor, dicoba ulang sekali, lalu jatuh ke pesan baru
    let fellBack = false
    if (!(await push(text, true))) {
      await sleep(500)
      if (!(await push(text, true))) {
        await deps.send(jid, text, { ...(options.quoted && { quoted: options.quoted }), ...(options.mentions && { mentions: options.mentions }) })
        fellBack = true
      }
    }
    return { message: message!, text, edits, failedEdits, fellBack, aborted }
  } finally {
    await setPresence('paused')
  }
}
