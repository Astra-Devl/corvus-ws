import { MessageError } from '../core/errors.js'
import type { InteractiveButton } from './button-types.js'
import type { MessageInput } from './generate-message.js'

/**
 * Rich Message: HTML dasar → teks berformat WhatsApp (atau pesan interaktif dengan tombol link).
 *
 * Tag yang didukung: `<b>/<strong>`, `<i>/<em>`, `<s>/<strike>/<del>`, `<code>`, `<pre>`, `<a href>`,
 * `<ul>/<ol>/<li>`, `<br>`, `<p>/<div>`, `<h1>-<h6>` (dicetak tebal), `<blockquote>`, `<hr>`.
 * Tag lain dibuang (isinya tetap dipertahankan). Tanpa dependensi eksternal.
 */

// ---- pohon HTML sederhana ---------------------------------------------------------------

interface TextNode {
  type: 'text'
  value: string
}
interface ElementNode {
  type: 'element'
  tag: string
  attrs: Record<string, string>
  children: HtmlNode[]
}
type HtmlNode = TextNode | ElementNode

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr'])
/** Isi tag ini tidak ditampilkan sama sekali. */
const DROP_TAGS = new Set(['script', 'style', 'head', 'title', 'template', 'noscript'])

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', hellip: '…',
  mdash: '—', ndash: '–', bull: '•', laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
}

/** Dekode entity HTML (`&amp;`, `&#39;`, `&#x1F600;`, dst.). Entity tak dikenal dibiarkan apa adanya. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  for (let m = re.exec(source); m; m = re.exec(source)) {
    attrs[m[1]!.toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

/** Parser toleran: tag tak berpasangan dan tag penutup nyasar tidak melempar error. */
function parseHtml(html: string): ElementNode {
  const root: ElementNode = { type: 'element', tag: '#root', attrs: {}, children: [] }
  const stack: ElementNode[] = [root]
  const top = (): ElementNode => stack[stack.length - 1]!
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9]*)\s*>|<([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>|([^<]+|<)/g
  let dropDepth = 0

  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m[0].startsWith('<!--')) continue
    if (m[1]) {
      const tag = m[1].toLowerCase()
      const at = stack.map((n) => n.tag).lastIndexOf(tag)
      if (at > 0) {
        if (DROP_TAGS.has(tag)) dropDepth = Math.max(dropDepth - 1, 0)
        stack.length = at
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase()
      if (dropDepth > 0 && !DROP_TAGS.has(tag)) continue
      const node: ElementNode = { type: 'element', tag, attrs: parseAttrs(m[3] ?? ''), children: [] }
      top().children.push(node)
      if (!VOID_TAGS.has(tag) && m[4] !== '/') {
        stack.push(node)
        if (DROP_TAGS.has(tag)) dropDepth++
      }
    } else if (m[5] !== undefined && dropDepth === 0) {
      top().children.push({ type: 'text', value: decodeHtmlEntities(m[5]) })
    }
  }
  return root
}

// ---- render ke format WhatsApp ----------------------------------------------------------

export interface RichLink {
  text: string
  url: string
}

export interface RichRenderResult {
  /** Teks berformat WhatsApp. */
  text: string
  /** Semua `<a href>` yang ditemukan (berurutan, tanpa duplikat URL). */
  links: RichLink[]
}

export interface RichRenderOptions {
  /**
   * `inline` (default): tautan ditulis `teks (url)`. `text-only`: hanya teksnya (cocok bila link dijadikan
   * tombol). Tautan `mailto:`/`tel:`/`javascript:` ikut dicatat hanya bila skemanya http(s), mailto, atau tel.
   */
  linkMode?: 'inline' | 'text-only'
  /** Penanda daftar tak berurut (default `•`). */
  bullet?: string
}

type Marker = '*' | '_' | '~' | '`'
interface Ctx {
  markers: ReadonlySet<Marker>
  pre: boolean
  listDepth: number
}

const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'ul', 'ol', 'li', 'blockquote', 'pre', 'table', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr'])
const SAFE_URL = /^(https?:|mailto:|tel:)/i

const wrap = (marker: Marker, inner: string, ctx: Ctx): string => {
  if (ctx.markers.has(marker)) return inner // penanda yang sama tidak boleh bersarang
  // WhatsApp hanya memformat bila penanda menempel pada teks: spasi dipindah ke luar penanda
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!
  return m[2] ? `${m[1]}${marker}${m[2]}${marker}${m[3]}` : inner
}


/** Lebar tampilan kasar: karakter CJK/emoji dihitung 2 kolom. */
function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0)!
    width += code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || code >= 0x1f300) ? 2 : 1
  }
  return width
}

const PLAIN_CTX: Ctx = { markers: new Set<Marker>(['*', '_', '~', '`']), pre: false, listDepth: 0 }

