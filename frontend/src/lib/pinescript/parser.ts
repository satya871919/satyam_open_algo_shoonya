/**
 * Recursive-descent Pine Script (v4/v5/v6) parser and metadata extractor.
 */

import { lexPine, normalisePineSource, type Token, type TokenKind } from './lexer'
import type {
  CallArg,
  CompilePineResult,
  Expr,
  FuncParam,
  PineDiagnostic,
  PineInputSpec,
  PineInputType,
  PineScriptProgram,
  ScriptKind,
  Span,
  Stmt,
} from './types'

const TYPE_KEYWORDS = new Set([
  'int',
  'float',
  'bool',
  'string',
  'color',
  'line',
  'label',
  'box',
  'table',
  'linefill',
  'chart.point',
])

const STORAGE_KEYWORDS = new Set(['var', 'varip'])
const QUALIFIER_KEYWORDS = new Set(['const', 'simple', 'series'])

function fnv1aHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function spanOf(tok: Token): Span {
  return { line: tok.line, column: tok.column, length: tok.length }
}

class Parser {
  private pos = 0
  private readonly tokens: Token[]
  readonly errors: { line: number; column: number; length: number; message: string; fix?: string }[] = []

  constructor(tokens: Token[]) {
    this.tokens = tokens
  }

  private peek(offset = 0): Token {
    const idx = Math.min(this.pos + offset, this.tokens.length - 1)
    return this.tokens[idx]
  }

  private at(kind: TokenKind, value?: string): boolean {
    const tok = this.peek()
    if (tok.kind !== kind) return false
    return value === undefined || tok.value === value
  }

  private advance(): Token {
    const tok = this.peek()
    if (tok.kind !== 'eof') this.pos += 1
    return tok
  }

  private skipNewlines(): void {
    while (this.at('newline')) this.advance()
  }

  private expect(kind: TokenKind, value?: string, message?: string): Token {
    const tok = this.peek()
    if (tok.kind === kind && (value === undefined || tok.value === value)) {
      return this.advance()
    }
    this.errors.push({
      line: tok.line,
      column: tok.column,
      length: Math.max(1, tok.length),
      message: message ?? `Expected ${value ?? kind}, got "${tok.value || tok.kind}".`,
    })
    return tok
  }

  private syncToNewline(): void {
    while (!this.at('newline') && !this.at('dedent') && !this.at('eof')) {
      this.advance()
    }
    if (this.at('newline')) this.advance()
  }

  parseProgram(): Stmt[] {
    const stmts: Stmt[] = []
    while (!this.at('eof')) {
      this.skipNewlines()
      if (this.at('eof')) break
      if (this.at('dedent')) {
        this.advance()
        continue
      }
      const stmt = this.parseStatement()
      if (stmt) stmts.push(stmt)
    }
    return stmts
  }

  private parseBlock(): Stmt[] {
    this.skipNewlines()
    if (this.at('indent')) {
      this.advance()
      const body: Stmt[] = []
      while (!this.at('dedent') && !this.at('eof')) {
        this.skipNewlines()
        if (this.at('dedent') || this.at('eof')) break
        const stmt = this.parseStatement()
        if (stmt) body.push(stmt)
      }
      if (this.at('dedent')) this.advance()
      return body
    }
    // Single-line block on same line
    const stmt = this.parseStatement()
    return stmt ? [stmt] : []
  }

