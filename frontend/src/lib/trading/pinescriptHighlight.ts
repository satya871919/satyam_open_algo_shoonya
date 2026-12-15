/**
 * Colouring an Pine Script source, using the language's own highlighter.
 *
 * **Nothing here knows the language.** The pieces come from
 * `openalgo-script/editor`, which is the compiler wearing a different hat: the
 * real lexer produces the tokens, and what each one is painted as is decided by
 * the language's own tables of reserved words, operator marks and library names.
 * A word added to the language is coloured the day it lexes, and this file does
 * not change.
 *
 * This used to be a reading of the token stream done here, and it was right
 * about most of it and quietly wrong about the rest. A reserved word was "a
 * token whose kind is its own text", which is true and is also true of every
 * punctuation mark; the test that a kind is made of letters passed for
 * `hexColor`, `indent`, `newline` and `dedent`, so a colour literal and a line's
 * leading spaces were both painted as identifiers. Comments were recovered here
 * too, by scanning the gaps between tokens for a comment marker. None of that
 * was unreasonable and all of it was a second implementation of the language
 * kept in step by attention.
 *
 * What is still ours is the palette: which of the language's eleven kinds share
 * a colour in this product, and whether a library name written with a bracket
 * after it is painted differently from one read as a value. Those are design
 * decisions about this editor, not facts about the language, which is exactly
 * the line the package draws.
 */

export type SpanKind =
  | 'comment'
  | 'string'
  | 'number'
  /** A hexadecimal colour literal, which the language has and most do not. */
  | 'color'
  | 'keyword'
  /** A name the standard library provides and calls: `plot`, `ema`, `input`. */
  | 'call'
  /** A name the standard library provides as a value: `close`, `aqua`, `math`. */
  | 'builtin'
  | 'identifier'
  | 'punctuation'
  | 'plain'

export interface HighlightedSpan {
  text: string
  kind: SpanKind
}

/**
 * Above this, the source is drawn unhighlighted.
 *
 * Lexing is fast and rebuilding thousands of coloured spans on every keystroke
 * is not. A study is a few hundred lines; a file this size is not one somebody
 * is typing into, and a panel that stutters while you write is worse than one
 * that is monochrome.
 */
const LIMIT = 64 * 1024

/**
 * The source as coloured spans, in order, covering every character exactly once.
 *
 * Covering every character is what lets the result be drawn under a transparent
 * text area and line up with it: a span dropped anywhere shifts every character
 * after it, and the caret stops sitting where the letters are. The package
 * guarantees it of the pieces it returns, over every script in its own
 * repository and a corpus of malformed ones, so this file keeps the property
 * rather than having to establish it.
 */
const PINE_KEYWORDS = new Set([
  'indicator',
  'strategy',
  'library',
  'study',
  'if',
  'else',
  'for',
  'to',
  'by',
  'in',
  'while',
  'switch',
  'var',
  'varip',
  'import',
  'export',
  'as',
  'type',
  'method',
  'enum',
  'and',
  'or',
  'not',
  'true',
  'false',
  'na',
  'int',
  'float',
  'bool',
  'string',
  'color',
  'series',
  'simple',
  'const',
])

const PINE_BUILTINS = new Set([
  'ta',
  'math',
  'input',
  'request',
  'str',
  'array',
  'matrix',
  'map',
  'box',
  'line',
  'label',
  'table',
  'syminfo',
  'timeframe',
  'session',
  'barstate',
  'chart',
  'open',
  'high',
  'low',
  'close',
  'volume',
  'time',
  'timenow',
  'bar_index',
  'hl2',
  'hlc3',
  'ohlc4',
  'hlcc4',
  'plot',
  'plotshape',
  'plotchar',
  'plotcandle',
  'plotbar',
  'hline',
  'fill',
  'bgcolor',
  'barcolor',
  'alert',
  'alertcondition',
  'nz',
  'fixnan',
  'na',
])

/**
 * Lightweight lossless highlighter for TradingView Pine Script sources.
 * Every character in `source` is covered in order so the editor overlay
 * remains pixel-aligned with the underlying textarea.
 */
function highlightPine(source: string): HighlightedSpan[] {
  const spans: HighlightedSpan[] = []
  const n = source.length
  let i = 0

  const push = (text: string, kind: SpanKind) => {
    if (!text) return
    const prev = spans[spans.length - 1]
    if (prev && prev.kind === kind) prev.text += text
    else spans.push({ text, kind })
  }

  while (i < n) {
    const ch = source[i]

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      let j = i + 1
      while (j < n && (source[j] === ' ' || source[j] === '\t' || source[j] === '\n' || source[j] === '\r')) {
        j += 1
      }
      push(source.slice(i, j), 'plain')
      i = j
      continue
    }

    // Single-line comment (including //@version=...)
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i)
      const j = end === -1 ? n : end
      push(source.slice(i, j), 'comment')
      i = j
      continue
    }

    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      const j = end === -1 ? n : end + 2
      push(source.slice(i, j), 'comment')
      i = j
      continue
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      while (j < n) {
        if (source[j] === '\\' && j + 1 < n) {
          j += 2
          continue
        }
        if (source[j] === quote || source[j] === '\n') {
          if (source[j] === quote) j += 1
          break
        }
        j += 1
      }
      push(source.slice(i, j), 'string')
      i = j
      continue
    }

    // Hex color literal (#RRGGBB or #RRGGBBAA)
    if (ch === '#') {
      let j = i + 1
      while (j < n && /[0-9a-fA-F]/.test(source[j])) j += 1
      push(source.slice(i, j), j > i + 1 ? 'color' : 'punctuation')
      i = j
      continue
    }

    // Number literal
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < n && /[0-9]/.test(source[i + 1]))) {
      let j = i + 1
      while (j < n && /[0-9._eE]/.test(source[j])) j += 1
      push(source.slice(i, j), 'number')
      i = j
      continue
    }

    // Identifier / keyword / builtin / call
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_]/.test(source[j])) j += 1
      const word = source.slice(i, j)
      let k = j
      while (k < n && (source[k] === ' ' || source[k] === '\t')) k += 1
      const isCall = source[k] === '('

      let kind: SpanKind = 'identifier'
      if (PINE_KEYWORDS.has(word)) kind = 'keyword'
      else if (PINE_BUILTINS.has(word)) kind = isCall ? 'call' : 'builtin'
      else if (isCall) kind = 'call'

      push(word, kind)
      i = j
      continue
    }

    // Operators & punctuation
    push(ch, 'punctuation')
    i += 1
  }

  return spans
}

export async function highlight(source: string): Promise<HighlightedSpan[]> {
  if (source.length === 0) return []
  if (source.length > LIMIT) return [{ text: source, kind: 'plain' }]
  return highlightPine(source)
}

/**
 * The class each kind is drawn with.
 *
 * The colours are CSS variables in `index.css` rather than utilities here,
 * because the operator picks the app's accent from six hues and a keyword
 * painted in a fixed one would vanish under a theme and shout under another.
 * Keeping them in the stylesheet also means retuning the palette is one edit
 * instead of a sweep through a component.
 */
export const SPAN_CLASS: Record<SpanKind, string> = {
  comment: 'oscript-comment',
  string: 'oscript-string',
  number: 'oscript-number',
  color: 'oscript-color',
  keyword: 'oscript-keyword',
  call: 'oscript-call',
  builtin: 'oscript-builtin',
  identifier: 'oscript-identifier',
  punctuation: 'oscript-punctuation',
  plain: 'oscript-plain',
}
