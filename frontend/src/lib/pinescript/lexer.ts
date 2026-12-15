/**
 * Pine Script (v4/v5/v6) Lexer with indentation-based block tokens and
 * expression line-continuation support.
 */

export type TokenKind =
  | 'number'
  | 'string'
  | 'color'
  | 'bool'
  | 'na'
  | 'ident'
  | 'keyword'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'lbracket'
  | 'rbracket'
  | 'comma'
  | 'dot'
  | 'question'
  | 'colon'
  | 'arrow'
  | 'newline'
  | 'indent'
  | 'dedent'
  | 'eof'

export interface Token {
  kind: TokenKind
  value: string
  line: number
  column: number
  length: number
}

const KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'to',
  'by',
  'in',
  'while',
  'switch',
  'break',
  'continue',
  'and',
  'or',
  'not',
  'var',
  'varip',
  'const',
  'simple',
  'series',
  'export',
  'import',
  'as',
  'method',
  'type',
  'enum',
])

const CONTINUATION_OPS = new Set([
  '+',
  '-',
  '*',
  '/',
  '%',
  '==',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  '=',
  ':=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  'and',
  'or',
  '?',
  ':',
  ',',
])

export function normalisePineSource(source: string): string {
  const noBom = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  return noBom.includes('\r') ? noBom.replace(/\r\n?/g, '\n') : noBom
}