  private parseStatement(): Stmt | null {
    const tok = this.peek()

    if (this.at('keyword', 'type')) {
      return this.parseTypeDecl()
    }

    if (this.at('keyword', 'enum')) {
      return this.parseEnumDecl()
    }

    if (this.at('keyword', 'method')) {
      this.advance()
      if (this.at('ident') && this.looksLikeFuncDecl()) {
        const fn = this.parseFuncDecl() as Extract<Stmt, { kind: 'func_decl' }>
        fn.isMethod = true
        return fn
      }
      this.syncToNewline()
      return null
    }
    if (this.at('keyword', 'import') || this.at('keyword', 'export')) {
      this.advance()
      if (this.at('keyword', 'export')) this.advance()
      if (!this.at('keyword', 'var') && !this.at('keyword', 'varip')) {
        this.syncToNewline()
        return null
      }
    }

    if (this.at('keyword', 'break')) {
      this.advance()
      this.consumeEndOfStmt()
      return { kind: 'break', span: spanOf(tok) }
    }

    if (this.at('keyword', 'continue')) {
      this.advance()
      this.consumeEndOfStmt()
      return { kind: 'continue', span: spanOf(tok) }
    }

    if (this.at('keyword', 'if')) {
      return this.parseIfStmt()
    }

    if (this.at('keyword', 'for')) {
      return this.parseForStmt()
    }

    if (this.at('keyword', 'while')) {
      return this.parseWhileStmt()
    }

    if (this.at('keyword', 'switch')) {
      return this.parseSwitchStmt()
    }

    // Tuple destructuring: [a, b] = expr
    if (this.at('lbracket') && this.looksLikeTupleDecl()) {
      return this.parseTupleDecl('let')
    }

    // Function declaration: name(params) => body
    if (this.at('ident') && this.looksLikeFuncDecl()) {
      return this.parseFuncDecl()
    }

    // Variable declaration with storage/qualifier/type: var float x = ...
    if (
      (this.at('keyword') && (STORAGE_KEYWORDS.has(tok.value) || QUALIFIER_KEYWORDS.has(tok.value))) ||
      (this.at('ident') && this.looksLikeTypedDecl())
    ) {
      return this.parseTypedOrVarDecl()
    }

    // Expression or untyped assignment: x = expr, x := expr, x += expr
    if (this.at('ident')) {
      const next = this.peek(1)
      if (
        next.kind === 'op' &&
        (next.value === '=' ||
          next.value === ':=' ||
          next.value === '+=' ||
          next.value === '-=' ||
          next.value === '*=' ||
          next.value === '/=' ||
          next.value === '%=')
      ) {
        const nameTok = this.advance()
        const opTok = this.advance()
        const value = this.parseExpr()
        this.consumeEndOfStmt()
        if (opTok.value === '=') {
          return {
            kind: 'var_decl',
            storage: 'let',
            name: nameTok.value,
            init: value,
            span: spanOf(nameTok),
          }
        }
        return {
          kind: 'assign',
          target: nameTok.value,
          op: opTok.value as ':=' | '+=' | '-=' | '*=' | '/=' | '%=',
          value,
          span: spanOf(nameTok),
        }
      }
    }

    const expr = this.parseExpr()
    if (
      expr.kind === 'member' &&
      this.at('op') &&
      ['=', ':=', '+=', '-=', '*=', '/=', '%='].includes(this.peek().value)
    ) {
      const op = this.advance().value as '=' | ':=' | '+=' | '-=' | '*=' | '/=' | '%='
      const value = this.parseExpr()
      this.consumeEndOfStmt()
      return {
        kind: 'member_assign',
        object: expr.object,
        property: expr.property,
        op,
        value,
        span: expr.span,
      }
    }
    this.consumeEndOfStmt()
    return { kind: 'expr', expr, span: spanOf(tok) }
  }

  private consumeEndOfStmt(): void {
    if (this.at('newline')) this.advance()
  }

  private looksLikeTupleDecl(): boolean {
    let offset = 1
    let depth = 1
    while (offset < 40) {
      const t = this.peek(offset)
      if (t.kind === 'eof' || t.kind === 'newline') return false
      if (t.kind === 'lbracket') depth += 1
      else if (t.kind === 'rbracket') {
        depth -= 1
        if (depth === 0) {
          const after = this.peek(offset + 1)
          return after.kind === 'op' && (after.value === '=' || after.value === ':=')
        }
      }
      offset += 1
    }
    return false
  }

  private looksLikeTypedDecl(): boolean {
    // e.g. `float x = ...`, `float[] x = ...`, `array<float> x = ...`
    if (!this.at('ident')) return false
    const first = this.peek(0).value
    let offset = 1
    if (this.peek(offset).kind === 'op' && this.peek(offset).value === '<') {
      offset += 1
      let depth = 1
      while (offset < 40 && depth > 0) {
        const t = this.peek(offset)
        if (t.kind === 'eof' || t.kind === 'newline') return false
        if (t.kind === 'op' && t.value === '<') depth += 1
        else if (t.kind === 'op' && t.value === '>') depth -= 1
        offset += 1
      }
    }
    if (this.peek(offset).kind === 'lbracket' && this.peek(offset + 1).kind === 'rbracket') {
      offset += 2
    } else if (!TYPE_KEYWORDS.has(first) && offset === 1) {
      return false
    }
    const nameTok = this.peek(offset)
    const eqTok = this.peek(offset + 1)
    return nameTok.kind === 'ident' && eqTok.kind === 'op' && eqTok.value === '='
  }

  private looksLikeFuncDecl(): boolean {
    if (!this.at('ident') || this.peek(1).kind !== 'lparen') return false
    let offset = 2
    let depth = 1
    while (offset < 250) {
      const t = this.peek(offset)
      if (t.kind === 'eof') return false
      if (t.kind === 'lparen') depth += 1
      else if (t.kind === 'rparen') {
        depth -= 1
        if (depth === 0) {
          return this.peek(offset + 1).kind === 'arrow'
        }
      }
      offset += 1
    }
    return false
  }

