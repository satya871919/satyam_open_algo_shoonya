/**
 * Core types for the native Pine Script compiler, runtime, chart adapter,
 * and backtest engine.
 */

export type InstrumentType =
  | 'equity'
  | 'future'
  | 'option'
  | 'index'
  | 'currency'
  | 'commodity'
  | 'other'

export interface InstrumentSession {
  readonly start: string
  readonly end: string
  readonly days?: readonly number[]
}

export interface Instrument {
  readonly symbol?: string
  readonly interval?: string
  readonly exchange?: string
  readonly tickSize?: number
  readonly lotSize?: number
  readonly pointValue?: number
  readonly instrumentType?: InstrumentType
  readonly hasVolume?: boolean
  readonly hasOpenInterest?: boolean
  readonly timezone?: string
  readonly session?: InstrumentSession
}

export type ScriptKind = 'study' | 'strategy'

export interface PineDiagnostic {
  code: string
  severity: 'error' | 'warning'
  line: number
  column: number
  length: number
  message: string
  fix: string
  sourceLine: string
}

export type PineInputType =
  | 'int'
  | 'float'
  | 'bool'
  | 'string'
  | 'color'
  | 'source'
  | 'timeframe'
  | 'session'

export interface PineInputSpec {
  id: string
  varName: string
  title: string
  type: PineInputType
  default: number | boolean | string
  min?: number
  max?: number
  step?: number
  options?: readonly string[]
  group?: string
  tooltip?: string
}

export interface Span {
  line: number
  column: number
  length: number
}

export type Expr =
  | { kind: 'number'; value: number; span: Span }
  | { kind: 'string'; value: string; span: Span }
  | { kind: 'bool'; value: boolean; span: Span }
  | { kind: 'na'; span: Span }
  | { kind: 'color'; value: string; span: Span }
  | { kind: 'ident'; name: string; span: Span }
  | { kind: 'member'; object: Expr; property: string; span: Span }
  | { kind: 'index'; target: Expr; index: Expr; span: Span }
  | { kind: 'unary'; op: string; arg: Expr; span: Span }
  | { kind: 'binary'; op: string; left: Expr; right: Expr; span: Span }
  | { kind: 'ternary'; cond: Expr; thenExpr: Expr; elseExpr: Expr; span: Span }
  | { kind: 'call'; callee: Expr; args: CallArg[]; span: Span }
  | { kind: 'array_literal'; items: Expr[]; span: Span }
  | { kind: 'if_expr'; branches: { cond: Expr | null; body: Stmt[] }[]; span: Span }
  | { kind: 'switch_expr'; disc: Expr | null; cases: { match: Expr | null; body: Stmt[] }[]; span: Span }

export interface CallArg {
  name?: string
  value: Expr
  span: Span
}

export interface FuncParam {
  name: string
  typeHint?: string
  defaultExpr?: Expr
}

export type Stmt =
  | {
      kind: 'var_decl'
      storage: 'let' | 'var' | 'varip'
      typeHint?: string
      name: string
      init: Expr
      span: Span
    }
  | {
      kind: 'tuple_decl'
      storage: 'let' | 'var'
      names: string[]
      init: Expr
      span: Span
    }
  | {
      kind: 'assign'
      target: string
      op: '=' | ':=' | '+=' | '-=' | '*=' | '/=' | '%='
      value: Expr
      span: Span
    }
  | {
      kind: 'member_assign'
      object: Expr
      property: string
      op: '=' | ':=' | '+=' | '-=' | '*=' | '/=' | '%='
      value: Expr
      span: Span
    }
  | {
      kind: 'type_decl'
      name: string
      fields: { name: string; typeHint?: string; defaultExpr?: Expr }[]
      span: Span
    }
  | {
      kind: 'enum_decl'
      name: string
      members: { name: string; title?: string }[]
      span: Span
    }
  | {
      kind: 'func_decl'
      name: string
      isMethod?: boolean
      params: FuncParam[]
      body: Stmt[]
      span: Span
    }
  | {
      kind: 'if'
      branches: { cond: Expr | null; body: Stmt[] }[]
      span: Span
    }
  | {
      kind: 'for'
      varName: string
      start: Expr
      end: Expr
      step?: Expr
      body: Stmt[]
      span: Span
    }
  | {
      kind: 'for_in'
      indexVar?: string
      varName: string
      iterable: Expr
      body: Stmt[]
      span: Span
    }
  | {
      kind: 'while'
      cond: Expr
      body: Stmt[]
      span: Span
    }
  | {
      kind: 'switch'
      disc: Expr | null
      cases: { match: Expr | null; body: Stmt[] }[]
      span: Span
    }
  | { kind: 'break'; span: Span }
  | { kind: 'continue'; span: Span }
  | { kind: 'expr'; expr: Expr; span: Span }

export interface PineScriptProgram {
  version: 1
  pineVersion: number
  kind: ScriptKind
  title: string
  shorttitle: string
  overlay: boolean
  inputs: PineInputSpec[]
  statements: Stmt[]
  sourceHash: string
}

export interface CompilePineResult {
  ok: boolean
  kind?: ScriptKind
  diagnostics: PineDiagnostic[]
  line?: number
  program?: PineScriptProgram
}
