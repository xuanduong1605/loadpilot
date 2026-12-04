'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { basicSetup } from 'codemirror';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { javascript, javascriptLanguage } from '@codemirror/lang-javascript';
import { completeFromList } from '@codemirror/autocomplete';
import { indentMore, indentLess } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { Icon } from '../../components/icon';
import styles from './scenarios.module.css';

const k6Completion = completeFromList([
  { label: 'http', type: 'namespace', info: 'k6/http — import http from \'k6/http\'' },
  { label: 'check', type: 'function', info: 'k6 check(value, predicates)' },
  { label: 'sleep', type: 'function', info: 'k6 sleep(seconds)' },
  { label: 'group', type: 'function', info: 'k6 group(name, callback)' },
  { label: '__ENV', type: 'variable', info: 'Execution environment; never embed credential values in source.' },
]);

export default function CodeEditor({
  value,
  onChange,
  disabled,
  sourceSize,
  fileName = 'script.js',
  dirty = false,
  statusHint,
  tray,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  sourceSize: string;
  fileName?: string;
  dirty?: boolean;
  statusHint?: string;
  tray?: ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const help = useRef<HTMLDetailsElement>(null);
  const view = useRef<EditorView | null>(null);
  const change = useRef(onChange);
  const external = useRef(false);
  const editing = useRef(new Compartment());
  const wrapping = useRef(new Compartment());
  const initialValue = useRef(value);
  const [position, setPosition] = useState({ line: 1, column: 1, lines: 1 });
  const [wrap, setWrap] = useState(false);
  const [ready, setReady] = useState(false);
  change.current = onChange;

  useEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initialValue.current,
        extensions: [
          basicSetup,
          javascript(),
          javascriptLanguage.data.of({ autocomplete: k6Completion }),
          syntaxHighlighting(HighlightStyle.define([
            { tag: tags.keyword, color: 'var(--syntax-keyword)', fontWeight: '600' },
            { tag: [tags.string, tags.special(tags.string)], color: 'var(--syntax-string)' },
            { tag: [tags.number, tags.bool, tags.null], color: 'var(--syntax-number)' },
            { tag: tags.comment, color: 'var(--syntax-comment)', fontStyle: 'italic' },
            { tag: [tags.function(tags.variableName), tags.definition(tags.variableName)], color: 'var(--syntax-fn)' },
          ])),
          editing.current.of([]),
          wrapping.current.of([]),
          EditorView.contentAttributes.of({ 'aria-label': 'Script source', spellcheck: 'false' }),
          EditorView.theme({
            '&': { fontSize: 'var(--text-code)', backgroundColor: 'var(--chrome)', color: 'var(--ink)' },
            '.cm-scroller': { fontFamily: 'var(--mono)', overflow: 'auto' },
            '.cm-content': { padding: '12px 0' },
            '.cm-gutters': { backgroundColor: 'var(--surface-subtle)', color: 'var(--muted)', borderColor: 'var(--line-subtle)' },
            '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--surface-hover)' },
            '&.cm-focused': { outline: 'none' },
            '.cm-panels': { backgroundColor: 'var(--surface-subtle)', color: 'var(--ink)', borderColor: 'var(--line)' },
            '.cm-search': { whiteSpace: 'normal' },
            '.cm-panel.cm-search .cm-textfield': { maxWidth: '100%', minHeight: '30px', border: '1px solid var(--line-control)', borderRadius: 'var(--radius-sm)', backgroundColor: 'var(--chrome)', color: 'var(--ink)', fontSize: 'inherit' },
            '.cm-panel.cm-search .cm-button': { minHeight: '30px', background: 'var(--surface)', color: 'var(--ink)', border: '1px solid var(--line-control)', borderRadius: 'var(--radius-sm)', fontSize: 'inherit', cursor: 'pointer' },
            '.cm-panel.cm-search .cm-button:hover': { background: 'var(--surface-hover)' },
            '.cm-tooltip': { maxWidth: 'min(360px, 85vw)', backgroundColor: 'var(--surface)', color: 'var(--ink)', borderColor: 'var(--line-strong)' },
            '.cm-tooltip-autocomplete > ul > li[aria-selected="true"]': { backgroundColor: 'var(--surface-active)', color: 'var(--ink)' },
            '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)' },
            '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--primary-soft)' },
            '.cm-selectionMatch': { backgroundColor: 'var(--primary-soft)' },
            '.cm-searchMatch': { backgroundColor: 'var(--warning-soft)', outline: '1px solid var(--warning)' },
            '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--warning-soft)' },
          }),
          EditorView.updateListener.of(update => {
            if (update.docChanged && !external.current) change.current(update.state.doc.toString());
            if (update.docChanged || update.selectionSet) {
              const line = update.state.doc.lineAt(update.state.selection.main.head);
              setPosition({ line: line.number, column: update.state.selection.main.head - line.from + 1, lines: update.state.doc.lines });
            }
          }),
        ],
      }),
    });
    view.current = editor;
    setReady(true);
    return () => { editor.destroy(); view.current = null; };
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (!editor || editor.state.doc.toString() === value) return;
    external.current = true;
    try { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } }); }
    finally { external.current = false; }
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: editing.current.reconfigure([EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)]) });
  }, [disabled]);

  useEffect(() => {
    view.current?.dispatch({ effects: wrapping.current.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap]);

  function command(action: (editor: EditorView) => boolean) {
    if (!view.current) return;
    action(view.current);
    view.current.focus();
  }

  return (
    <div
      className={styles.codeEditor}
      onKeyDown={event => {
        if (event.key === 'Escape' && help.current?.open) {
          help.current.open = false;
          help.current.querySelector('summary')?.focus();
        }
      }}
    >
      <div className={styles.editorTabBar}>
        <div className={styles.fileTab}>
          <Icon name="scenarios" width={14} height={14} />
          <span>{fileName}</span>
          {dirty && <span className={styles.dirtyDot} title="Unsaved changes" aria-label="Unsaved changes" />}
        </div>

        <div className={styles.editorTools} role="group" aria-label="Script editor tools">
          <button type="button" className={styles.toolBtn} disabled={disabled || !ready} onClick={() => command(openSearchPanel)}>
            <Icon name="search" width={13} height={13} />Find
          </button>
          <button type="button" className={styles.toolBtn} disabled={disabled || !ready} onClick={() => command(indentMore)}>
            Indent
          </button>
          <button type="button" className={styles.toolBtn} disabled={disabled || !ready} onClick={() => command(indentLess)}>
            Outdent
          </button>
          <button type="button" className={styles.toolBtn} disabled={!ready} aria-pressed={wrap} onClick={() => setWrap(v => !v)}>
            Wrap
          </button>
          <details className={styles.help} ref={help}>
            <summary aria-label="Keyboard shortcuts" title="Keyboard shortcuts">
              <Icon name="help" width={15} height={15} />
            </summary>
            <div className={styles.helpBody}>
              <h3>Keyboard shortcuts</h3>
              <dl>
                <dt>Find / replace</dt><dd><kbd>Ctrl/Cmd+F</kbd></dd>
                <dt>Completions</dt><dd><kbd>Ctrl+Space</kbd></dd>
                <dt>Undo</dt><dd><kbd>Ctrl/Cmd+Z</kbd></dd>
                <dt>Move focus</dt><dd><kbd>Tab</kbd></dd>
              </dl>
            </div>
          </details>
        </div>
      </div>

      {!ready && <p className={styles.loading} role="status">Loading code editor…</p>}
      <div className={styles.editorHost} ref={host} />
      {tray}

      <div className={styles.editorStatus}>
        <span className={styles.statusLeft}>
          <span className={styles.langPill}>JavaScript (k6)</span>
          <span>{sourceSize}</span>
          {statusHint && <span className={styles.statusHint}>{statusHint}</span>}
        </span>
        <span className={styles.statusRight}>
          Ln {position.line}, Col {position.column} · {position.lines} {position.lines === 1 ? 'line' : 'lines'}
        </span>
      </div>
    </div>
  );
}