  private parseTupleDecl(storage: 'let' | 'var'): Stmt {
    const startTok = this.expect('lbracket')
    const names: string[] = []
    while (!this.at('rbracket') && !this.at('eof')) {
      // Optional type hint before name
      if (this.at('ident') && TYPE_KEYWORDS.has(this.peek().value) && this.peek(1).kind === 'ident') {
        this.advance()
      }
      const nameTok = this.expect('ident', undefined, 'Expected variable name in tuple destructuring.')
      names.push(nameTok.value)
      if (this.at('comma')) this.advance()
      else break
    }
    this.expect('rbracket')
    this.expect('op', undefined, 'Expected "=" after tuple destructuring.')
    const init = this.parseExpr()
    this.consumeEndOfStmt()
    return { kind: 'tuple_decl', storage, names, init, span: spanOf(startTok) }
  }

  private parseOptionalTypeHint(): string | undefined {
    // Consume optional qualifier (series, simple, const)
    if (this.at('keyword') && QUALIFIER_KEYWORDS.has(this.peek().value)) {
      this.advance()
    }
    if (!this.at('ident')) return undefined

    // Check for array<T>, matrix<T>, map<K,V>
    if (this.peek(1).kind === 'op' && this.peek(1).value === '<') {
      const base = this.advance().value
      this.advance() // '<'
      let depth = 1
      while (!this.at('eof') && depth > 0) {
        if (this.at('op', '<')) depth += 1
        else if (this.at('op', '>')) depth -= 1
        this.advance()
      }
      if (this.at('lbracket') && this.peek(1).kind === 'rbracket') {
        this.advance()
        this.advance()
        return `${base}[]`
      }
      return base
    }

    // Check for `type[] name`
    if (this.peek(1).kind === 'lbracket' && this.peek(2).kind === 'rbracket' && this.peek(3).kind === 'ident') {
      const base = this.advance().value
      this.advance() // '['
      this.advance() // ']'
      return `${base}[]`
    }

    // Check for `type name`
    if (this.peek(1).kind === 'ident') {
      return this.advance().value
    }

    return undefined
  }

  private parseTypedOrVarDecl(): Stmt {
    const startTok = this.peek()
    let storage: 'let' | 'var' | 'varip' = 'let'
    if (this.at('keyword', 'var')) {
      storage = 'var'
      this.advance()
    } else if (this.at('keyword', 'varip')) {
      storage = 'varip'
      this.advance()
    }
    if (this.at('keyword') && QUALIFIER_KEYWORDS.has(this.peek().value)) {
      this.advance()
    }

    if (this.at('lbracket') && this.looksLikeTupleDecl()) {
      return this.parseTupleDecl(storage === 'varip' ? 'var' : storage)
    }

    const typeHint = this.parseOptionalTypeHint()

    const nameTok = this.expect('ident', undefined, 'Expected variable name.')
    const eqTok = this.peek()
    if (eqTok.kind === 'op' && (eqTok.value === '=' || eqTok.value === ':=')) {
      this.advance()
    } else {
      this.errors.push({
        line: eqTok.line,
        column: eqTok.column,
        length: Math.max(1, eqTok.length),
        message: `Expected "=" in declaration of "${nameTok.value}".`,
      })
    }
    const init = this.parseExpr()
    this.consumeEndOfStmt()
    return {
      kind: 'var_decl',
      storage,
      typeHint,
      name: nameTok.value,
      init,
      span: spanOf(startTok),
    }
  }

  private parseFuncDecl(): Stmt {
    const nameTok = this.advance()
    this.expect('lparen')
    const params: FuncParam[] = []
    while (!this.at('rparen') && !this.at('eof')) {
      const typeHint = this.parseOptionalTypeHint()
      const pName = this.expect('ident', undefined, 'Expected parameter name.')
      let defaultExpr: Expr | undefined
      if (this.at('op', '=')) {
        this.advance()
        defaultExpr = this.parseExpr()
      }
      params.push({ name: pName.value, typeHint, defaultExpr })
      if (this.at('comma')) this.advance()
      else break
    }
    this.expect('rparen')
    this.expect('arrow')
    const body = this.parseBlock()
    return { kind: 'func_decl', name: nameTok.value, params, body, span: spanOf(nameTok) }
  }

