'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/icon';
import { StatusBadge } from '../../components/console-ui';
import { BrowserTransportNotice } from '../../components/browser-transport-notice';
import { api, ApiError, mutate } from '../../lib/api';
import { requestId } from '../../lib/request-id';
import { AssistantRunReport } from './assistant-run-report';
import { SanitizedMarkdown } from './markdown-view';
import {
  answerHref,
  providerIssueMessage,
  replyOutcomeBadge,
  starterPrompts,
  uuid,
  type Capabilities,
  type Conversation,
  type Message,
  type Sent,
  type Turn,
} from './assistant-data';
import styles from './assistant.module.css';

type Pending = { id: string; message: Message };
const MAX_TURNS = 50;
const MAX_LENGTH = 2000;

export function AssistantChat({
  id,
  initial,
  prompt,
  focusOnOpen,
  capabilities,
  compact = false,
  onSaved,
}: {
  id: string | null;
  initial?: Conversation;
  prompt: string;
  focusOnOpen: boolean;
  capabilities?: Capabilities;
  compact?: boolean;
  onSaved: (value: Conversation, first: boolean) => void;
}) {
  const [conversation, setConversation] = useState(initial);
  const [loading, setLoading] = useState(Boolean(id && !initial));
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [text, setText] = useState(prompt);
  const [reportSelection, setReportSelection] = useState<string | null>();
  const [pending, setPending] = useState<Pending>();
  const [sendError, setSendError] = useState<{ message: string; conflict: boolean }>();
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const chat = useRef<HTMLElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const exchanges = useRef<HTMLDivElement>(null);
  const scrollToLatest = useRef(false);

  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { if (initial) textarea.current?.focus({ preventScroll: true }); }, [initial]);
  useEffect(() => { if (focusOnOpen && !loading) chat.current?.focus({ preventScroll: true }); }, [focusOnOpen, loading]);

  useEffect(() => {
    if (!id || (initial && reload === 0)) return;
    if (!uuid.test(id)) {
      setLoadError('That conversation link is invalid.');
      setLoading(false);
      return;
    }
    let current = true;
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void api<Conversation>(`/api/assistant/conversations/${id}`, { signal: controller.signal })
      .then(value => {
        if (!current) return;
        scrollToLatest.current = true;
        setConversation(value);
      })
      .catch(reason => { if (current) setLoadError(reason.message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; controller.abort(); };
  }, [id, initial, reload]);

  const turns = conversation?.turns ?? [];
  const report = reportSelection === undefined
    ? turns.findLast(turn => turn.reply.analysis?.observations.length)
    : turns.find(turn => turn.requestId === reportSelection && turn.reply.analysis?.observations.length);
  const full = turns.length >= MAX_TURNS;
  const welcome = !loading && !loadError && turns.length === 0 && !busy;
  const blocked = loading || Boolean(loadError) || full;

  useEffect(() => {
    const viewport = log.current;
    const latest = exchanges.current?.lastElementChild;
    if (!scrollToLatest.current || !viewport || !latest) return;
    viewport.scrollTop += latest.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 16;
    scrollToLatest.current = false;
  }, [busy, loading, turns.length]);

  async function send(overrideText?: string, overrideReportId?: string | null) {
    const rawText = overrideText ?? text;
    if (sending.current || blocked || sendError?.conflict || !rawText.trim()) return;
    const messageText = rawText.trim();
    const reportId = overrideReportId !== undefined ? overrideReportId : (report?.requestId ?? null);
    const request = pending?.message.text === messageText && pending.message.recordId === reportId ? pending : {
      id: id ?? pending?.id ?? requestId(),
      message: { requestId: requestId(), expectedTurns: turns.length, text: messageText, task: reportId ? 'REPORT' : 'ASK', recordId: reportId },
    } satisfies Pending;
    sending.current = true;
    scrollToLatest.current = true;
    setPending(request);
    setBusy(true);
    setSendError(undefined);
    try {
      const saved = await mutate<Sent>(`/api/assistant/conversations/${request.id}/messages`, 'POST', request.message);
      const next = { summary: saved.summary, turns: [...turns, saved.turn] };
      if (!active.current) { onSaved(next, false); return; }
      scrollToLatest.current = true;
      setConversation(next);
      if (overrideText === undefined) setText('');
      setPending(undefined);
      onSaved(next, id === null);
      if (id && saved.summary.turnCount !== next.turns.length) setReload(value => value + 1);
    } catch (reason) {
      if (active.current) {
        if (overrideText !== undefined) setText(overrideText);
        setSendError({
          message: reason instanceof Error ? reason.message : 'Could not send the message.',
          conflict: Boolean(id && reason instanceof ApiError && reason.status === 409),
        });
      }
    } finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }

  function reloadChat() {
    setSendError(undefined);
    setPending(undefined);
    setReload(value => value + 1);
  }

  const composerId = compact ? 'assistant-dock-message' : 'assistant-message';
  const hintId = compact ? 'assistant-dock-message-hint' : 'assistant-message-hint';

  const composerBlock = full ? (
    <p className={styles.limitNotice} role="status">
      This thread reached 50 turns. Start a new thread to continue.
    </p>
  ) : (
    <form onSubmit={event => { event.preventDefault(); void send(); }} aria-label="Write a message">
      {sendError && (
        <div className={styles.sendError}>
          <p className={styles.error} role="alert">{sendError.message}</p>
          {sendError.conflict && <button type="button" onClick={reloadChat}>Reload</button>}
        </div>
      )}
      <div className={styles.composer}>
        <label className={styles.screenReader} htmlFor={composerId}>Message</label>
        <textarea
          id={composerId}
          ref={textarea}
          value={busy ? '' : text}
          onChange={event => setText(event.target.value)}
          maxLength={MAX_LENGTH}
          rows={2}
          readOnly={busy}
          placeholder="Ask about k6 scripts, SLO bounds, or run results…"
          aria-describedby={hintId}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <div className={styles.composerBar}>
          {report ? (
            <div className={styles.reportContext}>
              <a href={`#analysis-${report.requestId}`} aria-label="View attached report">
                {report.reply.analysis?.comparison ? 'Comparison attached' : 'Run report attached'}
              </a>
              <button
                type="button"
                aria-label="Remove report context"
                disabled={busy}
                onClick={() => {
                  setReportSelection(null);
                  textarea.current?.focus({ preventScroll: true });
                }}
              >
                ×
              </button>
            </div>
          ) : (
            <span />
          )}
          <div className={styles.composerActions}>
            {text.length >= MAX_LENGTH * 0.9 && (
              <span className={styles.charCount}>{text.length}/{MAX_LENGTH}</span>
            )}
            <button
              type="submit"
              className={styles.send}
              aria-label="Send message"
              disabled={busy || !text.trim() || sendError?.conflict}
            >
              <Icon name="send" width={14} height={14} />
              <span>Send</span>
            </button>
          </div>
        </div>
      </div>
      <p id={hintId} className={styles.hint}>
        AI Assistant · Advisory only · Saved in history · Keep secrets out of chat.
      </p>
      <BrowserTransportNotice className={styles.transport} />
    </form>
  );

  return (
    <section
      ref={chat}
      tabIndex={-1}
      className={compact ? `${styles.chat} ${styles.chatCompact}` : styles.chat}
      data-welcome={welcome}
      aria-label="Assistant chat"
    >
      {loading || loadError ? (
        <div className={styles.chatState}>
          {loading ? (
            <p className={styles.loadingText} role="status">Loading conversation…</p>
          ) : (
            <div className={styles.errorState}>
              <h1>Cannot open conversation</h1>
              <p role="alert" className={styles.error}>{loadError}</p>
              <div className={styles.errorActions}>
                {id && uuid.test(id) && <button type="button" onClick={reloadChat}>Retry</button>}
                <Link href="/assistant/">New thread</Link>
              </div>
            </div>
          )}
        </div>
      ) : welcome ? (
        <div className={styles.welcomeWrap}>
          <div className={styles.welcome}>
            <div className={styles.welcomeHead}>
              {compact ? <h2>Assistant</h2> : <h1>Assistant</h1>}
              {(capabilities?.enabled === false || capabilities?.providerAvailable === false) && (
                <p className={styles.offlineNotice}>AI Assistant is currently offline. Built-in guidance is still available.</p>
              )}
            </div>

            <div className={styles.welcomeComposer}>
              {composerBlock}
            </div>

            <div className={styles.promptRow} role="group" aria-label="Example questions">
              {starterPrompts.map(item => (
                <button
                  type="button"
                  key={item}
                  className={styles.promptChip}
                  onClick={() => {
                    if (!text || text === prompt || starterPrompts.includes(text)) setText(item);
                    textarea.current?.focus();
                  }}
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div ref={log} className={styles.scroll}>
            <div className={styles.transcript}>
              <header className={styles.transcriptHeader}>
                {compact
                  ? <h2 title={conversation?.summary.title}>{conversation?.summary.title ?? 'New thread'}</h2>
                  : <h1 title={conversation?.summary.title}>{conversation?.summary.title ?? 'New thread'}</h1>}
                <span className={styles.transcriptMeta}>
                  {`${turns.length} ${turns.length === 1 ? 'turn' : 'turns'}`}
                </span>
              </header>

              <div ref={exchanges} className={styles.turns} role="log" aria-label="Conversation messages">
                {turns.map(turn => (
                  <Exchange
                    key={turn.requestId}
                    turn={turn}
                    disabled={busy || full}
                    onAsk={() => { setReportSelection(turn.requestId); textarea.current?.focus({ preventScroll: true }); }}
                    onRetry={() => {
                      const retryReportId = turn.task === 'REPORT' ? turn.recordId : null;
                      setReportSelection(retryReportId);
                      void send(turn.text, retryReportId);
                    }}
                  />
                ))}
                {busy && pending && (
                  <div className={styles.exchange}>
                    <Question text={pending.message.text} />
                    <p className={styles.thinking} role="status">Thinking…</p>
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className={styles.composerDock}>
            <div className={styles.composerInner}>
              {composerBlock}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function Question({ text }: { text: string }) {
  return (
    <div className={styles.question}>
      <span className={styles.screenReader}>You</span>
      <p>{text}</p>
    </div>
  );
}

function Exchange({ turn, onAsk, onRetry, disabled }: { turn: Turn; onAsk: () => void; onRetry: () => void; disabled: boolean }) {
  const hasSavedEvidence = turn.reply.links.some(link => link.destination === 'RUN_EVIDENCE');
  const outcome = replyOutcomeBadge(turn.reply);
  return (
    <div className={styles.exchange}>
      <Question text={turn.text} />
      <article className={styles.answer} aria-label="Assistant reply">
        {!turn.reply.analysis && (
          <div className={styles.replyMeta}>
            <StatusBadge tone={outcome.tone}>{outcome.label}</StatusBadge>
          </div>
        )}
        {turn.reply.suggestion && hasSavedEvidence ? (
          <>
            <SanitizedMarkdown text={turn.reply.text} className={styles.copy} />
            <details className={styles.guidance}>
              <summary>AI Assistant suggestions</summary>
              <SanitizedMarkdown text={turn.reply.suggestion} className={styles.copy} />
            </details>
          </>
        ) : turn.reply.suggestion ? (
          <>
            <SanitizedMarkdown text={turn.reply.suggestion} className={styles.copy} />
            <details className={styles.guidance}>
              <summary>Details</summary>
              <SanitizedMarkdown text={turn.reply.text} className={styles.copy} />
            </details>
          </>
        ) : (
          <SanitizedMarkdown text={turn.reply.text} className={styles.copy} />
        )}
        {turn.reply.analysis && (
          <AssistantRunReport id={turn.requestId} report={turn.reply.analysis} onAsk={onAsk} disabled={disabled} />
        )}
        {turn.reply.providerUnavailable && !turn.reply.analysis && (
          <div className={styles.replyActions}>
            <p className={styles.waiting}>
              {providerIssueMessage(
                turn.reply.providerIssue,
                !/built-in guidance/i.test(turn.reply.text ?? ''),
              )}
            </p>
            <button type="button" disabled={disabled} onClick={onRetry}>Retry</button>
          </div>
        )}
        {turn.reply.links.length > 0 && (
          <ul className={styles.links} aria-label="Related pages">
            {turn.reply.links.map(link => {
              const href = answerHref(link);
              const label = turn.reply.analysis?.status === 'PROVIDER_UNAVAILABLE' && link.destination === 'RUN_EVIDENCE' && link.recordId === turn.recordId
                ? 'Return to run evidence to retry' : link.label;
              return href && (
                <li key={href}>
                  <Link href={href}>{label}<Icon name="arrow" width={12} height={12} /></Link>
                </li>
              );
            })}
          </ul>
        )}
      </article>
    </div>
  );
}
