import { useEffect, useRef } from 'react';
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection, Decoration, DecorationSet } from '@codemirror/view';
import { EditorState, StateEffect, StateField, Compartment } from '@codemirror/state';
import { StreamLanguage, syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching } from '@codemirror/language';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { searchKeymap } from '@codemirror/search';
import { autocompletion, CompletionContext } from '@codemirror/autocomplete';
import { tags as t } from '@lezer/highlight';
import { KEYWORDS } from '../../core/lexer';

const TYPES = new Set(['STRING', 'BOOL', 'SINT', 'INT', 'DINT', 'LINT', 'USINT', 'UINT', 'UDINT', 'ULINT', 'BYTE', 'WORD', 'DWORD', 'LWORD', 'REAL', 'LREAL', 'TIME', 'TON', 'TOF', 'TP', 'R_TRIG', 'F_TRIG', 'SR', 'RS', 'CTU', 'CTD', 'CTUD']);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stToken(stream: any, state: { comment: number }): string | null {
    if (state.comment) {
      while (!stream.eol()) {
        if (stream.match('*)')) { state.comment--; if (!state.comment) return 'comment'; }
        else if (stream.match('(*')) state.comment++;
        else stream.next();
      }
      return 'comment';
    }
    if (stream.eatSpace()) return null;
    if (stream.match('(*')) { state.comment = 1; return stToken(stream, state); }
    if (stream.match('//')) { stream.skipToEnd(); return 'comment'; }
    if (stream.match(/^(T|TIME)#-?[0-9_.a-zA-Z]+/i)) return 'number';
    if (stream.match(/^(2|8|16)#[0-9A-Fa-f_]+/)) return 'number';
    if (stream.match(/^[A-Za-z]+#[-0-9A-Za-z_.]+/)) return 'number';
    if (stream.match(/^[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9]+)?/)) return 'number';
    if (stream.match(/^%[IQM][XBWDL]?[0-9.]+/i)) return 'atom';
    if (stream.match(/^'[^']*'/)) return 'string';
    const w = stream.match(/^[A-Za-z_][A-Za-z0-9_]*/) as RegExpMatchArray | null;
    if (w) {
      const up = w[0].toUpperCase();
      if (up === 'TRUE' || up === 'FALSE') return 'atom';
      if (KEYWORDS.has(up)) return 'keyword';
      if (TYPES.has(up)) return 'typeName';
      return 'variableName';
    }
    if (stream.match(/^(:=|=>|<=|>=|<>|\*\*)/)) return 'operator';
    stream.next();
    return 'operator';
}

const stLang = StreamLanguage.define<{ comment: number }>({
  startState: () => ({ comment: 0 }),
  token: stToken,
  languageData: { commentTokens: { line: '//', block: { open: '(*', close: '*)' } } },
});

const style = HighlightStyle.define([
  { tag: t.keyword, color: '#1f4fbf', fontWeight: '600' },
  { tag: t.typeName, color: '#0b7a75' },
  { tag: t.number, color: '#a3410b' },
  { tag: t.atom, color: '#8a2be2' },
  { tag: t.string, color: '#a3410b' },
  { tag: t.comment, color: '#6a8a5a', fontStyle: 'italic' },
  { tag: t.operator, color: '#555' },
]);

const setErrors = StateEffect.define<number[]>();
const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) if (e.is(setErrors)) {
      const doc = tr.state.doc;
      deco = Decoration.set(e.value.filter((l) => l >= 1 && l <= doc.lines).sort((a, b) => a - b)
        .map((l) => Decoration.line({ class: 'cm-error-line' }).range(doc.line(l).from)));
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export interface StEditorProps {
  value: string;
  onChange: (v: string) => void;
  errorLines?: number[];
  completions?: string[];
  readOnly?: boolean;
  minHeight?: number;
  /** Select this line and scroll to it; change `seq` to jump again to the same line. */
  goto?: { line: number; seq: number };
}

export function StEditor({ value, onChange, errorLines, completions, readOnly, minHeight, goto }: StEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const complRef = useRef<string[]>([]);
  complRef.current = completions ?? [];
  const ro = useRef(new Compartment());
  const syncing = useRef(false);

  useEffect(() => {
    const complete = (ctx: CompletionContext) => {
      const w = ctx.matchBefore(/[A-Za-z_][A-Za-z0-9_.]*/);
      if (!w || (w.from === w.to && !ctx.explicit)) return null;
      const words = [...KEYWORDS, ...TYPES, ...complRef.current];
      return { from: w.from, options: words.map((label) => ({ label, type: KEYWORDS.has(label) ? 'keyword' : TYPES.has(label) ? 'type' : 'variable' })) };
    };
    view.current = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(), history(), drawSelection(), highlightActiveLine(), indentOnInput(), bracketMatching(),
          stLang, syntaxHighlighting(style), errorField,
          autocompletion({ override: [complete] }),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          ro.current.of(EditorState.readOnly.of(!!readOnly)),
          EditorView.updateListener.of((u) => { if (u.docChanged && !syncing.current) onChangeRef.current(u.state.doc.toString()); }),
          EditorView.theme({ '&': { height: '100%', minHeight: `${minHeight ?? 80}px` }, '.cm-scroller': { fontFamily: 'Consolas, "Cascadia Mono", Menlo, monospace', fontSize: '13px' } }),
        ],
      }),
    });
    return () => view.current?.destroy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) {
      syncing.current = true;
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
      syncing.current = false;
    }
  }, [value]);
  useEffect(() => { view.current?.dispatch({ effects: setErrors.of(errorLines ?? []) }); }, [errorLines]);
  useEffect(() => {
    const v = view.current;
    if (!v || !goto || goto.line < 1 || goto.line > v.state.doc.lines) return;
    const ln = v.state.doc.line(goto.line);
    v.dispatch({ selection: { anchor: ln.from, head: ln.to }, effects: EditorView.scrollIntoView(ln.from, { y: 'center' }) });
    v.focus();
  }, [goto]);
  useEffect(() => { view.current?.dispatch({ effects: ro.current.reconfigure(EditorState.readOnly.of(!!readOnly)) }); }, [readOnly]);

  return <div className="st-editor" ref={host} />;
}