  private parseIfStmt(): Stmt {
    const startTok = this.expect('keyword', 'if')
    const branches: { cond: Expr | null; body: Stmt[] }[] = []
    const cond = this.parseExpr()
    const body = this.parseBlock()
    branches.push({ cond, body })

    while (true) {
      this.skipNewlines()
      if (!this.at('keyword', 'else')) break
      this.advance()
      if (this.at('keyword', 'if')) {
        this.advance()
        const elifCond = this.parseExpr()
        const elifBody = this.parseBlock()
        branches.push({ cond: elifCond, body: elifBody })
      } else {
        const elseBody = this.parseBlock()
        branches.push({ cond: null, body: elseBody })
        break
      }
    }
    return { kind: 'if', branches, span: spanOf(startTok) }
  }

  private parseTypeDecl(): Stmt {
    const startTok = this.expect('keyword', 'type')
    const nameTok = this.expect('ident', undefined, 'Expected type name.')
    this.skipNewlines()
    const fields: { name: string; typeHint?: string; defaultExpr?: Expr }[] = []
    if (this.at('indent')) {
      this.advance()
      while (!this.at('dedent') && !this.at('eof')) {
        this.skipNewlines()
        if (this.at('dedent') || this.at('eof')) break
        const typeHint = this.parseOptionalTypeHint()
        const fieldName = this.expect('ident', undefined, 'Expected field name.')
        let defaultExpr: Expr | undefined
        if (this.at('op', '=')) {
          this.advance()
          defaultExpr = this.parseExpr()
        }
        this.consumeEndOfStmt()
        fields.push({ name: fieldName.value, typeHint, defaultExpr })
      }
      if (this.at('dedent')) this.advance()
    }
    return { kind: 'type_decl', name: nameTok.value, fields, span: spanOf(startTok) }
  }

  private parseEnumDecl(): Stmt {
    const startTok = this.expect('keyword', 'enum')
    const nameTok = this.expect('ident', undefined, 'Expected enum name.')
    this.skipNewlines()
    const members: { name: string; title?: string }[] = []
    if (this.at('indent')) {
      this.advance()
      while (!this.at('dedent') && !this.at('eof')) {
        this.skipNewlines()
        if (this.at('dedent') || this.at('eof')) break
        const memberName = this.expect('ident', undefined, 'Expected enum member name.')
        let title: string | undefined
        if (this.at('op', '=')) {
          this.advance()
          if (this.at('string')) title = this.advance().value
          else this.parseExpr()
        }
        this.consumeEndOfStmt()
        members.push({ name: memberName.value, title })
      }
      if (this.at('dedent')) this.advance()
    }
    return { kind: 'enum_decl', name: nameTok.value, members, span: spanOf(startTok) }
  }

  private parseForStmt(): Stmt {
    const startTok = this.expect('keyword', 'for')
    if (this.at('lbracket')) {
      this.advance()
      const first = this.expect('ident', undefined, 'Expected index variable in for-in loop.')
      let second: Token | undefined
      if (this.at('comma')) {
        this.advance()
        second = this.expect('ident', undefined, 'Expected value variable in for-in loop.')
      }
      this.expect('rbracket')
      this.expect('keyword', 'in', 'Expected "in" in for-in loop.')
      const iterable = this.parseExpr()
      const body = this.parseBlock()
      return {
        kind: 'for_in',
        indexVar: second ? first.value : undefined,
        varName: second ? second.value : first.value,
        iterable,
        body,
        span: spanOf(startTok),
      }
    }
    const varTok = this.expect('ident', undefined, 'Expected loop variable.')
    if (this.at('keyword', 'in')) {
      this.advance()
      const iterable = this.parseExpr()
      const body = this.parseBlock()
      return { kind: 'for_in', varName: varTok.value, iterable, body, span: spanOf(startTok) }
    }
    this.expect('op', '=', 'Expected "=" in for loop.')
    const start = this.parseExpr()
    this.expect('keyword', 'to', 'Expected "to" in for loop.')
    const end = this.parseExpr()
    let step: Expr | undefined
    if (this.at('keyword', 'by')) {
      this.advance()
      step = this.parseExpr()
    }
    const body = this.parseBlock()
    return { kind: 'for', varName: varTok.value, start, end, step, body, span: spanOf(startTok) }
  }

  private parseWhileStmt(): Stmt {
    const startTok = this.expect('keyword', 'while')
    const cond = this.parseExpr()
    const body = this.parseBlock()
    return { kind: 'while', cond, body, span: spanOf(startTok) }
  }