export function lexPine(rawSource: string): {
  tokens: Token[]
  pineVersion: number
  errors: { line: number; column: number; length: number; message: string }[]
} {
  const source = normalisePineSource(rawSource)
  const lines = source.split('\n')
  const tokens: Token[] = []
  const errors: { line: number; column: number; length: number; message: string }[] = []

  let pineVersion = 5
  const versionMatch = source.match(/^\s*\/\/\s*@version\s*=\s*(\d+)/m)
  if (versionMatch) {
    pineVersion = Number(versionMatch[1]) || 5
  }

  const indentStack: number[] = [0]
  let parenDepth = 0
  let inBlockComment = false
  let continuedFromPrev = false

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineNum = lineIdx + 1
    const lineText = lines[lineIdx]
    const lineTokens: Token[] = []

    let i = 0
    // Measure leading whitespace
    let indentWidth = 0
    while (i < lineText.length && (lineText[i] === ' ' || lineText[i] === '\t')) {
      indentWidth += lineText[i] === '\t' ? 4 : 1
      i += 1
    }

    // Handle block comment continuation
    if (inBlockComment) {
      const endIdx = lineText.indexOf('*/', i)
      if (endIdx === -1) continue
      i = endIdx + 2
      inBlockComment = false
    }

    // Skip blank / comment-only lines
    const restTrimmed = lineText.slice(i).trim()
    if (!restTrimmed || restTrimmed.startsWith('//')) {
      continue
    }

    // Tokenize line content
    while (i < lineText.length) {
      const ch = lineText[i]

      if (ch === ' ' || ch === '\t') {
        i += 1
        continue
      }

      // Line comment
      if (ch === '/' && lineText[i + 1] === '/') {
        break
      }

      // Block comment
      if (ch === '/' && lineText[i + 1] === '*') {
        const endIdx = lineText.indexOf('*/', i + 2)
        if (endIdx === -1) {
          inBlockComment = true
          break
        }
        i = endIdx + 2
        continue
      }

      const col = i + 1

      // Hex color literal #RRGGBB or #RRGGBBAA
      if (ch === '#') {
        let j = i + 1
        while (j < lineText.length && /[0-9a-fA-F]/.test(lineText[j])) j += 1
        const hex = lineText.slice(i, j)
        if (hex.length === 7 || hex.length === 9) {
          lineTokens.push({ kind: 'color', value: hex, line: lineNum, column: col, length: hex.length })
          i = j
          continue
        }
        errors.push({
          line: lineNum,
          column: col,
          length: Math.max(1, hex.length),
          message: `Invalid color literal "${hex}". Expected #RRGGBB or #RRGGBBAA.`,
        })
        i = j
        continue
      }

      // String literal
      if (ch === '"' || ch === "'") {
        const quote = ch
        let j = i + 1
        let val = ''
        let closed = false
        while (j < lineText.length) {
          const c = lineText[j]
          if (c === '\\' && j + 1 < lineText.length) {
            const next = lineText[j + 1]
            if (next === 'n') val += '\n'
            else if (next === 't') val += '\t'
            else val += next
            j += 2
            continue
          }
          if (c === quote) {
            closed = true
            j += 1
            break
          }
          val += c
          j += 1
        }
        if (!closed) {
          errors.push({
            line: lineNum,
            column: col,
            length: j - i,
            message: 'Unterminated string literal.',
          })
        }
        lineTokens.push({ kind: 'string', value: val, line: lineNum, column: col, length: j - i })
        i = j
        continue
      }

      // Number literal (including .5)
      if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < lineText.length && /[0-9]/.test(lineText[i + 1]))) {
        let j = i
        while (j < lineText.length && /[0-9]/.test(lineText[j])) j += 1
        if (j < lineText.length && lineText[j] === '.' && (j === i || /[0-9]/.test(lineText[j + 1] ?? ''))) {
          j += 1
          while (j < lineText.length && /[0-9]/.test(lineText[j])) j += 1
        }
        if (j < lineText.length && (lineText[j] === 'e' || lineText[j] === 'E')) {
          let k = j + 1
          if (lineText[k] === '+' || lineText[k] === '-') k += 1
          if (k < lineText.length && /[0-9]/.test(lineText[k])) {
            while (k < lineText.length && /[0-9]/.test(lineText[k])) k += 1
            j = k
          }
        }
        const numStr = lineText.slice(i, j)
        lineTokens.push({ kind: 'number', value: numStr, line: lineNum, column: col, length: j - i })
        i = j
        continue
      }

      // Identifier or keyword
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1
        while (j < lineText.length && /[A-Za-z0-9_]/.test(lineText[j])) j += 1
        const word = lineText.slice(i, j)
        let kind: TokenKind = 'ident'
        if (word === 'true' || word === 'false') kind = 'bool'
        else if (word === 'na') kind = 'na'
        else if (KEYWORDS.has(word)) kind = 'keyword'
        lineTokens.push({ kind, value: word, line: lineNum, column: col, length: j - i })
        i = j
        continue
      }

      // Two-char operators
      const two = lineText.slice(i, i + 2)
      if (two === '=>') {
        lineTokens.push({ kind: 'arrow', value: two, line: lineNum, column: col, length: 2 })
        i += 2
        continue
      }
      if (
        two === ':=' ||
        two === '+=' ||
        two === '-=' ||
        two === '*=' ||
        two === '/=' ||
        two === '%=' ||
        two === '==' ||
        two === '!=' ||
        two === '<=' ||
        two === '>='
      ) {
        lineTokens.push({ kind: 'op', value: two, line: lineNum, column: col, length: 2 })
        i += 2
        continue
      }

      // Single-char punctuation/operators
      if (ch === '(') {
        lineTokens.push({ kind: 'lparen', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }
      if (ch === ')') {
        lineTokens.push({ kind: 'rparen', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }
      if (ch === '[') {
        lineTokens.push({ kind: 'lbracket', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }
      if (ch === ']') {
        lineTokens.push({ kind: 'rbracket', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }
      if (ch === ',') {
        lineTokens.push({ kind: 'comma', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }
      if (ch === '.') {
        lineTokens.push({ kind: 'dot', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }
      if (ch === '?') {
        lineTokens.push({ kind: 'question', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }
      if (ch === ':') {
        lineTokens.push({ kind: 'colon', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }
      if ('+-*/%<>='.includes(ch)) {
        lineTokens.push({ kind: 'op', value: ch, line: lineNum, column: col, length: 1 })
        i += 1
        continue
      }

      // Unknown character (skip cleanly with error)
      errors.push({
        line: lineNum,
        column: col,
        length: 1,
        message: `Unexpected character "${ch}".`,
      })
      i += 1
    }

    if (lineTokens.length === 0) continue

    const firstTok = lineTokens[0]
    const startsWithContinuation =
      firstTok.kind === 'question' ||
      firstTok.kind === 'colon' ||
      firstTok.kind === 'dot' ||
      (firstTok.kind === 'op' && (firstTok.value === 'and' || firstTok.value === 'or'))

    const isContinuation = parenDepth > 0 || continuedFromPrev || startsWithContinuation

    if (!isContinuation) {
      const currentIndent = indentStack[indentStack.length - 1]
      if (indentWidth > currentIndent) {
        indentStack.push(indentWidth)
        tokens.push({ kind: 'indent', value: '', line: lineNum, column: 1, length: 1 })
      } else {
        while (indentStack.length > 1 && indentWidth < indentStack[indentStack.length - 1]) {
          indentStack.pop()
          tokens.push({ kind: 'dedent', value: '', line: lineNum, column: 1, length: 1 })
        }
      }
    }

    for (const tok of lineTokens) {
      if (tok.kind === 'lparen' || tok.kind === 'lbracket') parenDepth += 1
      else if (tok.kind === 'rparen' || tok.kind === 'rbracket') parenDepth = Math.max(0, parenDepth - 1)
      tokens.push(tok)
    }

    const lastTok = lineTokens[lineTokens.length - 1]
    const endsWithContinuation =
      CONTINUATION_OPS.has(lastTok.value) ||
      lastTok.kind === 'question' ||
      lastTok.kind === 'colon' ||
      lastTok.kind === 'comma'

    continuedFromPrev = parenDepth > 0 || endsWithContinuation
    if (!continuedFromPrev) {
      tokens.push({ kind: 'newline', value: '\n', line: lineNum, column: lineText.length + 1, length: 1 })
    }
  }

  while (indentStack.length > 1) {
    indentStack.pop()
    tokens.push({ kind: 'dedent', value: '', line: lines.length, column: 1, length: 1 })
  }

  tokens.push({ kind: 'eof', value: '', line: lines.length, column: 1, length: 1 })
  return { tokens, pineVersion, errors }
}
