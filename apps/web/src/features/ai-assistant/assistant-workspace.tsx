'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { HANDOFF_DRAFT_STORAGE_KEY } from '../../components/assistant-dock';
import { Icon } from '../../components/icon';
import { api } from '../../lib/api';
import { AssistantChat } from './assistant-chat';
import {
  formatRelativeAge,
  promptFromQuery,
  type Capabilities,
  type Conversation,
  type History,
  type Summary,
} from './assistant-data';
import styles from './assistant.module.css';

export function AssistantWorkspace() {
  const router = useRouter();
  const query = useSearchParams();
  const id = query.get('chat');
  const queryPrompt = id ? '' : promptFromQuery(query.get('task'));
  const [handoffDraft, setHandoffDraft] = useState('');
  const [recent, setRecent] = useState<Conversation>();
  const [historyVersion, setHistoryVersion] = useState(0);
  const [newVersion, setNewVersion] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [focusTarget, setFocusTarget] = useState<string>();
  const [capabilities, setCapabilities] = useState<Capabilities>();
  const [threadCount, setThreadCount] = useState<number | null>(null);

  useEffect(() => {
    if (queryPrompt) return;
    try {
      const savedDraft = sessionStorage.getItem(HANDOFF_DRAFT_STORAGE_KEY);
      if (savedDraft) {
        sessionStorage.removeItem(HANDOFF_DRAFT_STORAGE_KEY);
        setHandoffDraft(savedDraft);
        setNewVersion(v => v + 1);
      }
    } catch { /* Storage unavailable */ }
  }, [queryPrompt]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void api<Capabilities>('/api/assistant/capabilities', { signal: controller.signal })
      .then(info => { if (active) setCapabilities(info); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, []);

  function newChat() {
    setRecent(undefined);
    setHandoffDraft('');
    setHistoryOpen(false);
    setFocusTarget('');
    setNewVersion(version => version + 1);
    router.push('/assistant/');
  }

  function saved(conversation: Conversation, first: boolean) {
    setHistoryVersion(version => version + 1);
    setHandoffDraft('');
    if (first) {
      setRecent(conversation);
      router.replace(`/assistant/?chat=${conversation.summary.id}`, { scroll: false });
    }
  }

  const prompt = queryPrompt || handoffDraft;
  const aiLive = capabilities?.providerAvailable !== false;

  return (
    <div className={styles.workspace} data-assistant data-transcript={Boolean(id)}>
      <header className={styles.mobileBar}>
        <span className={styles.mobileTitle}>Assistant</span>
        <div className={styles.mobileBarActions}>
          <button className={styles.mobileBtn} type="button" onClick={newChat}>
            <Icon name="plus" width={14} height={14} />New
          </button>
          <button
            className={styles.mobileBtn}
            type="button"
            aria-expanded={historyOpen}
            aria-controls="assistant-history"
            onClick={() => setHistoryOpen(open => !open)}
          >
            Threads{threadCount ? ` (${threadCount})` : ''}
          </button>
        </div>
      </header>

      <div className={styles.body}>
        <aside className={styles.history} id="assistant-history" data-open={historyOpen} aria-label="Conversation history">
          <div className={styles.railTop}>
            <button className={styles.newChat} type="button" onClick={newChat}>
              <Icon name="plus" width={14} height={14} />
              <span>New thread</span>
            </button>
          </div>

          <HistoryList
            key={historyVersion}
            selected={id}
            onCount={setThreadCount}
            onSelect={next => {
              if (next === id) return;
              setRecent(undefined);
              setHandoffDraft('');
              setHistoryOpen(false);
              setFocusTarget(next);
            }}
          />

          <div className={styles.railFooter}>
            <span className={styles.modelMeta} data-live={aiLive}>
              {aiLive ? 'Assistant ready' : 'Provider offline'}
            </span>
          </div>
        </aside>

        <AssistantChat
          key={id ?? `${prompt}-${newVersion}`}
          id={id}
          initial={recent?.summary.id === id ? recent : undefined}
          prompt={prompt}
          focusOnOpen={focusTarget === (id ?? '')}
          capabilities={capabilities}
          onSaved={saved}
        />
      </div>
    </div>
  );
}

const HISTORY_SIZE = 20;

function HistoryList({
  selected,
  onSelect,
  onCount,
}: {
  selected: string | null;
  onSelect: (id: string) => void;
  onCount: (count: number) => void;
}) {
  const [items, setItems] = useState<Summary[]>([]);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    onCount(items.length);
  }, [items.length, onCount]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api<History>(`/api/assistant/conversations?offset=${offset}`, { signal: controller.signal })
      .then(page => {
        if (!active) return;
        setItems(current => offset ? [...current, ...page.items.filter(item => !current.some(entry => entry.id === item.id))] : page.items);
        setHasMore(page.hasMore);
      })
      .catch(reason => { if (active) setError(reason.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [offset, retry]);

  return (
    <nav aria-label="Conversations" className={styles.historyList}>
      {items.length > 0 && (
        <ul>
          {items.map(item => (
            <li key={item.id}>
              <Link
                href={`/assistant/?chat=${item.id}`}
                scroll={false}
                onNavigate={() => onSelect(item.id)}
                aria-current={item.id === selected ? 'page' : undefined}
              >
                <span className={styles.threadTitle}>{item.title}</span>
                <time
                  className={styles.threadAge}
                  dateTime={item.updatedAt}
                  title={new Date(item.updatedAt).toLocaleString()}
                >
                  {formatRelativeAge(item.updatedAt)}
                </time>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {loading && <p className={styles.historyEmpty} role="status">Loading…</p>}
      {error && (
        <div className={styles.historyError}>
          <p role="alert" className={styles.error}>{error}</p>
          <button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button>
        </div>
      )}
      {hasMore && !loading && !error && (
        <button className={styles.loadMoreBtn} type="button" onClick={() => setOffset(value => value + HISTORY_SIZE)}>
          Show more
        </button>
      )}
      {!items.length && !loading && !error && (
        <p className={styles.historyEmpty}>No saved threads yet.</p>
      )}
    </nav>
  );
}