  private parseSwitchStmt(): Stmt {
    const startTok = this.expect('keyword', 'switch')
    let disc: Expr | null = null
    if (!this.at('newline') && !this.at('indent')) {
      disc = this.parseExpr()
    }
    this.skipNewlines()
    const cases: { match: Expr | null; body: Stmt[] }[] = []
    if (this.at('indent')) {
      this.advance()
      while (!this.at('dedent') && !this.at('eof')) {
        this.skipNewlines()
        if (this.at('dedent') || this.at('eof')) break
        let match: Expr | null = null
        if (!this.at('arrow')) {
          match = this.parseExpr()
        }
        this.expect('arrow')
        const body = this.parseBlock()
        cases.push({ match, body })
      }
      if (this.at('dedent')) this.advance()
    }
    return { kind: 'switch', disc, cases, span: spanOf(startTok) }
  }

  private parseExpr(): Expr {
    if (this.at('keyword', 'if')) {
      const ifStmt = this.parseIfStmt() as Extract<Stmt, { kind: 'if' }>
      return { kind: 'if_expr', branches: ifStmt.branches, span: ifStmt.span }
    }
    if (this.at('keyword', 'switch')) {
      const swStmt = this.parseSwitchStmt() as Extract<Stmt, { kind: 'switch' }>
      return { kind: 'switch_expr', disc: swStmt.disc, cases: swStmt.cases, span: swStmt.span }
    }
    return this.parseTernary()
  }

  private parseTernary(): Expr {
    const cond = this.parseOr()
    if (this.at('question')) {
      this.advance()
      const thenExpr = this.parseExpr()
      this.expect('colon', undefined, 'Expected ":" in ternary expression.')
      const elseExpr = this.parseExpr()
      return { kind: 'ternary', cond, thenExpr, elseExpr, span: cond.span }
    }
    return cond
  }

  private parseOr(): Expr {
    let left = this.parseAnd()
    while (this.at('keyword', 'or')) {
      const op = this.advance().value
      const right = this.parseAnd()
      left = { kind: 'binary', op, left, right, span: left.span }
    }
    return left
  }

  private parseAnd(): Expr {
    let left = this.parseEquality()
    while (this.at('keyword', 'and')) {
      const op = this.advance().value
      const right = this.parseEquality()
      left = { kind: 'binary', op, left, right, span: left.span }
    }
    return left
  }

  private parseEquality(): Expr {
    let left = this.parseComparison()
    while (this.at('op', '==') || this.at('op', '!=')) {
      const op = this.advance().value
      const right = this.parseComparison()
      left = { kind: 'binary', op, left, right, span: left.span }
    }
    return left
  }

  private parseComparison(): Expr {
    let left = this.parseAdditive()
    while (this.at('op', '<') || this.at('op', '<=') || this.at('op', '>') || this.at('op', '>=')) {
      const op = this.advance().value
      const right = this.parseAdditive()
      left = { kind: 'binary', op, left, right, span: left.span }
    }
    return left
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative()
    while (this.at('op', '+') || this.at('op', '-')) {
      const op = this.advance().value
      const right = this.parseMultiplicative()
      left = { kind: 'binary', op, left, right, span: left.span }
    }
    return left
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary()
    while (this.at('op', '*') || this.at('op', '/') || this.at('op', '%')) {
      const op = this.advance().value
      const right = this.parseUnary()
      left = { kind: 'binary', op, left, right, span: left.span }
    }
    return left
  }

  private parseUnary(): Expr {
    const tok = this.peek()
    if (this.at('keyword', 'not') || this.at('op', '-') || this.at('op', '+')) {
      const op = this.advance().value
      const arg = this.parseUnary()
      return { kind: 'unary', op, arg, span: spanOf(tok) }
    }
    return this.parsePostfix()
  }

  private looksLikeGenericCall(): boolean {
    if (!this.at('op', '<')) return false
    let offset = 1
    let depth = 1
    while (offset < 30 && depth > 0) {
      const t = this.peek(offset)
      if (t.kind === 'eof' || t.kind === 'newline') return false
      if (t.kind === 'op' && t.value === '<') depth += 1
      else if (t.kind === 'op' && t.value === '>') depth -= 1
      else if (t.kind !== 'ident' && t.kind !== 'comma' && t.kind !== 'dot' && t.kind !== 'lbracket' && t.kind !== 'rbracket') {
        return false
      }
      offset += 1
    }
    return depth === 0 && this.peek(offset).kind === 'lparen'
  }

