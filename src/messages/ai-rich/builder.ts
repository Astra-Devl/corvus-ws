import { randomUUID } from 'node:crypto'
import { MessageError } from '../../core/errors.js'
import { PROTOCOL_TYPE } from '../message-delete.js'
import type { MessageContent } from '../message-utils.js'
import { isParsableCertificateChain } from './bot-signature.js'
import { tokenizeCode } from './code-tokenizer.js'
import { extractInlineEntities, type ExtractOptions } from './entities.js'

/**
 * Builder Rich AI Response (port dari `AIRich` elaina-baileys, ditulis ulang untuk corvus-ws).
 * Satu pesan berisi blok campuran: teks, kode, tabel, peta, sumber, reels, gambar, saran, dll.
 *
 * Bentuk kawat: `botForwardedMessage(104) > richResponseMessage(97)` dengan `unifiedResponse` (JSON UTF-8) dan
 * `submessages` (versi lama untuk klien yang tidak membaca unifiedResponse). Struktur ini hasil pengamatan
 * komunitas, BUKAN spesifikasi resmi; tampilnya bergantung pada versi WhatsApp penerima.
 */

export const META_AI_BOT_JID = '867051314767696@bot'
export const FORWARD_ORIGIN_META_AI = 4
export const BOT_ENTRY_POINT_META_AI_FORWARD = 31
export const AI_RICH_SECTION_TYPENAME = 'GenAIUnifiedResponseSection'
export const AI_RICH_UNIFIED_RESPONSE_TYPENAME = 'XMSGGenAIUnifiedResponse'
export const AI_RICH_MAP_DELTA = 0.05

export const AI_RICH_SUBMESSAGE = { GRID_IMAGE: 1, TEXT: 2, INLINE_IMAGE: 3, TABLE: 4, CODE: 5, DYNAMIC: 6, MAP: 7, LATEX: 8, CONTENT_ITEMS: 9 } as const

export class AIRichError extends MessageError {
  constructor(message: string, code = 'ERR_AI_RICH', data?: Record<string, unknown>) {
    super(message, { code: 'ERR_VALIDATION', ...(data && { data: { ...data, aiRichCode: code } }) })
    this.name = 'AIRichError'
  }
}
export class ItemNotFoundError extends AIRichError {
  constructor(id: string, known: string[] = []) {
    super(`Item dengan id "${id}" tidak ditemukan (id yang ada: ${known.join(', ') || 'tidak ada'})`, 'ITEM_NOT_FOUND', { id })
    this.name = 'ItemNotFoundError'
  }
}
export class DuplicateIdError extends AIRichError {
  constructor(id: string) {
    super(`Id "${id}" sudah dipakai`, 'DUPLICATE_ID', { id })
    this.name = 'DuplicateIdError'
  }
}
export class InvalidTargetError extends AIRichError {
  constructor(message: string, data?: Record<string, unknown>) {
    super(message, 'INVALID_TARGET', data)
    this.name = 'InvalidTargetError'
  }
}
export class ContentValidationError extends AIRichError {
  constructor(message: string, data?: Record<string, unknown>) {
    super(message, 'INVALID_CONTENT', data)
    this.name = 'ContentValidationError'
  }
}

type Json = Record<string, any>
export type AIRichTarget = string | [id: string, offset?: number]

export interface PlaceOptions {
  /** Id unik agar blok bisa diganti/dihapus nanti. */
  id?: string
  /** Ganti blok ber-id ini. */
  replace?: AIRichTarget
  /** Sisipkan setelah blok ber-id ini (`[id, -1]` = sebelum). */
  insertAt?: AIRichTarget
}

export type AIRichMediaResolver = (source: string | Uint8Array, kind: 'image' | 'video') => Promise<string | undefined>

export interface AIRichOptions {
  /** `true` (default): response id diacak tiap build. */
  dynamic?: boolean
  /** `true` (default): primitive tanpa padanan submessage menampilkan `[ UNSUPPORTED_TYPE - ... ]` di klien lama. */
  unsupportedTypeAlert?: boolean
  /** Dipakai untuk Buffer/path gambar: unggah dan kembalikan URL publik. URL http(s) dipakai apa adanya. */
  resolveMedia?: AIRichMediaResolver
}

export interface AIRichBuildOptions {
  /** Tampil sebagai respons yang DITERUSKAN dari Meta AI (default `true`; wajib agar sebagian klien merendernya). */
  forwarded?: boolean
  /** Bungkus `botForwardedMessage` (default `true`). `false` = `richResponseMessage` polos. */
  forwardWrapper?: boolean
  forwardingScore?: number
  botJid?: string
  botEntryPointOrigin?: number
  messageSharing?: boolean
  notification?: boolean
  disclaimerText?: string
  includesUnifiedResponse?: boolean
  includesSubmessages?: boolean
  /** Tambahan `contextInfo` pada richResponseMessage. */
  contextInfo?: Json
}

