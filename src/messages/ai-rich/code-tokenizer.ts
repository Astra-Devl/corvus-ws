/** Highlight sederhana untuk blok kode (tanpa dependensi). Tipe: 0 default, 1 keyword, 2 method, 3 string, 4 angka, 5 komentar. */
export type CodeHighlight = 0 | 1 | 2 | 3 | 4 | 5

export interface CodeToken {
  codeContent: string
  highlightType: CodeHighlight
}

export interface TokenizedCode {
  codeBlock: CodeToken[]
  unified_codeBlock: Array<{ content: string; type: string }>
}

const KEYWORDS: Record<string, Set<string>> = Object.fromEntries(
  Object.entries({"javascript": "break case catch continue debugger delete do else finally for function if in instanceof new return switch this throw try typeof var void while with true false null undefined class const let super extends export import yield static constructor async await get set of from default", "typescript": "abstract any as asserts bigint boolean declare enum implements infer interface is keyof module namespace never readonly require number object override private protected public satisfies string symbol type unknown using", "python": "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self print", "java": "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null var record", "c": "auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while NULL", "cpp": "alignas alignof and asm auto bool break case catch char class const constexpr continue decltype default delete do double else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept nullptr operator private protected public register return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void volatile while", "go": "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil", "rust": "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while", "php": "abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends final finally fn for foreach function global if implements include instanceof interface isset list namespace new or print private protected public require return static switch throw trait try unset use var while yield true false null", "bash": "if then else elif fi for while until do done case esac function in select break continue return export readonly local declare echo", "sql": "select from where insert into values update set delete create table alter drop index join inner left right outer on group by order having limit offset and or not null as distinct union primary key foreign references default", "css": "", "html": "", "json": "true false null"} as Record<string, string>).map(([k, v]) => [k, new Set(v.split(' ').filter(Boolean))]),
)
const ALIASES: Record<string, string> = {"js": "javascript", "ts": "typescript", "py": "python", "sh": "bash", "shell": "bash", "c++": "cpp", "golang": "go", "rs": "rust", "mjs": "javascript", "jsx": "javascript", "tsx": "typescript"}
const TYPE_NAMES = ['DEFAULT', 'KEYWORD', 'METHOD', 'STR', 'NUMBER', 'COMMENT'] as const

export function tokenizeCode(code: string, language = 'javascript'): TokenizedCode {
  let lang = language.trim().toLowerCase()
  lang = ALIASES[lang] ?? lang
  if (!lang || lang === 'txt' || lang === 'text' || lang === 'plaintext') {
    return { codeBlock: [{ codeContent: code, highlightType: 0 }], unified_codeBlock: [{ content: code, type: 'DEFAULT' }] }
  }
  const keywords = lang === 'typescript' ? new Set([...KEYWORDS.javascript!, ...KEYWORDS.typescript!]) : (KEYWORDS[lang] ?? new Set<string>())
  const sqlLike = lang === 'sql'
  const tokens: CodeToken[] = []
  const push = (content: string, type: CodeHighlight): void => {
    if (!content) return
    const last = tokens[tokens.length - 1]
    if (last && last.highlightType === type) last.codeContent += content
    else tokens.push({ codeContent: content, highlightType: type })
  }
  const ident = (ch: string): boolean => (lang === 'css' ? /[A-Za-z0-9_$-]/ : lang === 'html' ? /[A-Za-z0-9_$:-]/ : /[A-Za-z0-9_$]/).test(ch)
  const hashComment = ['python', 'bash', 'php'].includes(lang)
  let i = 0
  while (i < code.length) {
    const c = code[i]!
    if (/\s/.test(c)) {
      const s = i
      while (i < code.length && /\s/.test(code[i]!)) i++
      push(code.slice(s, i), 0)
      continue
    }
    if (c === '/' && code[i + 1] === '*') {
      const s = i
      const close = code.indexOf('*/', i + 2)
      i = close < 0 ? code.length : close + 2
      push(code.slice(s, i), 5)
      continue
    }
    if ((c === '/' && code[i + 1] === '/' && lang !== 'bash') || (c === '#' && hashComment) || (c === '-' && code[i + 1] === '-' && sqlLike)) {
      const s = i
      while (i < code.length && code[i] !== '\n') i++
      push(code.slice(s, i), 5)
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      const s = i
      i++
      while (i < code.length) {
        if (code[i] === '\\' && i + 1 < code.length) i += 2
        else if (code[i] === c) { i++; break }
        else i++
      }
      push(code.slice(s, i), 3)
      continue
    }
    if (/[0-9]/.test(c)) {
      const s = i
      while (i < code.length && /[0-9._xa-fA-F]/.test(code[i]!)) i++
      push(code.slice(s, i), 4)
      continue
    }
    if (/[A-Za-z_$]/.test(c)) {
      const s = i
      while (i < code.length && ident(code[i]!)) i++
      const word = code.slice(s, i)
      let type: CodeHighlight = 0
      if (keywords.has(sqlLike ? word.toLowerCase() : word)) type = 1
      else if (lang === 'css') {
        let j = i
        while (j < code.length && /\s/.test(code[j]!)) j++
        if (code[j] === ':') type = 1
      } else if (lang === 'html') {
        let p = s - 1
        while (p >= 0 && /\s/.test(code[p]!)) p--
        if (code[p] === '<' || (code[p] === '/' && code[p - 1] === '<')) type = 1
      }
      if (type === 0) {
        let j = i
        while (j < code.length && /\s/.test(code[j]!)) j++
        if (code[j] === '(') type = 2
      }
      push(word, type)
      continue
    }
    push(c, 0)
    i++
  }
  return { codeBlock: tokens, unified_codeBlock: tokens.map((t) => ({ content: t.codeContent, type: TYPE_NAMES[t.highlightType] })) }
}
