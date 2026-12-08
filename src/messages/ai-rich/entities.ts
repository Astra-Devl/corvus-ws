/**
 * Entitas inline untuk teks AI Rich.
 *   [label](https://url)    tautan tepercaya        [label](!https://url)  tautan tidak tepercaya
 *   [label](>deeplink)      deeplink                [](https://sumber)     sitasi bernomor
 *   [rumus|w|h|font|pad](https://gambar-latex)  — ganti `(` dengan `<` ... `>` untuk latex: [rumus]<url>
 */
export interface InlineEntity {
  key: string
  metadata: Record<string, unknown>
}

export interface ExtractedText {
  text: string
  inline_entities: InlineEntity[]
}

export interface ExtractOptions {
  hyperlink?: boolean
  citation?: boolean
  latex?: boolean
  deeplink?: boolean
}

export function extractInlineEntities(text: string, options: ExtractOptions = {}): ExtractedText {
  const { hyperlink = true, citation = true, latex = true, deeplink = true } = options
  const entities: InlineEntity[] = []
  const stack: number[] = []
  let result = ''
  let last = 0
  let citationIndex = 1
  let hyperlinkIndex = 0
  let latexIndex = 0
  let deeplinkIndex = 0

  for (let i = 0; i < text.length; i++) {
    if (text[i] === '[' && text[i - 1] !== '\\') {
      stack.push(i)
      continue
    }
    if (text[i] !== ']' || text[i - 1] === '\\') continue
    const start = stack.pop() // selalu lepas pasangan `[`, walau bukan awal tautan
    if (start === undefined || (text[i + 1] !== '(' && text[i + 1] !== '<')) continue
    const open = text[i + 1]!
    const close = open === '(' ? ')' : '>'
    let end = i + 2
    let depth = 1
    while (end < text.length && depth) {
      if (text[end] === open && text[end - 1] !== '\\') depth++
      else if (text[end] === close && text[end - 1] !== '\\') depth--
      end++
    }
    if (depth) continue
    const raw = text.slice(start + 1, i).trim()
    let url = text.slice(i + 2, end - 1).trim()
    let tag: string
    let entity: InlineEntity

    if (open === '<') {
      if (!latex) continue
      const [expr = '', width, height, fontHeight, padding] = raw.split('|')
      const key = `CORVUS_LATEX_${latexIndex++}`
      tag = `{{${key}}}${expr || 'image'}{{/${key}}}`
      entity = { key, metadata: { latex_expression: expr, latex_image: { url, width: Number(width) || 100, height: Number(height) || 100 }, font_height: Number(fontHeight) || 83.333333333333, padding: Number(padding) || 15, __typename: 'GenAILatexItem' } }
    } else if (raw) {
      const isDeeplink = url.startsWith('>')
      if (isDeeplink) url = url.slice(1)
      if (isDeeplink ? !deeplink : !hyperlink) continue
      if (isDeeplink) {
        const key = `CORVUS_DEEPLINK_${deeplinkIndex++}`
        tag = `{{${key}}}${url}{{/${key}}}`
        entity = { key, metadata: { deeplink_url: url, text: raw, __typename: 'GenAIDeeplinkItem' } }
      } else {
        const trusted = !url.startsWith('!')
        if (!trusted) url = url.slice(1)
        const key = `CORVUS_HYPERLINK_${hyperlinkIndex++}`
        tag = `{{${key}}}${url}{{/${key}}}`
        entity = { key, metadata: { display_name: raw, is_trusted: trusted, url, __typename: 'GenAIInlineLinkItem' } }
      }
    } else {
      if (!citation) continue
      const key = `CORVUS_CITATION_${citationIndex - 1}`
      tag = `{{${key}}}${url}{{/${key}}}`
      entity = { key, metadata: { reference_id: citationIndex++, reference_url: url, reference_title: url, reference_display_name: url, sources: [], __typename: 'GenAISearchCitationItem' } }
    }
    result += text.slice(last, start) + tag
    last = end
    entities.push(entity)
    i = end - 1
  }
  result += text.slice(last)
  return { text: result, inline_entities: entities }
}