export type AIRichTable = string[][]

export interface AIRichMapPlace {
  latitude: number
  longitude: number
  title?: string
  name?: string
  body?: string
  description?: string
  address?: string
  imageUrl?: string
  id?: string | number
  itemType?: string
}

const isPlainObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array)
const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array
const has = (v: unknown): boolean => v !== undefined && v !== null && v !== ''

async function resolveDeep<T>(input: T): Promise<T> {
  const v: any = await input
  if (Array.isArray(v)) return (await Promise.all(v.map((x) => resolveDeep(x)))) as T
  if (isPlainObject(v)) return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, val]) => [k, await resolveDeep(val)]))) as T
  return v
}

/** JSON dengan karakter non-ASCII di-escape (`\uXXXX`) seperti yang dikirim klien asli. */
export const stringifyEscaped = (obj: unknown): string => JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

interface Node {
  id: string | null
  section: Json | null
  submessage: Json | null
}

export class AIRichBuilder {
  static readonly LAYOUT_FIELDS: Readonly<Record<string, string>> = Object.freeze({
    Single: 'primitive', Grid: 'primitives', HScroll: 'primitives', VStack: 'primitives', ActionRow: 'primitives', AddonAction: 'primitives',
    FlexibleCountGrid: 'primitives', RichListItem: 'text_content', MultipleResponse: 'responses', IGSuggestedBloomCard: 'primitives',
  })

  /** Bungkus primitive ke layout view-model (`Single`, `HScroll`, `Grid`, ...). */
  static newLayout(name: string, data: unknown, extra: Json = {}): Json {
    const field = AIRichBuilder.LAYOUT_FIELDS[name] ?? (Array.isArray(data) ? 'primitives' : 'primitive')
    return { ...extra, view_model: { [field]: data, __typename: `GenAI${name}LayoutViewModel` } }
  }

  readonly #opts: Required<Pick<AIRichOptions, 'dynamic' | 'unsupportedTypeAlert'>> & Pick<AIRichOptions, 'resolveMedia'>
  #nodes: Node[] = []
  #ids = new Map<string, Node>()
  #title = ''
  #footer = ''
  #footerSections: Json[] = []
  #embeddedScreens: Json[] = []
  #contextInfo: Json = {}
  #responseId: string = randomUUID()
  #botResponseId: string = randomUUID()
  #responseMeta: Json = {}
  #botMetadataExtra: Json = {}
  #extraPayload: Json = {}
  #signedUnified: Buffer | null = null
  #signedVerification: Json | null = null

  constructor(options: AIRichOptions = {}) {
    this.#opts = { dynamic: options.dynamic ?? true, unsupportedTypeAlert: options.unsupportedTypeAlert ?? true, ...(options.resolveMedia && { resolveMedia: options.resolveMedia }) }
  }

  // ---- meta ----