  private parsePostfix(): Expr {
    let expr = this.parsePrimary()
    while (true) {
      if (this.at('dot')) {
        this.advance()
        const propTok = this.expect('ident', undefined, 'Expected property name after ".".')
        expr = { kind: 'member', object: expr, property: propTok.value, span: expr.span }
      } else if (this.at('lbracket')) {
        this.advance()
        const index = this.parseExpr()
        this.expect('rbracket', undefined, 'Expected "]".')
        expr = { kind: 'index', target: expr, index, span: expr.span }
      } else if (this.at('op', '<') && this.looksLikeGenericCall()) {
        // Generic call: array.new<float>(0), map.new<string, float>()
        this.advance() // '<'
        let depth = 1
        while (!this.at('eof') && depth > 0) {
          if (this.at('op', '<')) depth += 1
          else if (this.at('op', '>')) depth -= 1
          this.advance()
        }
      } else if (this.at('lparen')) {
        this.advance()
        const args: CallArg[] = []
        while (!this.at('rparen') && !this.at('eof')) {
          const argStart = this.peek()
          let name: string | undefined
          if (this.at('ident') && this.peek(1).kind === 'op' && this.peek(1).value === '=') {
            name = this.advance().value
            this.advance()
          }
          const value = this.parseExpr()
          args.push({ name, value, span: spanOf(argStart) })
          if (this.at('comma')) this.advance()
          else break
        }
        this.expect('rparen', undefined, 'Expected ")".')
        expr = { kind: 'call', callee: expr, args, span: expr.span }
      } else {
        break
      }
    }
    return expr
  }

  private parsePrimary(): Expr {
    const tok = this.peek()
    if (this.at('number')) {
      this.advance()
      return { kind: 'number', value: Number(tok.value), span: spanOf(tok) }
    }
    if (this.at('string')) {
      this.advance()
      return { kind: 'string', value: tok.value, span: spanOf(tok) }
    }
    if (this.at('color')) {
      this.advance()
      return { kind: 'color', value: tok.value, span: spanOf(tok) }
    }
    if (this.at('bool')) {
      this.advance()
      return { kind: 'bool', value: tok.value === 'true', span: spanOf(tok) }
    }
    if (this.at('na')) {
      this.advance()
      return { kind: 'na', span: spanOf(tok) }
    }
    if (this.at('ident')) {
      this.advance()
      return { kind: 'ident', name: tok.value, span: spanOf(tok) }
    }
    if (this.at('lparen')) {
      this.advance()
      const inner = this.parseExpr()
      this.expect('rparen', undefined, 'Expected ")".')
      return inner
    }
    if (this.at('lbracket')) {
      this.advance()
      const items: Expr[] = []
      while (!this.at('rbracket') && !this.at('eof')) {
        items.push(this.parseExpr())
        if (this.at('comma')) this.advance()
        else break
      }
      this.expect('rbracket', undefined, 'Expected "]".')
      return { kind: 'array_literal', items, span: spanOf(tok) }
    }

    this.errors.push({
      line: tok.line,
      column: tok.column,
      length: Math.max(1, tok.length),
      message: `Unexpected token "${tok.value || tok.kind}".`,
    })
    this.advance()
    return { kind: 'na', span: spanOf(tok) }
  }
}

function calleeName(expr: Expr): string {
  if (expr.kind === 'ident') return expr.name
  if (expr.kind === 'member') return `${calleeName(expr.object)}.${expr.property}`
  return ''
}

function evalConstLiteral(expr: Expr | undefined, stringConsts: Map<string, string>): unknown {
  if (!expr) return undefined
  if (expr.kind === 'number') return expr.value
  if (expr.kind === 'string') return expr.value
  if (expr.kind === 'bool') return expr.value
  if (expr.kind === 'color') return expr.value
  if (expr.kind === 'unary' && expr.op === '-' && expr.arg.kind === 'number') {
    return -expr.arg.value
  }
  if (expr.kind === 'ident') {
    if (stringConsts.has(expr.name)) return stringConsts.get(expr.name)
    return expr.name
  }
  if (expr.kind === 'member') {
    const full = calleeName(expr)
    if (full.startsWith('color.')) return full
    return full
  }
  if (expr.kind === 'call') {
    const name = calleeName(expr.callee)
    if (name === 'color.rgb' || name === 'color.new') {
      return `#${name}` // marker for color call; evaluated at runtime or converted
    }
  }
  return undefined
}

