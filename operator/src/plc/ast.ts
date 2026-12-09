export interface Pos { line: number; col: number }

export type TypeRef =
  | { kind: 'named'; name: string; pos: Pos }
  | { kind: 'array'; ranges: [Expr, Expr][]; elem: TypeRef; pos: Pos }
  | { kind: 'string'; len: Expr; pos: Pos };

export interface VarDecl {
  names: string[];
  type: TypeRef;
  init?: Initializer;
  at?: string; // direct address
  pos: Pos;
}
export type Initializer =
  | { kind: 'expr'; expr: Expr }
  | { kind: 'array'; items: { count?: Expr; value: Initializer }[] }
  | { kind: 'struct'; fields: { name: string; value: Initializer }[] };

export type VarSectionKind = 'VAR' | 'VAR_INPUT' | 'VAR_OUTPUT' | 'VAR_IN_OUT' | 'VAR_GLOBAL' | 'VAR_EXTERNAL' | 'VAR_TEMP';
export interface VarSection { kind: VarSectionKind; constant: boolean; retain: boolean; decls: VarDecl[] }

export interface Pou {
  kind: 'PROGRAM' | 'FUNCTION' | 'FUNCTION_BLOCK';
  name: string;
  returnType?: TypeRef;
  sections: VarSection[];
  body: Stmt[];
  pos: Pos;
}

export type TypeDecl =
  | { kind: 'struct'; name: string; fields: VarDecl[]; pos: Pos }
  | { kind: 'alias'; name: string; type: TypeRef; pos: Pos }
  | { kind: 'enum'; name: string; values: { name: string; value?: Expr }[]; pos: Pos };

export interface CompilationUnit {
  pous: Pou[];
  types: TypeDecl[];
  globals: VarSection[];
}

export type Expr =
  | { kind: 'int'; value: bigint; typePrefix?: string; pos: Pos }
  | { kind: 'real'; value: number; typePrefix?: string; pos: Pos }
  | { kind: 'bool'; value: boolean; pos: Pos }
  | { kind: 'time'; value: number; pos: Pos }
  | { kind: 'str'; value: string; pos: Pos }
  | { kind: 'name'; name: string; pos: Pos }
  | { kind: 'addr'; addr: string; pos: Pos }
  | { kind: 'member'; obj: Expr; name: string; pos: Pos }
  | { kind: 'index'; obj: Expr; indices: Expr[]; pos: Pos }
  | { kind: 'unary'; op: '-' | 'NOT' | '+'; expr: Expr; pos: Pos }
  | { kind: 'binary'; op: string; left: Expr; right: Expr; pos: Pos }
  | { kind: 'call'; name: string; args: CallArg[]; pos: Pos };

export interface CallArg { name?: string; output?: boolean; negate?: boolean; value: Expr }

export type Stmt =
  | { kind: 'assign'; target: Expr; value: Expr; pos: Pos }
  | { kind: 'call'; callee: Expr; args: CallArg[]; pos: Pos }
  | { kind: 'if'; branches: { cond: Expr; body: Stmt[] }[]; else?: Stmt[]; pos: Pos }
  | { kind: 'case'; selector: Expr; cases: { labels: CaseLabel[]; body: Stmt[] }[]; else?: Stmt[]; pos: Pos }
  | { kind: 'for'; var: string; from: Expr; to: Expr; by?: Expr; body: Stmt[]; pos: Pos }
  | { kind: 'while'; cond: Expr; body: Stmt[]; pos: Pos }
  | { kind: 'repeat'; body: Stmt[]; cond: Expr; pos: Pos }
  | { kind: 'exit'; pos: Pos }
  | { kind: 'continue'; pos: Pos }
  | { kind: 'return'; pos: Pos }
  | { kind: 'empty'; pos: Pos };

export type CaseLabel = { kind: 'value'; value: Expr } | { kind: 'range'; lo: Expr; hi: Expr };