/** `<table>` → blok monospace berkolom rata (WhatsApp tidak punya tabel asli untuk bot biasa). */
function renderTable(node: ElementNode, opts: Required<RichRenderOptions>, links: RichLink[]): string {
  const rows: Array<{ cells: string[]; heading: boolean }> = []
  let caption = ''
  const cellText = (n: ElementNode): string => renderChildren(n.children, PLAIN_CTX, opts, links).replace(/\s+/g, ' ').trim()
  const collect = (nodes: HtmlNode[]): void => {
    for (const n of nodes) {
      if (n.type !== 'element') continue
      if (n.tag === 'caption') caption = cellText(n)
      else if (n.tag === 'thead' || n.tag === 'tbody' || n.tag === 'tfoot') collect(n.children)
      else if (n.tag === 'tr') {
        const cells = n.children.filter((c): c is ElementNode => c.type === 'element' && (c.tag === 'td' || c.tag === 'th'))
        if (cells.length > 0) rows.push({ cells: cells.map(cellText), heading: cells.every((c) => c.tag === 'th') })
      }
    }
  }
  collect(node.children)
  if (rows.length === 0) return ''

  const columns = Math.max(...rows.map((r) => r.cells.length))
  const widths = Array.from({ length: columns }, (_, i) => Math.max(...rows.map((r) => displayWidth(r.cells[i] ?? '')), 1))
  const line = (cells: string[]): string => widths.map((w, i) => { const c = cells[i] ?? ''; return c + ' '.repeat(w - displayWidth(c)) }).join(' | ').trimEnd()
  const out: string[] = []
  rows.forEach((row, i) => {
    out.push(line(row.cells))
    if (i === 0 && row.heading) out.push(widths.map((w) => '-'.repeat(w)).join('-+-'))
  })
  return `${caption ? `\n*${caption.replace(/\*/g, '')}*` : ''}\n\`\`\`\n${out.join('\n')}\n\`\`\`\n`
}

function renderChildren(nodes: HtmlNode[], ctx: Ctx, opts: Required<RichRenderOptions>, links: RichLink[]): string {
  let out = ''
  for (const node of nodes) {
    if (node.type === 'text') {
      out += ctx.pre ? node.value : node.value.replace(/[ \t\r\n\f]+/g, ' ')
      continue
    }
    const { tag } = node
    const withMarker = (marker: Marker): Ctx => ({ ...ctx, markers: new Set([...ctx.markers, marker]) })
    const inner = (c: Ctx = ctx): string => renderChildren(node.children, c, opts, links)

    switch (tag) {
      case 'b':
      case 'strong':
        out += wrap('*', inner(withMarker('*')), ctx)
        break
      case 'i':
      case 'em':
      case 'cite':
        out += wrap('_', inner(withMarker('_')), ctx)
        break
      case 's':
      case 'strike':
      case 'del':
        out += wrap('~', inner(withMarker('~')), ctx)
        break
      case 'code':
      case 'kbd':
      case 'samp':
        // monospace inline: tidak boleh memuat penanda lain di dalamnya
        out += ctx.pre ? inner() : wrap('`', inner({ ...ctx, markers: new Set<Marker>(['*', '_', '~', '`']) }), ctx)
        break
      case 'pre': {
        const body = renderChildren(node.children, { ...ctx, pre: true, markers: new Set<Marker>(['*', '_', '~', '`']) }, opts, links).replace(/^\n+|\s+$/g, '')
        out += `\n\`\`\`\n${body}\n\`\`\`\n`
        break
      }
      case 'table':
        out += renderTable(node, opts, links)
        break
      case 'a': {
        const href = (node.attrs.href ?? '').trim()
        const label = inner().trim()
        if (!href || !SAFE_URL.test(href)) {
          out += label
          break
        }
        const shown = label.replace(/^\*+|\*+$/g, '').trim()
        if (!links.some((l) => l.url === href)) links.push({ text: shown || href, url: href })
        const bare = href.replace(/^(mailto:|tel:)/i, '')
        out += opts.linkMode === 'text-only' ? label || bare : !label || shown === href || shown === bare ? bare : `${label} (${href})`
        break
      }
      case 'br':
        out += '\n'
        break
      case 'hr':
        out += '\n──────────\n'
        break
      case 'ul':
      case 'ol': {
        const items = node.children.filter((c): c is ElementNode => c.type === 'element' && c.tag === 'li')
        const start = Number.parseInt(node.attrs.start ?? '1', 10)
        const indent = '  '.repeat(ctx.listDepth)
        const lines = items.map((li, i) => {
          const mark = tag === 'ol' ? `${(Number.isFinite(start) ? start : 1) + i}.` : opts.bullet
          const body = renderChildren(li.children, { ...ctx, listDepth: ctx.listDepth + 1 }, opts, links).replace(/^\s+|\s+$/g, '')
          return `${indent}${mark} ${body}`
        })
        out += `\n${lines.join('\n')}\n`
        break
      }
      case 'li': // `<li>` di luar `<ul>/<ol>`
        out += `\n${opts.bullet} ${inner().trim()}\n`
        break
      case 'blockquote': {
        const body = inner().trim()
        out += `\n${body.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')}\n`
        break
      }
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
        out += `\n${wrap('*', inner(withMarker('*')).trim(), ctx)}\n`
        break
      case 'img': {
        const alt = (node.attrs.alt ?? '').trim()
        if (alt) out += alt
        break
      }
      default:
        out += BLOCK_TAGS.has(tag) ? `\n${inner()}\n` : inner()
    }
  }
  return out
}