function resolveColorLiteral(expr: Expr | undefined): string {
  if (!expr) return '#2962ff'
  if (expr.kind === 'color') return expr.value
  if (expr.kind === 'member') {
    const map: Record<string, string> = {
      'color.aqua': '#00bcd4',
      'color.black': '#000000',
      'color.blue': '#2962ff',
      'color.fuchsia': '#e040fb',
      'color.gray': '#787b86',
      'color.green': '#26a69a',
      'color.lime': '#00e676',
      'color.maroon': '#880e4f',
      'color.navy': '#1a237e',
      'color.olive': '#827717',
      'color.orange': '#ff9800',
      'color.purple': '#9c27b0',
      'color.red': '#ef5350',
      'color.silver': '#b2b5be',
      'color.teal': '#00897b',
      'color.white': '#ffffff',
      'color.yellow': '#ffeb3b',
    }
    return map[calleeName(expr)] ?? '#2962ff'
  }
  if (expr.kind === 'call') {
    const name = calleeName(expr.callee)
    if (name === 'color.rgb') {
      const r = Number(evalConstLiteral(expr.args[0]?.value, new Map()) ?? 0)
      const g = Number(evalConstLiteral(expr.args[1]?.value, new Map()) ?? 0)
      const b = Number(evalConstLiteral(expr.args[2]?.value, new Map()) ?? 0)
      const transp = Number(evalConstLiteral(expr.args[3]?.value, new Map()) ?? 0)
      const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
      const alpha = Math.max(0, Math.min(255, Math.round(((100 - transp) / 100) * 255)))
      return transp > 0 ? `#${hex(r)}${hex(g)}${hex(b)}${hex(alpha)}` : `#${hex(r)}${hex(g)}${hex(b)}`
    }
    if (name === 'color.new') {
      return resolveColorLiteral(expr.args[0]?.value)
    }
  }
  return '#2962ff'
}

function extractMetadata(stmts: Stmt[]): {
  kind: ScriptKind
  title: string
  shorttitle: string
  overlay: boolean
  inputs: PineInputSpec[]
} {
  let kind: ScriptKind = 'study'
  let title = 'Pine Script'
  let shorttitle = ''
  let overlay = true
  const inputs: PineInputSpec[] = []
  const stringConsts = new Map<string, string>()

  for (const stmt of stmts) {
    if (stmt.kind === 'var_decl' && stmt.init.kind === 'string') {
      stringConsts.set(stmt.name, stmt.init.value)
    }

    if (stmt.kind === 'expr' && stmt.expr.kind === 'call') {
      const name = calleeName(stmt.expr.callee)
      if (name === 'indicator' || name === 'study' || name === 'strategy') {
        kind = name === 'strategy' ? 'strategy' : 'study'
        const posArgs = stmt.expr.args.filter((a) => !a.name)
        const kw = new Map(stmt.expr.args.filter((a) => a.name).map((a) => [a.name!, a.value]))
        const titleExpr = kw.get('title') ?? posArgs[0]?.value
        const shortExpr = kw.get('shorttitle') ?? posArgs[1]?.value
        const overlayExpr = kw.get('overlay') ?? posArgs[2]?.value
        if (titleExpr?.kind === 'string') title = titleExpr.value
        if (shortExpr?.kind === 'string') shorttitle = shortExpr.value
        if (overlayExpr?.kind === 'bool') overlay = overlayExpr.value
        else if (name === 'strategy' && !overlayExpr) overlay = false
      }
    }

    if (stmt.kind === 'var_decl' && stmt.init.kind === 'call') {
      const call = stmt.init
      const fn = calleeName(call.callee)
      if (fn === 'input' || fn.startsWith('input.')) {
        const posArgs = call.args.filter((a) => !a.name)
        const kw = new Map(call.args.filter((a) => a.name).map((a) => [a.name!, a.value]))
        const defvalExpr = kw.get('defval') ?? posArgs[0]?.value
        const titleExpr = kw.get('title') ?? posArgs[1]?.value
        const groupExpr = kw.get('group')
        const tooltipExpr = kw.get('tooltip')
        const minExpr = kw.get('minval') ?? kw.get('min')
        const maxExpr = kw.get('maxval') ?? kw.get('max')
        const stepExpr = kw.get('step')
        const optionsExpr = kw.get('options')

        let type: PineInputType = 'float'
        if (fn === 'input.int') type = 'int'
        else if (fn === 'input.float') type = 'float'
        else if (fn === 'input.bool') type = 'bool'
        else if (fn === 'input.string') type = 'string'
        else if (fn === 'input.color') type = 'color'
        else if (fn === 'input.source') type = 'source'
        else if (fn === 'input.timeframe') type = 'timeframe'
        else if (fn === 'input.session') type = 'session'
        else {
          // v4 input(defval, title, type)
          const rawDef = evalConstLiteral(defvalExpr, stringConsts)
          if (typeof rawDef === 'boolean') type = 'bool'
          else if (typeof rawDef === 'string') type = 'string'
          else if (Number.isInteger(rawDef)) type = 'int'
        }

        let defVal: number | boolean | string = 0
        if (type === 'color') {
          defVal = resolveColorLiteral(defvalExpr)
        } else if (type === 'source') {
          defVal = defvalExpr ? calleeName(defvalExpr) || 'close' : 'close'
        } else {
          const evaluated = evalConstLiteral(defvalExpr, stringConsts)
          if (typeof evaluated === 'number' || typeof evaluated === 'boolean' || typeof evaluated === 'string') {
            defVal = evaluated
          } else if (type === 'bool') defVal = false
          else if (type === 'string' || type === 'timeframe' || type === 'session') defVal = ''
        }

        const inputTitle =
          (titleExpr && evalConstLiteral(titleExpr, stringConsts)?.toString()) || stmt.name
        const group = groupExpr ? evalConstLiteral(groupExpr, stringConsts)?.toString() : undefined
        const tooltip = tooltipExpr ? evalConstLiteral(tooltipExpr, stringConsts)?.toString() : undefined
        const min = minExpr ? Number(evalConstLiteral(minExpr, stringConsts)) : undefined
        const max = maxExpr ? Number(evalConstLiteral(maxExpr, stringConsts)) : undefined
        const step = stepExpr ? Number(evalConstLiteral(stepExpr, stringConsts)) : undefined
        let options: string[] | undefined
        if (optionsExpr?.kind === 'array_literal') {
          options = optionsExpr.items
            .map((item) => evalConstLiteral(item, stringConsts)?.toString() ?? '')
            .filter(Boolean)
        }

        inputs.push({
          id: stmt.name,
          varName: stmt.name,
          title: inputTitle,
          type,
          default: defVal,
          ...(Number.isFinite(min) ? { min } : {}),
          ...(Number.isFinite(max) ? { max } : {}),
          ...(Number.isFinite(step) ? { step } : {}),
          ...(options?.length ? { options } : {}),
          ...(group ? { group } : {}),
          ...(tooltip ? { tooltip } : {}),
        })
      }
    }
  }

  return {
    kind,
    title,
    shorttitle: shorttitle || title,
    overlay,
    inputs,
  }
}

