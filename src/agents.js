import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { escapeHtml } from './markdown.js';

export const AGENT_COLLECTION = 'agentMessages';
export const ME = 'me';

const KIND_LABELS = {
  instruction: 'Instruction',
  question: 'Question',
  update: 'Update',
  reply: 'Reply',
};

const FILTERS = [
  { id: 'needs-me', label: 'Needs me' },
  { id: 'open', label: 'Open' },
  { id: 'done', label: 'Done' },
  { id: 'all', label: 'All' },
];

function toMillis(value) {
  if (!value) return Date.now();
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return Number(value) || Date.now();
}

function timeAgo(ms) {
  const seconds = Math.round((Date.now() - ms) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function formatText(text) {
  return escapeHtml(text).replace(
    /https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g,
    (url) => `<a href="${url}" target="_blank" rel="noreferrer">${url}</a>`,
  );
}

/** Groups flat messages into threads (top-level message + replies, oldest reply first). */
export function buildThreads(messages) {
  const tops = messages.filter((msg) => !msg.replyTo);
  const byParent = new Map();
  for (const msg of messages) {
    if (!msg.replyTo) continue;
    if (!byParent.has(msg.replyTo)) byParent.set(msg.replyTo, []);
    byParent.get(msg.replyTo).push(msg);
  }
  return tops
    .map((top) => {
      const replies = (byParent.get(top.id) || []).sort((a, b) => a.createdAt - b.createdAt);
      const last = replies.at(-1) || top;
      // A thread needs you when it's open and the latest word is an agent's question.
      const needsMe = top.status === 'open' && last.author !== ME && last.kind === 'question';
      return { ...top, replies, last, needsMe, lastActivity: last.createdAt };
    })
    .sort((a, b) => b.lastActivity - a.lastActivity);
}

export function createAgentInbox({ container, db, onStatusChange, onSummaryChange }) {
  const messagesCollection = () => collection(db, AGENT_COLLECTION);
  const messageRef = (id) => doc(db, AGENT_COLLECTION, id);

  let threads = [];
  let loaded = false;
  let loadError = false;
  let activeFilter = localStorage.getItem('agents_filter') || 'open';
  const drafts = new Map();

  container.innerHTML = `
    <div class="agents-inner">
      <form class="agents-composer" id="agents-composer" autocomplete="off">
        <textarea id="agents-new-text" class="agents-textarea" rows="3" maxlength="20000" placeholder="Write an instruction or input for your agents…  (⌘/Ctrl+Enter to post)" aria-label="New instruction"></textarea>
        <div class="agents-composer-row">
          <label class="agents-to">
            <span>For</span>
            <input id="agents-new-to" maxlength="60" placeholder="any agent" aria-label="Target agent (optional)" />
          </label>
          <button class="button" type="submit">Post instruction</button>
        </div>
      </form>
      <div class="agents-toolbar">
        <div class="data-filters" id="agents-filters"></div>
        <span class="agents-hint">Agents: see <code>AGENT_INBOX.md</code> in the repo</span>
      </div>
      <div class="agents-list" id="agents-list"></div>
    </div>`;

  const composer = container.querySelector('#agents-composer');
  const newText = container.querySelector('#agents-new-text');
  const newTo = container.querySelector('#agents-new-to');
  const filterBar = container.querySelector('#agents-filters');
  const listEl = container.querySelector('#agents-list');

  function filteredThreads() {
    if (activeFilter === 'needs-me') return threads.filter((t) => t.needsMe);
    if (activeFilter === 'open') return threads.filter((t) => t.status === 'open');
    if (activeFilter === 'done') return threads.filter((t) => t.status === 'done');
    return threads;
  }

  function summary() {
    return {
      needsMe: threads.filter((t) => t.needsMe).length,
      open: threads.filter((t) => t.status === 'open').length,
      total: threads.length,
    };
  }

  function renderMessage(msg, isTop) {
    const mine = msg.author === ME;
    const kindLabel = KIND_LABELS[msg.kind] || msg.kind;
    return `<div class="agent-msg ${mine ? 'mine' : 'theirs'} ${isTop ? 'top' : ''}">
      <div class="agent-msg-meta">
        <span class="agent-author">${mine ? 'You' : `🤖 ${escapeHtml(msg.author)}`}</span>
        ${isTop || msg.kind !== 'reply' ? `<span class="agent-kind" data-kind="${escapeHtml(msg.kind)}">${escapeHtml(kindLabel)}</span>` : ''}
        ${isTop && msg.to ? `<span class="agent-to">→ ${escapeHtml(msg.to)}</span>` : ''}
        <span class="agent-time" title="${escapeHtml(new Date(msg.createdAt).toLocaleString())}">${timeAgo(msg.createdAt)}</span>
        ${isTop ? '' : `<button type="button" class="agent-mini-btn" data-action="delete-msg" data-id="${escapeHtml(msg.id)}" title="Delete this reply" aria-label="Delete reply">×</button>`}
      </div>
      <div class="agent-msg-text">${formatText(msg.text)}</div>
    </div>`;
  }

  function renderThread(thread) {
    const id = escapeHtml(thread.id);
    const draft = escapeHtml(drafts.get(thread.id) || '');
    return `<article class="agent-thread ${thread.status} ${thread.needsMe ? 'needs-me' : ''}" data-thread="${id}">
      ${thread.needsMe ? '<div class="agent-needs-me">Waiting for your answer</div>' : ''}
      ${renderMessage(thread, true)}
      ${thread.replies.length ? `<div class="agent-replies">${thread.replies.map((r) => renderMessage(r, false)).join('')}</div>` : ''}
      <form class="agent-reply-form" data-reply-form="${id}">
        <textarea class="agents-textarea agent-reply-input" rows="1" maxlength="20000" data-draft="${id}" placeholder="${thread.needsMe ? 'Type your answer…' : 'Reply…'}  (⌘/Ctrl+Enter)" aria-label="Reply">${draft}</textarea>
        <div class="agent-thread-actions">
          <button type="submit" class="button agent-reply-btn">Reply</button>
          <button type="button" class="cancel-button" data-action="toggle-status">${thread.status === 'open' ? '✓ Mark done' : 'Reopen'}</button>
          <button type="button" class="data-icon-btn delete" data-action="delete-thread" title="Delete thread" aria-label="Delete thread">×</button>
        </div>
      </form>
    </article>`;
  }

  function render() {
    const counts = summary();
    filterBar.innerHTML = FILTERS.map((opt) => {
      const n = opt.id === 'needs-me' ? counts.needsMe : opt.id === 'open' ? counts.open : null;
      return `<button type="button" class="data-filter-chip ${opt.id === activeFilter ? 'active' : ''}" data-filter="${opt.id}">${opt.label}${n ? ` · ${n}` : ''}</button>`;
    }).join('');

    // Preserve focus and caret in whichever reply box you're typing in.
    const focused = document.activeElement;
    const focusedDraft = listEl.contains(focused) ? focused.dataset.draft : null;
    const selection = focusedDraft ? [focused.selectionStart, focused.selectionEnd] : null;

    const visible = filteredThreads();
    if (!loaded) {
      listEl.innerHTML = `<div class="data-empty"><p>${loadError ? 'Could not load agent messages. Check that the Firestore rules have been deployed.' : 'Loading…'}</p></div>`;
    } else if (!visible.length) {
      const emptyText = {
        'needs-me': 'No agent is waiting on you right now.',
        open: 'No open threads. Post an instruction above, or ask an agent to read this tab.',
        done: 'Nothing marked done yet.',
        all: 'No messages yet. Post an instruction above, or ask an agent to read this tab.',
      }[activeFilter];
      listEl.innerHTML = `<div class="data-empty"><p>${emptyText}</p></div>`;
    } else {
      listEl.innerHTML = visible.map(renderThread).join('');
    }

    if (focusedDraft) {
      const box = listEl.querySelector(`[data-draft="${CSS.escape(focusedDraft)}"]`);
      if (box) {
        box.focus();
        box.setSelectionRange(selection[0], selection[1]);
      }
    }
    onSummaryChange?.(counts);
  }

  async function postMessage(fields) {
    await addDoc(messagesCollection(), {
      author: ME,
      to: '',
      kind: 'instruction',
      text: '',
      replyTo: '',
      status: 'open',
      ...fields,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  async function submitNew() {
    const text = newText.value.trim();
    if (!text) return;
    const to = newTo.value.trim();
    newText.value = '';
    try {
      await postMessage({ text, to, kind: 'instruction' });
      if (activeFilter === 'done' || activeFilter === 'needs-me') {
        activeFilter = 'open';
        localStorage.setItem('agents_filter', activeFilter);
        render();
      }
      onStatusChange?.('Instruction posted');
    } catch (error) {
      newText.value = text;
      onStatusChange?.('Could not post instruction', 'error');
      console.error(error);
    }
  }

  async function submitReply(threadId) {
    const text = (drafts.get(threadId) || '').trim();
    if (!text) return;
    drafts.delete(threadId);
    const thread = threads.find((t) => t.id === threadId);
    try {
      await postMessage({ text, kind: 'reply', replyTo: threadId, status: 'open' });
      // Replying to a finished thread reopens it so agents notice.
      if (thread && thread.status === 'done') {
        await updateDoc(messageRef(threadId), { status: 'open', updatedAt: serverTimestamp() });
      }
      onStatusChange?.('Reply posted');
    } catch (error) {
      drafts.set(threadId, text);
      render();
      onStatusChange?.('Could not post reply', 'error');
      console.error(error);
    }
  }

  async function deleteThread(threadId) {
    const thread = threads.find((t) => t.id === threadId);
    if (!thread || !window.confirm('Delete this thread and all its replies?')) return;
    try {
      const replies = await getDocs(query(messagesCollection(), where('replyTo', '==', threadId)));
      const batch = writeBatch(db);
      replies.forEach((reply) => batch.delete(reply.ref));
      batch.delete(messageRef(threadId));
      await batch.commit();
      drafts.delete(threadId);
      onStatusChange?.('Thread deleted');
    } catch (error) {
      onStatusChange?.('Could not delete thread', 'error');
      console.error(error);
    }
  }

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    submitNew();
  });

  newText.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submitNew();
    }
  });

  filterBar.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-filter]');
    if (!btn) return;
    activeFilter = btn.dataset.filter;
    localStorage.setItem('agents_filter', activeFilter);
    render();
  });

  listEl.addEventListener('input', (event) => {
    const box = event.target.closest('[data-draft]');
    if (!box) return;
    drafts.set(box.dataset.draft, box.value);
    box.style.height = 'auto';
    box.style.height = `${Math.min(box.scrollHeight, 240)}px`;
  });

  listEl.addEventListener('keydown', (event) => {
    const box = event.target.closest('[data-draft]');
    if (box && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submitReply(box.dataset.draft);
    }
  });

  listEl.addEventListener('submit', (event) => {
    const form = event.target.closest('[data-reply-form]');
    if (!form) return;
    event.preventDefault();
    submitReply(form.dataset.replyForm);
  });

  listEl.addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const threadId = btn.closest('[data-thread]')?.dataset.thread;
    const { action } = btn.dataset;
    if (action === 'toggle-status' && threadId) {
      const thread = threads.find((t) => t.id === threadId);
      if (!thread) return;
      try {
        await updateDoc(messageRef(threadId), {
          status: thread.status === 'open' ? 'done' : 'open',
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        onStatusChange?.('Could not update thread', 'error');
        console.error(error);
      }
    } else if (action === 'delete-thread' && threadId) {
      deleteThread(threadId);
    } else if (action === 'delete-msg') {
      if (!window.confirm('Delete this reply?')) return;
      try {
        await deleteDoc(messageRef(btn.dataset.id));
      } catch (error) {
        onStatusChange?.('Could not delete reply', 'error');
        console.error(error);
      }
    }
  });

  const unsubscribe = onSnapshot(
    query(messagesCollection(), orderBy('createdAt', 'asc')),
    (snapshot) => {
      const messages = snapshot.docs.map((item) => {
        const data = item.data({ serverTimestamps: 'estimate' });
        return {
          id: item.id,
          author: String(data.author || 'agent'),
          to: String(data.to || ''),
          kind: String(data.kind || 'update'),
          text: String(data.text || ''),
          replyTo: String(data.replyTo || ''),
          status: data.status === 'done' ? 'done' : 'open',
          createdAt: toMillis(data.createdAt),
        };
      });
      threads = buildThreads(messages);
      loaded = true;
      loadError = false;
      render();
    },
    (error) => {
      loadError = true;
      render();
      console.error(error);
    },
  );

  // Keep the relative timestamps fresh.
  const refreshTimer = setInterval(() => {
    if (container.offsetParent !== null && !listEl.contains(document.activeElement)) render();
  }, 60000);

  render();

  function getCopyText() {
    if (!loaded) return '';
    const visible = filteredThreads();
    if (!visible.length) return '';
    return visible
      .map((thread) => {
        const who = thread.author === ME ? 'You' : thread.author;
        const kind = KIND_LABELS[thread.kind] || thread.kind;
        const target = thread.to ? ` -> ${thread.to}` : '';
        const status = thread.status === 'done' ? 'DONE' : thread.needsMe ? 'WAITING FOR YOU' : 'OPEN';
        const lines = [`[${status}] ${who} (${kind}${target}):`, thread.text];
        for (const reply of thread.replies) {
          const replyWho = reply.author === ME ? 'You' : reply.author;
          const replyKind =
            reply.kind !== 'reply' ? ` (${KIND_LABELS[reply.kind] || reply.kind})` : '';
          lines.push('', `  ${replyWho}${replyKind}:`, ...reply.text.split('\n').map((line) => `  ${line}`));
        }
        return lines.join('\n');
      })
      .join('\n\n---\n\n');
  }

  return {
    summary,
    getCopyText,
    focus() {
      newText.focus();
    },
    destroy() {
      unsubscribe();
      clearInterval(refreshTimer);
    },
  };
}