/** Ubah HTML menjadi teks berformat WhatsApp plus daftar tautan yang ditemukan. */
export function renderRichHtml(html: string, options: RichRenderOptions = {}): RichRenderResult {
  if (typeof html !== 'string') throw new MessageError('"html" harus berupa string', { code: 'ERR_VALIDATION' })
  const opts: Required<RichRenderOptions> = { linkMode: options.linkMode ?? 'inline', bullet: options.bullet ?? '•' }
  const links: RichLink[] = []
  const raw = renderChildren(parseHtml(html).children, { markers: new Set(), pre: false, listDepth: 0 }, opts, links)
  const text = raw
    .replace(/[ \t]+\n/g, '\n') // spasi di ujung baris
    .replace(/\n[ \t]+(?=\S)/g, (m) => (m.length > 1 && /^\n {2,}/.test(m) ? m : '\n')) // spasi di awal baris, kecuali indentasi daftar
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s+|\s+$/g, '')
    .replace(/\u00a0/g, ' ')
  return { text, links }
}

/** Singkatan: hanya teks hasil `renderRichHtml`. */
export const htmlToWhatsApp = (html: string, options?: RichRenderOptions): string => renderRichHtml(html, options).text

// ---- pesan ------------------------------------------------------------------------------

export interface RichMessageInput {
  /** Isi HTML (lihat daftar tag di atas). */
  html: string
  /** Teks kaki (HTML juga diterima; hanya format teks yang dipakai). Hanya untuk mode interaktif. */
  footer?: string
  /** Judul header (mode interaktif). */
  title?: string
  /** Tombol tambahan (balas cepat, salin, telepon, ...). Menjadikan pesan interaktif. */
  buttons?: InteractiveButton[]
  /**
   * Ubah `<a href>` http(s) menjadi tombol URL (maks. 3). `true` = otomatis; angka = batas jumlah.
   * Teks tombol diambil dari teks tautan (maks. 25 karakter). Menjadikan pesan interaktif.
   */
  linkButtons?: boolean | number
  /** JID yang ditandai (`@mention`) di teks. */
  mentions?: string[]
}

const MAX_URL_BUTTONS = 3

/**
 * Bangun `MessageInput` dari HTML. Tanpa tombol → pesan teks; ada tombol/`linkButtons` → pesan
 * interaktif (native flow) dengan HTML sebagai isi.
 */
export function buildRichMessage(input: RichMessageInput): MessageInput {
  if (!input || typeof input.html !== 'string' || !input.html.trim()) throw new MessageError('"html" tidak boleh kosong', { code: 'ERR_VALIDATION' })

  const wantsLinkButtons = input.linkButtons === true || (typeof input.linkButtons === 'number' && input.linkButtons > 0)
  const { text, links } = renderRichHtml(input.html, { linkMode: wantsLinkButtons ? 'text-only' : 'inline' })
  if (!text) throw new MessageError('HTML tidak menghasilkan teks', { code: 'ERR_VALIDATION' })

  const limit = typeof input.linkButtons === 'number' ? Math.min(input.linkButtons, MAX_URL_BUTTONS) : MAX_URL_BUTTONS
  const linkButtons: InteractiveButton[] = wantsLinkButtons
    ? links
        .filter((l) => /^https?:/i.test(l.url))
        .slice(0, limit)
        .map((l) => ({ type: 'url' as const, text: l.text.length > 25 ? `${l.text.slice(0, 24)}…` : l.text, url: l.url }))
    : []
  const buttons = [...(input.buttons ?? []), ...linkButtons]

  if (buttons.length === 0) {
    return { text, ...(input.mentions && { mentions: input.mentions }) }
  }
  // tautan yang tidak jadi tombol (melebihi batas) tetap ditampilkan di isi pesan
  const overflow = wantsLinkButtons ? links.filter((l) => !linkButtons.some((b) => b.type === 'url' && b.url === l.url)) : []
  const body = overflow.length > 0 ? `${text}\n\n${overflow.map((l) => `${l.text}: ${l.url}`).join('\n')}` : text
  return {
    interactive: {
      body,
      ...(input.title && { header: { title: htmlToWhatsApp(input.title) } }),
      ...(input.footer && { footer: htmlToWhatsApp(input.footer, { linkMode: 'text-only' }) }),
      buttons,
    },
  }
}