export function compilePineScript(file: string, rawSource: string): CompilePineResult {
  const source = normalisePineSource(rawSource)
  const lines = source.split('\n')

  if (!source.trim()) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'PS1000',
          severity: 'error',
          line: 1,
          column: 1,
          length: 1,
          message: 'Script is empty.',
          fix: 'Add an indicator("My Study") or strategy("My Strategy") declaration.',
          sourceLine: lines[0] ?? '',
        },
      ],
      line: 1,
    }
  }

  const lexed = lexPine(source)
  const parser = new Parser(lexed.tokens)
  const statements = parser.parseProgram()

  const diagnostics: PineDiagnostic[] = []
  for (const err of lexed.errors) {
    diagnostics.push({
      code: 'PS1001',
      severity: 'error',
      line: err.line,
      column: err.column,
      length: err.length,
      message: err.message,
      fix: 'Check the syntax on this line.',
      sourceLine: lines[err.line - 1] ?? '',
    })
  }
  for (const err of parser.errors) {
    diagnostics.push({
      code: 'PS1002',
      severity: 'error',
      line: err.line,
      column: err.column,
      length: err.length,
      message: err.message,
      fix: err.fix ?? 'Check Pine Script syntax near this token.',
      sourceLine: lines[err.line - 1] ?? '',
    })
  }

  const meta = extractMetadata(statements)
  const hasDecl = statements.some(
    (s) =>
      s.kind === 'expr' &&
      s.expr.kind === 'call' &&
      ['indicator', 'study', 'strategy'].includes(calleeName(s.expr.callee))
  )

  if (!hasDecl && diagnostics.length === 0) {
    diagnostics.push({
      code: 'PS1003',
      severity: 'warning',
      line: 1,
      column: 1,
      length: 1,
      message: `No indicator() or strategy() declaration found in ${file}.`,
      fix: 'Add indicator("My Indicator", overlay=true) at the top of the script.',
      sourceLine: lines[0] ?? '',
    })
  }

  const errors = diagnostics.filter((d) => d.severity === 'error')
  const ok = errors.length === 0

  if (!ok) {
    return {
      ok: false,
      kind: meta.kind,
      diagnostics,
      line: errors[0]?.line ?? 1,
    }
  }

  const program: PineScriptProgram = {
    version: 1,
    pineVersion: lexed.pineVersion,
    kind: meta.kind,
    title: meta.title,
    shorttitle: meta.shorttitle,
    overlay: meta.overlay,
    inputs: meta.inputs,
    statements,
    sourceHash: fnv1aHash(source),
  }

  return {
    ok: true,
    kind: meta.kind,
    diagnostics,
    program,
  }
}

export function kindOfPine(rawSource: string): ScriptKind | null {
  const withoutComments = normalisePineSource(rawSource)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, '')
  if (/^\s*strategy\s*\(/m.test(withoutComments)) return 'strategy'
  if (/^\s*(?:indicator|study)\s*\(/m.test(withoutComments)) return 'study'
  return null
}