  /** Judul/disclaimer di header (`botMetadata.messageDisclaimerText`). */
  setTitle(title: string): this { this.#title = String(title); return this }
  /** Teks kecil di bawah semua blok. */
  setFooter(footer: string): this { this.#footer = String(footer); this.#dropSignature(); return this }
  setContextInfo(info: Json): this { this.#contextInfo = { ...this.#contextInfo, ...info }; return this }
  setBotMetadata(extra: Json): this {
    if (!isPlainObject(extra)) throw new ContentValidationError('Bot metadata harus objek biasa')
    this.#botMetadataExtra = { ...this.#botMetadataExtra, ...extra }
    return this
  }
  setResponseMeta(meta: Json): this {
    if (!isPlainObject(meta)) throw new ContentValidationError('Response metadata harus objek biasa')
    this.#dropSignature()
    this.#responseMeta = { ...this.#responseMeta, ...meta }
    return this
  }
  setResponseId(id: string): this { this.#responseId = id; return this.#dropSignature() }
  refreshResponseId(): this { this.#responseId = randomUUID(); return this.#dropSignature() }
  setBotResponseId(id: string): this { this.#botResponseId = id; return this }
  refreshBotResponseId(): this { this.#botResponseId = randomUUID(); return this }
  addFooterSection(section: Json): this {
    if (!isPlainObject(section)) throw new ContentValidationError('Footer section harus objek biasa')
    this.#footerSections.push(section)
    return this.#dropSignature()
  }
  clearFooterSections(): this { this.#footerSections = []; return this.#dropSignature() }
  addEmbeddedScreen(screen: Json): this {
    if (!isPlainObject(screen)) throw new ContentValidationError('Embedded screen harus objek biasa')
    this.#embeddedScreens.push(screen)
    return this.#dropSignature()
  }

  /** `true` bila builder membawa tanda tangan Meta ASLI dari pesan yang dimuat (`loadFrom`). */
  get isSignaturePreserved(): boolean { return !!this.#signedUnified }

  #dropSignature(): this {
    this.#signedUnified = null
    this.#signedVerification = null
    return this
  }

  #alert(type: string): Json | undefined {
    return this.#opts.unsupportedTypeAlert ? { messageType: 2, messageText: `[ UNSUPPORTED_TYPE - ${type}]` } : undefined
  }

  /** Resolusi media: URL http(s) dipakai apa adanya; selain itu butuh `resolveMedia`. Galat konfigurasi dilempar SEKARANG. */
  #media(source: string | Uint8Array, kind: 'image' | 'video' = 'image'): Promise<string> {
    if (typeof source === 'string' && /^https?:\/\//i.test(source)) return Promise.resolve(source)
    const resolver = this.#opts.resolveMedia
    if (!resolver) throw new ContentValidationError('Buffer/path butuh `resolveMedia` (unggah ke CDN). Beri URL http(s) atau buat builder lewat sock.createAIRich()')
    const pending = (async (): Promise<string> => {
      const url = await resolver(source, kind)
      if (!url) throw new ContentValidationError('Media tidak bisa diunggah / dibaca')
      return url
    })()
    pending.catch(() => undefined) // galat tetap sampai ke `build()`; ini hanya mencegah unhandled rejection bila build tak pernah dipanggil
    return pending
  }

  // ---- blok konten ----

  /** Teks markdown. Mendukung entitas inline: `[label](url)`, `[label](!url)`, `[label](>deeplink)`, `[](sumber)`, `[rumus]<url>`. */
  addText(text: string, options: ExtractOptions & PlaceOptions = {}): this {
    if (typeof text !== 'string') throw new TypeError('Text harus string')
    const { id, replace, insertAt, ...extract } = options
    const { text: extracted, inline_entities } = extractInlineEntities(text, extract)
    const section = AIRichBuilder.newLayout('Single', { text: extracted, ...(inline_entities.length && { inline_entities }), __typename: 'GenAIMarkdownTextUXPrimitive' })
    return this.#add(section, [{ messageType: AI_RICH_SUBMESSAGE.TEXT, messageText: text }], { id, replace, insertAt })
  }

  /** Teks polos kecil (gaya metadata/keterangan). */
  addMetadata(text: string, place: PlaceOptions = {}): this {
    if (typeof text !== 'string') throw new TypeError('Text harus string')
    return this.#add(AIRichBuilder.newLayout('Single', { text, __typename: 'GenAIMetadataTextPrimitive' }), { messageType: 2, messageText: text }, place)
  }

  addTip(text: string, place: PlaceOptions = {}): this {
    if (typeof text !== 'string') throw new TypeError('Text harus string')
    return this.#add(AIRichBuilder.newLayout('Single', { text: 'ⓘ ' + text, __typename: 'GenAIMetadataTextPrimitive' }), { messageType: 2, messageText: text }, place)
  }

  /** Blok kode dengan highlight (javascript, typescript, python, java, c, cpp, go, rust, php, bash, sql, css, html, json). */
  addCode(language: string, code: string, place: PlaceOptions = {}): this {
    if (typeof language !== 'string' || typeof code !== 'string') throw new TypeError('Language dan code harus string')
    const meta = tokenizeCode(code, language)
    const section = AIRichBuilder.newLayout('Single', { language, code_blocks: meta.unified_codeBlock, __typename: 'GenAICodeUXPrimitive' })
    return this.#add(section, [{ messageType: AI_RICH_SUBMESSAGE.CODE, codeMetadata: { codeLanguage: language, codeBlocks: meta.codeBlock } }], place)
  }

  /** Tabel: array baris, baris pertama = header. Sel boleh memuat entitas inline. */
  addTable(table: AIRichTable, options: ExtractOptions & PlaceOptions = {}): this {
    if (!Array.isArray(table) || !table.length || !table.every((r) => Array.isArray(r) && r.every((c) => typeof c === 'string'))) throw new TypeError('Tabel harus array bersarang berisi string (baris pertama = header)')
    const { id, replace, insertAt, ...extract } = options
    const [header, ...rest] = table as [string[], ...string[][]]
    const width = Math.max(header.length, ...rest.map((r) => r.length))
    const pad = (r: string[]): string[] => [...r, ...Array<string>(width - r.length).fill('')]
    const rows = [{ is_header: true, cells: pad(header) }, ...rest.map((r) => ({ is_header: false, cells: pad(r) }))].map((row) => {
      const cells = row.cells.map((c) => extractInlineEntities(c, extract))
      const withEntities = cells.some((c) => c.inline_entities.length)
      return { ...row, ...(withEntities && { markdown_cells: cells.map((c) => ({ text: c.text, ...(c.inline_entities.length && { inline_entities: c.inline_entities }) })) }) }
    })
    const section = AIRichBuilder.newLayout('Single', { rows, __typename: 'GenATableUXPrimitive' })
    const sub = { messageType: AI_RICH_SUBMESSAGE.TABLE, tableMetadata: { title: '', rows: rows.map((r) => ({ items: r.cells, ...(r.is_header && { isHeading: true }) })) } }
    return this.#add(section, [sub], { id, replace, insertAt })
  }

  addMap(places: AIRichMapPlace[], options: { center?: { latitude: number; longitude: number }; latitudeDelta?: number; longitudeDelta?: number; showInfoList?: boolean; motivation?: string; staticMapUrl?: string; staticMapDarkUrl?: string } & PlaceOptions = {}): this {
    if (!Array.isArray(places) || !places.length) throw new TypeError('addMap butuh minimal satu tempat dengan latitude dan longitude')
    const points = places.map((p, i) => {
      const latitude = Number(p.latitude)
      const longitude = Number(p.longitude)
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new TypeError(`tempat ${i} butuh latitude dan longitude numerik`)
      return { ...p, latitude, longitude, annotationNumber: i + 1 }
    })
    const mid = (k: 'latitude' | 'longitude'): number => points.reduce((s, p) => s + p[k], 0) / points.length
    const { id, replace, insertAt } = options
    const sub = {
      messageType: AI_RICH_SUBMESSAGE.MAP,
      mapMetadata: {
        centerLatitude: Number(options.center?.latitude ?? mid('latitude')), centerLongitude: Number(options.center?.longitude ?? mid('longitude')),
        latitudeDelta: Number(options.latitudeDelta ?? AI_RICH_MAP_DELTA), longitudeDelta: Number(options.longitudeDelta ?? AI_RICH_MAP_DELTA),
        showInfoList: options.showInfoList ?? true,
        annotations: points.map((p) => ({ annotationNumber: p.annotationNumber, latitude: p.latitude, longitude: p.longitude, title: p.title ?? p.name ?? '', body: p.body ?? p.description ?? p.address ?? '' })),
      },
    }
    const section = AIRichBuilder.newLayout('Single', {
      map_query_status: 'FETCHED',
      ...(options.staticMapUrl && { static_map: { default_url: options.staticMapUrl, dark_theme_url: options.staticMapDarkUrl ?? options.staticMapUrl, __typename: 'GenAIMapItemStaticMap' } }),
      ...(options.motivation && { motivation: options.motivation }),
      items: points.map((p) => ({ id: String(p.id ?? p.annotationNumber), name: p.title ?? p.name ?? '', description: p.body ?? p.description ?? '', image_url: p.imageUrl ?? '', item_type: p.itemType ?? 'PLACE', address: { latitude: p.latitude, longitude: p.longitude, ...(p.address && { street_address: p.address }) }, __typename: 'GenAIPlaceDetailsItem' })),
      __typename: 'GenAIMapPrimitive',
    })
    return this.#add(section, [sub], { id, replace, insertAt })
  }

  /** Daftar sumber/referensi. Item: `{ url, title, subtitle?, icon? }` atau `[icon, url, title, subtitle]`. */
  addSource(sources: Array<{ url: string; title?: string; subtitle?: string; icon?: string; favicon?: string } | string[]>, place: PlaceOptions = {}): this {
    if (!Array.isArray(sources) || !sources.length) throw new TypeError('Sources harus array tidak kosong')
    const norm = sources.map((s) => (Array.isArray(s) ? { icon: s[0] ?? '', url: s[1] ?? '', title: s[2] ?? '', subtitle: s[3] ?? '' } : { icon: s.favicon ?? s.icon ?? '', url: s.url ?? '', title: s.title ?? '', subtitle: s.subtitle ?? '' }))
    const items = norm.map(async (s) => ({ source_type: 'THIRD_PARTY', source_display_name: s.title, source_subtitle: s.subtitle, source_url: s.url, favicon: { url: s.icon ? await this.#media(s.icon) : '', mime_type: 'image/jpeg', width: 16, height: 16 } }))
    return this.#add(AIRichBuilder.newLayout('Single', { sources: items, __typename: 'GenAISearchResultPrimitive' }), this.#alert('GenAISearchResultPrimitive'), place)
  }

  addReels(reels: Array<{ videoUrl?: string; url?: string; thumbnailUrl?: string; thumbnail?: string; profileIconUrl?: string; profile?: string; username?: string; title?: string; reels_title?: string; likes_count?: number; shares_count?: number; view_count?: number; reel_source?: string; verified?: boolean }>, place: PlaceOptions = {}): this {
    const list = Array.isArray(reels) ? reels : [reels]
    if (!list.length || !list.every(isPlainObject)) throw new TypeError('Reels harus objek atau array objek')
    const items = list.map(async (r) => ({ r, avatar: r.profileIconUrl ?? r.profile ? await this.#media((r.profileIconUrl ?? r.profile)!) : '', thumb: r.thumbnailUrl ?? r.thumbnail ? await this.#media((r.thumbnailUrl ?? r.thumbnail)!) : '' }))
    const section = AIRichBuilder.newLayout('HScroll', items.map(async (p) => {
      const { r, avatar, thumb } = await p
      return { reels_url: r.videoUrl ?? r.url ?? '', thumbnail_url: thumb, creator: r.username ?? r.title ?? '', avatar_url: avatar, reels_title: r.reels_title ?? r.title ?? '', likes_count: r.likes_count ?? 0, shares_count: r.shares_count ?? 0, view_count: r.view_count ?? 0, reel_source: r.reel_source ?? 'IG', is_verified: !!r.verified, __typename: 'GenAIReelPrimitive' }
    }))
    const sub = { messageType: AI_RICH_SUBMESSAGE.CONTENT_ITEMS, contentItemsMetadata: { contentType: 1, itemsMetadata: items.map(async (p) => { const { r, avatar, thumb } = await p; return { reelItem: { title: r.username ?? '', profileIconUrl: avatar, thumbnailUrl: thumb, videoUrl: r.videoUrl ?? r.url ?? '' } } }) } }
    return this.#add(section, [sub], place)
  }

  /** Satu atau beberapa gambar (URL http(s), atau Buffer/path bila `resolveMedia` tersedia). */
  addImage(image: string | Uint8Array | Array<string | Uint8Array>, options: { width?: number; height?: number; status?: string; update_text?: string } & PlaceOptions = {}): this {
    const list = Array.isArray(image) ? image : [image]
    if (!list.length || !list.every((v) => typeof v === 'string' || isBytes(v))) throw new TypeError('image harus string | Buffer | array dari keduanya')
    const { id, replace, insertAt, width, height, status = 'READY', update_text } = options
    if (id && list.length !== 1) throw new ContentValidationError('Satu id tidak bisa untuk banyak gambar')
    const urls = list.map((v) => this.#media(v, 'image'))
    const sections = urls.map((u) => AIRichBuilder.newLayout('Single', { media: u.then((url) => ({ url, mime_type: 'image/png', width, height })), imagine_type: 'IMAGE', status: { status, update_text }, __typename: 'GenAIImaginePrimitive' }))
    const sub = { messageType: AI_RICH_SUBMESSAGE.GRID_IMAGE, gridImageMetadata: { gridImageUrl: urls[0]!.then((u) => ({ imagePreviewUrl: u })), imageUrls: urls.map((u) => u.then((url) => ({ imagePreviewUrl: url, imageHighResUrl: url, sourceUrl: url }))) } }
    return this.#add(sections, sub, { id, replace, insertAt })
  }

  /** Rumus LaTeX (jalur submessage lama). `expressions[].url` = gambar rumus yang sudah dirender. */
  addLatex(text: string, expressions: Array<{ latexExpression: string; url: string; width?: number; height?: number; fontHeight?: number; imageTopPadding?: number; imageLeadingPadding?: number; imageBottomPadding?: number; imageTrailingPadding?: number }>, place: PlaceOptions = {}): this {
    if (typeof text !== 'string' || !Array.isArray(expressions) || !expressions.length) throw new TypeError('addLatex butuh teks dan minimal satu ekspresi')
    return this.addSubmessage({ messageType: AI_RICH_SUBMESSAGE.LATEX, latexMetadata: { text, expressions } }, place)
  }

  /** GIF/gambar dinamis berurl (jalur submessage lama). `type`: `gif` (default) atau `image`. */
  addDynamic(media: { url: string; type?: 'gif' | 'image'; loopCount?: number; version?: number }, place: PlaceOptions = {}): this {
    if (!media || typeof media.url !== 'string' || !/^https?:\/\//i.test(media.url)) throw new TypeError('addDynamic butuh url http(s)')
    const dynamicMetadata = { type: media.type === 'image' ? 1 : 2, version: media.version ?? 1, url: media.url, ...(media.loopCount !== undefined && { loopCount: media.loopCount }) }
    return this.addSubmessage({ messageType: AI_RICH_SUBMESSAGE.DYNAMIC, dynamicMetadata }, place)
  }

  /** Gambar sebaris dengan keterangan/perataan (jalur submessage lama). `alignment`: leading | trailing | center. */
  addInlineImage(image: { url: string; text?: string; alignment?: 'leading' | 'trailing' | 'center'; tapLinkUrl?: string }, place: PlaceOptions = {}): this {
    if (!image || typeof image.url !== 'string' || !/^https?:\/\//i.test(image.url)) throw new TypeError('addInlineImage butuh url http(s)')
    const alignment = { leading: 0, trailing: 1, center: 2 }[image.alignment ?? 'leading']
    return this.addSubmessage({ messageType: AI_RICH_SUBMESSAGE.INLINE_IMAGE, imageMetadata: { imageUrl: { imagePreviewUrl: image.url, imageHighResUrl: image.url }, imageText: image.text ?? '', alignment, ...(image.tapLinkUrl && { tapLinkUrl: image.tapLinkUrl }) } }, place)
  }

  /** Pil saran lanjutan (prompt). */
  addSuggest(suggestion: string | string[], options: { scroll?: boolean; layout?: string } & PlaceOptions = {}): this {
    const list = Array.isArray(suggestion) ? suggestion : [suggestion]
    if (!list.length || !list.every((v) => typeof v === 'string')) throw new TypeError('Suggestion harus string atau array string')
    const pills = list.map((text) => ({ prompt_text: text, prompt_type: 'SUGGESTED_PROMPT', __typename: 'GenAIFollowUpSuggestionPillPrimitive' }))
    const type = options.layout ?? (pills.length === 1 ? 'Single' : (options.scroll ?? true) ? 'HScroll' : 'ActionRow')
    const section = AIRichBuilder.newLayout(type, type === 'Single' ? pills[0] : pills, { __typename: AI_RICH_SECTION_TYPENAME })
    return this.#add(section, this.#alert('GenAIFollowUpSuggestionPillPrimitive'), options)
  }

  /** Tombol aksi kaki (CTA). */
  addFooterAction(action: { text?: string; cta_text?: string; type?: string; cta_type?: string; url?: string; cta_url?: string } | Array<{ text?: string; type?: string; url?: string }>, options: { layout?: string } & PlaceOptions = {}): this {
    const list = Array.isArray(action) ? action : [action]
    const items = list.map((a: any) => ({ __typename: 'GenAIFooterActionPrimitive', cta_text: a.text ?? a.cta_text ?? '', cta_type: a.type ?? a.cta_type ?? 'OPEN_FULL_VIEW', cta_url: a.url ?? a.cta_url ?? '' }))
    const section = AIRichBuilder.newLayout(options.layout ?? (Array.isArray(action) ? 'HScroll' : 'Single'), Array.isArray(action) ? items : items[0])
    return this.#add(section, this.#alert('GenAIFooterActionPrimitive'), options)
  }

  /** Pintu keluar untuk primitive lain (mis. widget, Bloks, HTML): berikan section view-model mentah. */
  addSection(section: Json | Json[], options: { submessage?: Json | Json[]; text?: string } & PlaceOptions = {}): this {
    const { submessage, text, ...place } = options
    const paired = submessage !== undefined ? submessage : text !== undefined ? { messageType: 2, messageText: String(text) } : undefined
    return this.#add(section, paired, place)
  }

  /** Tambah submessage mentah (jalur lama) tanpa section. */
  addSubmessage(submessage: Json | Json[], place: PlaceOptions = {}): this {
    const items = Array.isArray(submessage) ? submessage : [submessage]
    if (!items.length || !items.every(isPlainObject)) throw new ContentValidationError('Submessage harus objek biasa')
    if (has(place.id) && items.length !== 1) throw new ContentValidationError('Satu id hanya untuk satu submessage')
    this.#dropSignature()
    return this.#place(items.map((it, i) => this.#node(i === 0 ? place.id : null, null, it)), place)
  }

  /** Hapus blok ber-id. */
  delete(target: AIRichTarget): this {
    this.#dropSignature()
    const { index } = this.#resolveIndex(target)
    const [old] = this.#nodes.splice(index, 1)
    if (old) this.#unregister(old)
    return this
  }

  // ---- manajemen node ----

  hasId(id: string): boolean { return typeof id === 'string' && this.#ids.has(id) }
  /** Id blok sesuai urutan di pesan. */
  getIds(): string[] { return this.#nodes.filter((n) => n.id).map((n) => n.id!) }
  peek(id: string): { id: string | null; section: Json | null; submessage: Json | null } | null {
    const n = this.#ids.get(id)
    return n ? { id: n.id, section: n.section, submessage: n.submessage } : null
  }
  get sections(): Json[] { return this.#nodes.filter((n) => n.section).map((n) => n.section!) }
  get length(): number { return this.#nodes.length }

  #node(id: string | null | undefined, section: Json | null, submessage: Json | null): Node { return { id: id ?? null, section, submessage } }

  #resolveTarget(target: AIRichTarget): { id: string; offset: number } {
    if (Array.isArray(target)) {
      const [id, offset = 0] = target
      if (typeof id !== 'string' || !id || !Number.isInteger(offset)) throw new ContentValidationError('Target harus id atau [id, offset]', { target })
      return { id, offset }
    }
    if (typeof target !== 'string' || !target) throw new ContentValidationError('Target harus id tidak kosong atau [id, offset]', { target })
    return { id: target, offset: 0 }
  }

  #resolveIndex(target: AIRichTarget): { id: string; offset: number; index: number } {
    const { id, offset } = this.#resolveTarget(target)
    const node = this.#ids.get(id)
    if (!node) throw new ItemNotFoundError(id, this.getIds())
    const index = this.#nodes.indexOf(node) + offset
    if (index < 0 || index >= this.#nodes.length) throw new InvalidTargetError(`Target "${id}" offset ${offset} di luar jangkauan (0-${this.#nodes.length - 1})`, { id, offset })
    return { id, offset, index }
  }

  #unregister(node: Node): void { if (node.id && this.#ids.get(node.id) === node) this.#ids.delete(node.id) }

  #place(newNodes: Node[], { id, replace, insertAt }: PlaceOptions): this {
    const hasReplace = has(replace)
    if (hasReplace && has(insertAt)) throw new ContentValidationError('replace dan insertAt tidak boleh bersamaan')
    if (has(id) && this.#ids.has(id!) && !(hasReplace && this.#resolveTarget(replace!).id === id)) throw new DuplicateIdError(id!)
    if (hasReplace) {
      if (newNodes.length !== 1) throw new ContentValidationError('replace hanya untuk tepat satu blok')
      const target = this.#resolveIndex(replace!)
      const old = this.#nodes[target.index]!
      const fresh = newNodes[0]!
      if (!fresh.id && old.id) fresh.id = old.id
      this.#unregister(old)
      this.#nodes.splice(target.index, 1, fresh)
    } else if (has(insertAt)) {
      // offset 0 = sesudah blok target, -1 = sebelumnya, 1 = dua posisi sesudahnya, dst.
      const { id: targetId, offset } = this.#resolveTarget(insertAt!)
      const node = this.#ids.get(targetId)
      if (!node) throw new ItemNotFoundError(targetId, this.getIds())
      const position = this.#nodes.indexOf(node) + 1 + offset
      if (position < 0 || position > this.#nodes.length) throw new InvalidTargetError(`Target "${targetId}" offset ${offset} di luar jangkauan`, { id: targetId, offset })
      this.#nodes.splice(position, 0, ...newNodes)
    } else this.#nodes.push(...newNodes)
    for (const n of newNodes) if (n.id) this.#ids.set(n.id, n)
    return this
  }

  #add(section: Json | Json[], submessage: Json | Json[] | undefined, place: PlaceOptions): this {
    this.#dropSignature()
    const sections = Array.isArray(section) ? section : [section]
    if (!sections.length || !sections.every(isPlainObject)) throw new ContentValidationError('Section harus objek biasa')
    const subs = submessage === undefined ? [] : Array.isArray(submessage) ? submessage : [submessage]
    if (!subs.every(isPlainObject)) throw new ContentValidationError('Submessage harus objek biasa')
    if (has(place.id) && sections.length !== 1) throw new ContentValidationError('Satu id hanya untuk satu blok', { id: place.id })
    if (subs.length && subs.length !== 1 && subs.length !== sections.length) throw new ContentValidationError('Jumlah section dan submessage harus cocok')
    const nodes = sections.map((s, i) => this.#node(i === 0 ? place.id : null, s, subs.length === 0 ? null : subs.length === 1 ? (i === 0 ? subs[0]! : null) : subs[i]!))
    return this.#place(nodes, place)
  }

  // ---- muat dari pesan yang ada ----

  /**
   * Muat respons rich yang sudah ada (pesan masuk) agar bisa diedit/diteruskan. Tanda tangan Meta ASLI dipertahankan
   * selama isi tidak diubah; perubahan apa pun menghapusnya.
   */
  loadFrom(msg: { message?: MessageContent } | MessageContent): this {
    const message: Json = (msg as any)?.message ?? msg
    const rich: Json | undefined = message?.botForwardedMessage?.message?.richResponseMessage ?? message?.richResponseMessage
    if (!rich) throw new AIRichError('richResponseMessage tidak ditemukan', 'NOT_RICH')
    const botMetadata: Json = message?.messageContextInfo?.botMetadata ?? {}
    this.#title = botMetadata.messageDisclaimerText ?? ''
    this.#contextInfo = structuredClone(rich.contextInfo ?? {})
    this.#signedUnified = null
    this.#signedVerification = null
    const subs: Json[] = Array.isArray(rich.submessages) ? structuredClone(rich.submessages) : []
    let sections: Json[] = []
    const data = rich.unifiedResponse?.data
    if (data?.length) {
      const raw = isBytes(data) ? Buffer.from(data) : Buffer.from(String(data), 'base64')
      const proofs: Json[] = botMetadata.verificationMetadata?.proofs ?? []
      if (raw.length && proofs.some((p) => isParsableCertificateChain(p?.certificateChain))) {
        this.#signedUnified = raw
        this.#signedVerification = structuredClone(botMetadata.verificationMetadata)
      }
      try {
        const parsed = JSON.parse(raw.toString('utf8'))
        if (Array.isArray(parsed?.sections)) sections = structuredClone(parsed.sections)
        if (parsed?.response_id) this.#responseId = parsed.response_id
      } catch { /* unifiedResponse bukan JSON: pakai submessages saja */ }
    }
    this.#nodes = []
    this.#ids = new Map()
    for (let i = 0; i < Math.max(sections.length, subs.length); i++) this.#nodes.push(this.#node(null, sections[i] ?? null, subs[i] ?? null))
    this.#extraPayload = {}
    for (const [k, v] of Object.entries(message)) if (!['messageContextInfo', 'botForwardedMessage', 'richResponseMessage'].includes(k)) this.#extraPayload[k] = structuredClone(v)
    return this
  }

  // ---- build ----

  /** Susun isi pesan (`MessageContent`) siap kirim. Tidak pernah memasang tanda tangan buatan. */
  async build(options: AIRichBuildOptions = {}): Promise<MessageContent> {
    const { forwarded = true, forwardWrapper = true, forwardingScore = 1, botJid = META_AI_BOT_JID, botEntryPointOrigin = BOT_ENTRY_POINT_META_AI_FORWARD, messageSharing = true, notification = false, disclaimerText = '', includesUnifiedResponse = true, includesSubmessages = true } = options
    const forward = forwarded
      ? { forwardingScore, isForwarded: true, forwardedAiBotMessageInfo: { botJid }, forwardOrigin: FORWARD_ORIGIN_META_AI, ...(messageSharing && { botMessageSharingInfo: { botEntryPointOrigin, forwardScore: forwardingScore } }) }
      : {}
    const sections = await resolveDeep([...this.sections, ...(this.#footer ? [AIRichBuilder.newLayout('Single', { text: this.#footer, __typename: 'GenAIMetadataTextPrimitive' })] : [])])
    const footerSections = await resolveDeep(this.#footerSections)
    const embedded = await resolveDeep(this.#embeddedScreens)
    const submessages = await resolveDeep(this.#nodes.filter((n) => n.submessage).map((n) => n.submessage!))
    if (this.#opts.dynamic && !this.#signedUnified) { this.refreshResponseId(); this.refreshBotResponseId() }

    const unified = includesUnifiedResponse
      ? this.#signedUnified ?? Buffer.from(stringifyEscaped({ response_id: this.#responseId, ...this.#responseMeta, sections, ...(footerSections.length && { footer_sections: footerSections }), ...(embedded.length && { embedded_screens: embedded }) }), 'utf8')
      : Buffer.alloc(0)
    const richResponseMessage = {
      messageType: 1,
      submessages: includesSubmessages ? submessages : [],
      unifiedResponse: { data: unified },
      contextInfo: { ...forward, ...options.contextInfo, ...this.#contextInfo },
    }
    return {
      messageContextInfo: {
        deviceListMetadata: {},
        deviceListMetadataVersion: 2,
        botMetadata: {
          ...(this.#title && { messageDisclaimerText: this.#title }),
          ...(notification && { sessionTransparencyMetadata: { ...(disclaimerText && { disclaimerText }), hcaId: `hca_${Date.now()}`, sessionTransparencyType: 1 } }),
          ...(this.#signedVerification && { verificationMetadata: this.#signedVerification }),
          botResponseId: this.#botResponseId,
          ...this.#botMetadataExtra,
        },
      },
      ...this.#extraPayload,
      ...(forwardWrapper ? { botForwardedMessage: { message: { richResponseMessage } } } : { richResponseMessage }),
    } as MessageContent
  }

  /** Susun pesan EDIT untuk respons rich yang sudah terkirim (`key` harus milik sendiri). */
  async buildEdit(key: { remoteJid?: string | null; id?: string | null }, options: AIRichBuildOptions & { content?: MessageContent } = {}): Promise<MessageContent> {
    const { content, ...rest } = options
    const edited = content ?? (await this.build(rest))
    const protocolMessage = { key: { ...key, fromMe: true }, type: PROTOCOL_TYPE.MESSAGE_EDIT, editedMessage: edited, timestampMs: Date.now() }
    return (rest.forwardWrapper === false ? { protocolMessage } : { botForwardedMessage: { message: { protocolMessage } } }) as MessageContent
  }
}
