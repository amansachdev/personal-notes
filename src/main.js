import { onAuthStateChanged, signInWithPopup, signOut } from 'firebase/auth';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  CLIPBOARD_DOC_ID,
  copyTextToSystemClipboard,
  createDataClipboard,
  parseClipboardItems,
  serializeClipboardItems,
} from './clipboard.js';
import { createAgentInbox } from './agents.js';
import { createRichEditor } from './editor.js';
import { auth, configured, db, googleProvider } from './firebase.js';
import { escapeHtml } from './markdown.js';
import {
  PLANNER_DOC_ID,
  createPlanner,
  parsePlannerItems,
  serializePlannerItems,
} from './planner.js';
import './style.css';

const root = document.querySelector('#app');
const tabsCollection = () => collection(db, 'notepadTabs');
const tabRef = (id) => doc(db, 'notepadTabs', id);

const ALLOWED_EMAILS = new Set([
  'sachdevaman7@gmail.com',
  'iamgamer786@gmail.com',
  'aman.sachdev.official@gmail.com',
]);
const ACTIVE_TAB_STORAGE_KEY = 'notepad_active_tab_id';
const THEME_STORAGE_KEY = 'notepad_theme';
const CLIPBOARD_BACKUP_KEY = 'notepad_clipboard_backup';
const PLANNER_BACKUP_KEY = 'notepad_planner_backup';

// Pinned system tabs: always present, can't be renamed or deleted.
const PLANNER_TAB_ID = '__planner';
const AGENTS_TAB_ID = '__agents';
const PINNED_TABS = [
  { id: PLANNER_TAB_ID, icon: '🗓', title: 'Planner' },
  { id: AGENTS_TAB_ID, icon: '🤖', title: 'AI Agents' },
];
const isPinnedTab = (id) => PINNED_TABS.some((tab) => tab.id === id);
// Firestore docs in notepadTabs that back special features rather than note tabs.
const SYSTEM_DOC_IDS = new Set([CLIPBOARD_DOC_ID, PLANNER_DOC_ID]);

let tabs = [];
let activeTabId = localStorage.getItem(ACTIVE_TAB_STORAGE_KEY) || null;
let initialTabSynced = false;
let seedInProgress = false;
let clipboardDocExists = false;
let clipboardDirty = false;
let plannerDocExists = false;
let plannerDirty = false;
let agentSummary = { needsMe: 0, open: 0, total: 0 };
const dirtyTabs = new Set();
const saveTimers = new Map();
let stopAppCleanup = null;

function setActiveTabId(id) {
  activeTabId = id;
  if (id) {
    localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, id);
  } else {
    localStorage.removeItem(ACTIVE_TAB_STORAGE_KEY);
  }
}

function getInitialTheme() {
  const saved = localStorage.getItem(THEME_STORAGE_KEY);
  if (saved === 'dark' || saved === 'light') return saved;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

let currentTheme = getInitialTheme();

function applyTheme(theme) {
  currentTheme = theme;
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(THEME_STORAGE_KEY, theme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', theme === 'dark' ? '#141714' : '#f5f4f0');
  }
  const themeBtn = document.querySelector('#theme-toggle');
  if (themeBtn) {
    const isDark = theme === 'dark';
    themeBtn.textContent = isDark ? '☀️' : '🌙';
    themeBtn.title = isDark ? 'Switch to light mode' : 'Switch to dark mode';
    themeBtn.setAttribute('aria-label', themeBtn.title);
  }
}

applyTheme(currentTheme);

function showSetup() {
  root.innerHTML = `<main class="center"><div class="brand"><span class="mark">n</span> notepad</div><section class="card"><h1>Set up your private notes.</h1><p>Add the Firebase web app configuration to the repository Actions secrets to enable syncing.</p><a class="button" href="https://github.com/amansachdev/personal-notes#setup" target="_blank" rel="noreferrer">Open setup guide</a></section></main>`;
}

function showAuthLoading() {
  root.innerHTML = `<main class="center"><div class="brand"><span class="mark">n</span> notepad</div><section class="card"><p class="auth-loading">Checking sign-in…</p></section></main>`;
}

function showLogin(errorMessage = '') {
  root.innerHTML = `<main class="center">
    <div class="brand"><span class="mark">n</span> notepad</div>
    <section class="card">
      <h1>Your notes, on every device.</h1>
      <p>Sign in with Google to view and edit your private notes, Planner, and Data Clipboard.</p>
      <button class="button" id="login" type="button">Continue with Google</button>
      <p class="auth-error" id="auth-error" ${errorMessage ? '' : 'hidden'}>${escapeHtml(errorMessage)}</p>
    </section>
    <footer>Private to your account</footer>
  </main>`;
  const loginBtn = document.querySelector('#login');
  const errorEl = document.querySelector('#auth-error');
  loginBtn.addEventListener('click', async () => {
    loginBtn.disabled = true;
    loginBtn.textContent = 'Opening Google…';
    errorEl.hidden = true;
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      loginBtn.disabled = false;
      loginBtn.textContent = 'Continue with Google';
      if (error?.code === 'auth/popup-closed-by-user' || error?.code === 'auth/cancelled-popup-request') {
        return;
      }
      errorEl.textContent =
        error?.code === 'auth/popup-blocked'
          ? 'Sign-in popup was blocked by your browser. Please allow popups for this site and try again.'
          : `Sign in failed: ${error.message}`;
      errorEl.hidden = false;
    }
  });
}

function showUnauthorized(user) {
  const email = user?.email || 'this account';
  root.innerHTML = `<main class="center">
    <div class="brand"><span class="mark">n</span> notepad</div>
    <section class="card">
      <h1>Access restricted.</h1>
      <p>Signed in as <strong>${escapeHtml(email)}</strong>, which doesn’t have access to this private notepad.</p>
      <div class="auth-actions">
        <button class="button" id="switch-account" type="button">Switch Google account</button>
        <button class="cancel-button" id="unauthorized-signout" type="button">Sign out</button>
      </div>
      <p class="auth-error" id="auth-error" hidden></p>
    </section>
    <footer>Private to your account</footer>
  </main>`;
  const errorEl = document.querySelector('#auth-error');
  document.querySelector('#switch-account').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    btn.disabled = true;
    errorEl.hidden = true;
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      btn.disabled = false;
      if (error?.code !== 'auth/popup-closed-by-user' && error?.code !== 'auth/cancelled-popup-request') {
        errorEl.textContent = `Sign in failed: ${error.message}`;
        errorEl.hidden = false;
      }
    }
  });
  document.querySelector('#unauthorized-signout').addEventListener('click', () => signOut(auth));
}

function startApp(user) {
  tabs = [];
  initialTabSynced = false;
  seedInProgress = false;
  clipboardDocExists = false;
  clipboardDirty = false;
  plannerDocExists = false;
  plannerDirty = false;
  agentSummary = { needsMe: 0, open: 0, total: 0 };
  dirtyTabs.clear();
  saveTimers.forEach((timer) => clearTimeout(timer));
  saveTimers.clear();

  const userLabel = escapeHtml(user.displayName || user.email || 'Signed in');
  const userAvatar = user.photoURL
    ? `<img src="${escapeHtml(user.photoURL)}" alt="" referrerpolicy="no-referrer">`
    : '';

  root.innerHTML = `<main class="notepad">
    <header>
      <div class="brand"><span class="mark">n</span> notepad</div>
      <div class="header-right">
        <div class="sync" aria-live="polite"><i></i><span id="status">Loading notes…</span></div>
        <button id="theme-toggle" class="theme-toggle-btn" type="button" title="Toggle dark mode" aria-label="Toggle dark mode">${currentTheme === 'dark' ? '☀️' : '🌙'}</button>
        <button id="toggle-data-panel" class="data-toggle-btn" type="button" title="Toggle persistent Data Clipboard" aria-expanded="true">
          <span class="data-toggle-icon">📋</span>
          <span>Data</span>
          <b id="data-count-badge" class="data-badge">0</b>
        </button>
        <span class="user" title="${escapeHtml(user.email || '')}">${userAvatar}<span class="user-name">${userLabel}</span></span>
        <button id="signout" class="signout-btn" type="button" title="Sign out">Sign out</button>
      </div>
    </header>
    <div class="workspace">
      <section class="notes-pane" id="notes-pane" data-view="note">
        <div class="tab-row">
          <nav class="tab-list" id="tab-list" role="tablist" aria-label="Notes"></nav>
          <div class="tab-row-actions">
            <button id="copy-page" class="copy-page-btn" type="button" title="Copy everything on the current page" aria-label="Copy everything on the current page" disabled>⧉ <span>Copy all</span></button>
            <button id="add-tab" class="add-tab" type="button" title="Create a new tab">＋ <span>New tab</span></button>
          </div>
        </div>
        <div class="format-toolbar" id="format-toolbar" role="toolbar" aria-label="Text formatting">
          <div class="toolbar-group">
            <button type="button" class="tool-btn" data-cmd="h1" title="Heading 1 (# + space)">H1</button>
            <button type="button" class="tool-btn" data-cmd="h2" title="Heading 2 (## + space)">H2</button>
            <button type="button" class="tool-btn" data-cmd="h3" title="Heading 3 (### + space)">H3</button>
          </div>
          <span class="toolbar-divider" aria-hidden="true"></span>
          <div class="toolbar-group">
            <button type="button" class="tool-btn tool-bold" data-cmd="bold" title="Bold (⌘/Ctrl+B or **text**)">B</button>
            <button type="button" class="tool-btn tool-italic" data-cmd="italic" title="Italic (⌘/Ctrl+I or *text*)">I</button>
            <button type="button" class="tool-btn tool-strike" data-cmd="strikeThrough" title="Strikethrough (⌘/Ctrl+Shift+X or ~~text~~)">S</button>
            <button type="button" class="tool-btn tool-mono" data-cmd="inlineCode" title="Inline code (⌘/Ctrl+E or \`code\`)">&lt;/&gt;</button>
          </div>
          <span class="toolbar-divider" aria-hidden="true"></span>
          <div class="toolbar-group">
            <button type="button" class="tool-btn" data-cmd="taskList" title="Checklist (- [ ] + space)">☑ <span>Task</span></button>
            <button type="button" class="tool-btn" data-cmd="ul" title="Bullet list (- + space)">• <span>List</span></button>
            <button type="button" class="tool-btn" data-cmd="ol" title="Numbered list (1. + space)">1. <span>List</span></button>
          </div>
          <span class="toolbar-divider" aria-hidden="true"></span>
          <div class="toolbar-group">
            <button type="button" class="tool-btn" data-cmd="blockquote" title="Quote (> + space)">❝ <span>Quote</span></button>
            <button type="button" class="tool-btn tool-mono" data-cmd="codeBlock" title="Code block (\`\`\` + space)">{ } <span>Code</span></button>
          </div>
        </div>
        <div id="note" class="note-editor" contenteditable="false" role="textbox" aria-multiline="true" aria-label="Note text" data-placeholder="Start typing or paste Markdown here… (try # Heading, - [ ] Task, **bold**)" spellcheck="true" data-empty="true" data-disabled="true"></div>
        <div id="planner-view" class="special-view planner-view" role="tabpanel" aria-label="Planner"></div>
        <div id="agents-view" class="special-view agents-view" role="tabpanel" aria-label="AI Agents"></div>
      </section>
      <aside id="data-panel" class="data-panel open" aria-label="Persistent Data Clipboard">
        <div class="data-panel-header">
          <div>
            <h2 class="data-panel-title">Data Clipboard</h2>
            <p class="data-panel-subtitle">Click any block to copy instantly</p>
          </div>
          <div class="data-panel-header-actions">
            <button id="add-data-btn" class="add-data-btn" type="button" title="Add new clipboard item">＋ Add item</button>
            <button id="close-data-panel" class="close-data-btn" type="button" title="Hide Data panel" aria-label="Hide Data panel">×</button>
          </div>
        </div>
        <div class="data-controls">
          <input id="data-search" class="data-search" type="search" placeholder="Filter links, addresses, text…" autocomplete="off" />
          <div id="data-filters" class="data-filters"></div>
        </div>
        <div id="data-list" class="data-list"></div>
      </aside>
    </div>
    <footer><span id="count"></span></footer>
  </main>
  <dialog id="rename-dialog" class="rename-dialog">
    <form id="rename-form">
      <label for="rename-input">Name this tab</label>
      <input id="rename-input" name="title" maxlength="80" autocomplete="off" required />
      <div class="dialog-actions"><button class="cancel-button" type="button" id="cancel-rename">Cancel</button><button class="button" type="submit">Save name</button></div>
    </form>
  </dialog>
  <dialog id="data-dialog" class="rename-dialog data-dialog">
    <form id="data-form">
      <label id="data-dialog-title">Add to Data Clipboard</label>
      <div class="field-group">
        <span class="field-label">Category</span>
        <div id="data-category-chips" class="category-chips"></div>
      </div>
      <div class="field-group">
        <label class="field-label" for="data-label-input">Label</label>
        <input id="data-label-input" name="label" maxlength="60" autocomplete="off" placeholder="e.g. LinkedIn, GitHub, Home Address" required />
      </div>
      <div class="field-group">
        <label class="field-label" for="data-value-input">Content to copy</label>
        <textarea id="data-value-input" name="value" rows="3" placeholder="Paste URL, address, or text…" required></textarea>
      </div>
      <div class="dialog-actions">
        <button class="cancel-button" type="button" id="cancel-data-dialog">Cancel</button>
        <button class="button" type="submit">Save item</button>
      </div>
    </form>
  </dialog>`;

  applyTheme(currentTheme);
  document.querySelector('#theme-toggle').addEventListener('click', () => {
    applyTheme(currentTheme === 'dark' ? 'light' : 'dark');
  });
  document.querySelector('#signout').addEventListener('click', async () => {
    localStorage.removeItem(CLIPBOARD_BACKUP_KEY);
    localStorage.removeItem(PLANNER_BACKUP_KEY);
    await signOut(auth);
  });

  const editorEl = document.querySelector('#note');
  const toolbarEl = document.querySelector('#format-toolbar');
  const tabList = document.querySelector('#tab-list');
  const copyPageBtn = document.querySelector('#copy-page');
  const status = document.querySelector('#status');
  const count = document.querySelector('#count');
  const renameDialog = document.querySelector('#rename-dialog');
  const renameInput = document.querySelector('#rename-input');
  let renamingTabId = null;
  let copyFeedbackTimer = null;
  let agentInbox = null;
  let richEditor = null;

  function setStatus(message, state = '') {
    status.textContent = message;
    status.dataset.state = state;
  }

  function activeTab() {
    return tabs.find((tab) => tab.id === activeTabId) || null;
  }

  async function persistClipboardToFirestore(items) {
    const serialized = serializeClipboardItems(items);
    localStorage.setItem('notepad_clipboard_backup', serialized);
    clipboardDirty = true;
    setStatus('Saving clipboard…');
    try {
      if (clipboardDocExists) {
        await updateDoc(tabRef(CLIPBOARD_DOC_ID), {
          text: serialized,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(tabRef(CLIPBOARD_DOC_ID), {
          title: CLIPBOARD_DOC_ID,
          text: serialized,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        clipboardDocExists = true;
      }
      clipboardDirty = false;
      setStatus('All changes saved');
    } catch (error) {
      clipboardDirty = false;
      setStatus('Could not sync clipboard', 'error');
      console.error(error);
    }
  }

  const dataClipboard = createDataClipboard({
    panel: document.querySelector('#data-panel'),
    toggleBtn: document.querySelector('#toggle-data-panel'),
    countBadge: document.querySelector('#data-count-badge'),
    dialog: document.querySelector('#data-dialog'),
    onStatusChange(message, state = '') {
      setStatus(message, state);
    },
    async onSaveItems(nextItems) {
      await persistClipboardToFirestore(nextItems);
    },
  });

  // Load cached clipboard items immediately while Firestore connects
  const cachedClipboard = localStorage.getItem('notepad_clipboard_backup');
  if (cachedClipboard) {
    dataClipboard.setItems(parseClipboardItems(cachedClipboard));
  }

  const notesPane = document.querySelector('#notes-pane');

  async function persistPlannerToFirestore(items) {
    const serialized = serializePlannerItems(items);
    localStorage.setItem(PLANNER_BACKUP_KEY, serialized);
    plannerDirty = true;
    setStatus('Saving planner…');
    try {
      if (plannerDocExists) {
        await updateDoc(tabRef(PLANNER_DOC_ID), { text: serialized, updatedAt: serverTimestamp() });
      } else {
        await setDoc(tabRef(PLANNER_DOC_ID), {
          title: PLANNER_DOC_ID,
          text: serialized,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        plannerDocExists = true;
      }
      // Only mark clean if no newer change was made while this save was in flight
      if (localStorage.getItem(PLANNER_BACKUP_KEY) === serialized) {
        plannerDirty = false;
        setStatus('All changes saved');
      }
    } catch (error) {
      plannerDirty = false;
      setStatus('Could not sync planner', 'error');
      console.error(error);
    }
  }

  const planner = createPlanner({
    container: document.querySelector('#planner-view'),
    onSaveItems: persistPlannerToFirestore,
    onChange() {
      if (activeTabId === PLANNER_TAB_ID) updateCount();
    },
  });
  const cachedPlanner = localStorage.getItem(PLANNER_BACKUP_KEY);
  if (cachedPlanner) planner.setItems(parsePlannerItems(cachedPlanner));

  agentInbox = createAgentInbox({
    container: document.querySelector('#agents-view'),
    db,
    onStatusChange(message, state = '') {
      setStatus(message, state);
    },
    onSummaryChange(summary) {
      agentSummary = summary;
      updateAgentsBadge();
      if (activeTabId === AGENTS_TAB_ID) updateCount();
    },
  });

  function updateAgentsBadge() {
    const badge = tabList.querySelector('#agents-badge');
    if (badge) {
      badge.textContent = String(agentSummary.needsMe);
      badge.hidden = agentSummary.needsMe === 0;
    }
    document.title = agentSummary.needsMe ? `(${agentSummary.needsMe}) Notepad` : 'Notepad';
  }

  function updateView() {
    notesPane.dataset.view =
      activeTabId === PLANNER_TAB_ID ? 'planner' : activeTabId === AGENTS_TAB_ID ? 'agents' : 'note';
    updateCount();
  }

  richEditor = createRichEditor({
    editor: editorEl,
    toolbar: toolbarEl,
    onChange(serializedHtml) {
      const tab = activeTab();
      if (!tab) return;
      tab.text = serializedHtml;
      dirtyTabs.add(tab.id);
      setStatus('Saving…');
      updateCount();
      clearTimeout(saveTimers.get(tab.id));
      const id = tab.id;
      saveTimers.set(
        id,
        setTimeout(() => {
          saveTimers.delete(id);
          saveTab(id);
        }, 500),
      );
    },
  });

  // Remote updates that arrived while you were typing are applied once the editor loses focus,
  // so the DOM (and your caret) is never replaced mid-edit.
  let pendingRemoteSync = false;
  editorEl.addEventListener('focusout', () => {
    setTimeout(() => {
      if (pendingRemoteSync && !richEditor.isFocused()) syncEditor();
    }, 0);
  });

  function hasCurrentPageContent() {
    if (activeTabId === PLANNER_TAB_ID) return planner.getItems().length > 0;
    if (activeTabId === AGENTS_TAB_ID) return Boolean(agentInbox?.getCopyText());
    return Boolean(activeTab() && richEditor && !richEditor.isEmpty());
  }

  function resetCopyPageFeedback() {
    if (!copyFeedbackTimer) return;
    clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = null;
    copyPageBtn.classList.remove('copied');
    copyPageBtn.innerHTML = '⧉ <span>Copy all</span>';
  }

  function syncCopyPageButton() {
    if (!copyPageBtn || copyFeedbackTimer) return;
    const canCopy = hasCurrentPageContent();
    copyPageBtn.disabled = !canCopy;
    copyPageBtn.title = canCopy
      ? 'Copy everything on the current page'
      : 'Nothing on this page to copy';
  }

  function updateCount() {
    if (activeTabId === PLANNER_TAB_ID) {
      const items = planner.getItems();
      const done = items.filter((item) => item.done).length;
      count.textContent = `${items.length - done} open · ${done} done`;
    } else if (activeTabId === AGENTS_TAB_ID) {
      count.textContent = `${agentSummary.open} open thread${agentSummary.open === 1 ? '' : 's'} · ${agentSummary.needsMe} waiting on you`;
    } else if (!activeTab() || !richEditor) {
      count.textContent = '';
    } else {
      count.textContent = `${richEditor.getCharacterCount().toLocaleString()} characters`;
    }
    syncCopyPageButton();
  }

  /**
   * Loads the active tab's text into the editor.
   * force = true: always replace (tab switch / first load).
   * force = false: only apply remote changes when it is safe (no unsaved edits, editor not focused).
   */
  function syncEditor(force = false) {
    const tab = activeTab();
    richEditor.setDisabled(!tab);
    if (!tab) {
      richEditor.setValue('');
      updateCount();
      return;
    }
    const incomingText = tab.text || '';
    if (!force) {
      if (dirtyTabs.has(tab.id)) return;
      if (richEditor.isFocused()) {
        if (richEditor.getValue() !== incomingText) pendingRemoteSync = true;
        return;
      }
      if (richEditor.getValue() === incomingText) {
        pendingRemoteSync = false;
        return;
      }
    }
    pendingRemoteSync = false;
    richEditor.setValue(incomingText);
    updateCount();
  }

  function renderTabs() {
    const pinnedHtml = PINNED_TABS.map((tab) => {
      const selected = tab.id === activeTabId;
      const badge = tab.id === AGENTS_TAB_ID
        ? '<b id="agents-badge" class="tab-badge" title="Agent questions waiting for you" hidden>0</b>'
        : '';
      return `<div class="tab pinned-tab ${selected ? 'active' : ''}" role="presentation">
        <button class="tab-select" type="button" role="tab" aria-selected="${selected}" aria-controls="${tab.id === PLANNER_TAB_ID ? 'planner-view' : 'agents-view'}" data-action="select" data-id="${tab.id}" title="${tab.title} (pinned)"><span class="pinned-icon" aria-hidden="true">${tab.icon}</span>${tab.title}${badge}</button>
      </div>`;
    }).join('');
    tabList.innerHTML = pinnedHtml + '<span class="tab-separator" aria-hidden="true"></span>' + tabs
      .map((tab) => {
        const selected = tab.id === activeTabId;
        return `<div class="tab ${selected ? 'active' : ''}" role="presentation">
        <button class="tab-select" type="button" role="tab" aria-selected="${selected}" aria-controls="note" data-action="select" data-id="${tab.id}" title="${escapeHtml(tab.title)}">${escapeHtml(tab.title || 'Untitled')}</button>
        <button class="tab-action rename-tab" type="button" data-action="rename" data-id="${tab.id}" aria-label="Rename ${escapeHtml(tab.title || 'tab')}" title="Rename tab">✎</button>
        <button class="tab-action delete-tab" type="button" data-id="${tab.id}" data-action="delete" aria-label="Delete ${escapeHtml(tab.title || 'tab')}" title="Delete tab">×</button>
      </div>`;
      })
      .join('');
    tabList.querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateAgentsBadge();
    updateView();
  }

  async function createTab(title = `Note ${tabs.length + 1}`, text = '') {
    const newTab = {
      title,
      text,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const result = await addDoc(tabsCollection(), newTab);
    setActiveTabId(result.id);
    setStatus('New tab created');
    return result.id;
  }

  async function saveTab(id) {
    const tab = tabs.find((item) => item.id === id);
    if (!tab) return;
    const textToSave = tab.text;
    try {
      await updateDoc(tabRef(id), { text: textToSave, updatedAt: serverTimestamp() });
      // Only mark clean if nothing new was typed while this save was in flight
      const current = tabs.find((item) => item.id === id);
      if (!saveTimers.has(id) && (!current || current.text === textToSave)) {
        dirtyTabs.delete(id);
        if (activeTabId === id) setStatus('All changes saved');
      }
    } catch (error) {
      if (activeTabId === id) setStatus('Could not save', 'error');
      console.error(error);
    }
  }

  async function renameTab(id) {
    const tab = tabs.find((item) => item.id === id);
    if (!tab) return;
    renamingTabId = id;
    renameInput.value = tab.title || '';
    renameDialog.showModal();
    renameInput.focus();
    renameInput.select();
  }

  async function deleteTab(id) {
    const tab = tabs.find((item) => item.id === id);
    if (!tab || !window.confirm(`Delete “${tab.title || 'Untitled'}”? This cannot be undone.`)) return;
    clearTimeout(saveTimers.get(id));
    dirtyTabs.delete(id);

    try {
      if (tabs.length === 1) {
        await createTab('Note 1');
        renderTabs();
        syncEditor(true);
      } else if (activeTabId === id) {
        setActiveTabId(tabs.find((item) => item.id !== id)?.id || null);
        renderTabs();
        syncEditor(true);
      }
      await deleteDoc(tabRef(id));
      setStatus('Tab deleted');
    } catch (error) {
      setStatus('Could not delete tab', 'error');
      console.error(error);
    }
  }

  // Show the pinned tabs (and the right view) immediately, before notes finish loading.
  renderTabs();

  tabList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const { action, id } = button.dataset;
    if (action === 'select') {
      resetCopyPageFeedback();
      setActiveTabId(id);
      renderTabs();
      syncEditor(true);
      setStatus(dirtyTabs.has(id) ? 'Saving…' : 'All changes saved');
      if (id === PLANNER_TAB_ID) planner.focus();
      else if (id === AGENTS_TAB_ID) agentInbox.focus();
    } else if (action === 'rename') {
      renameTab(id);
    } else if (action === 'delete') {
      deleteTab(id);
    }
  });

  copyPageBtn.addEventListener('click', async () => {
    let plain = '';
    let html = '';
    let pageLabel = 'page';

    if (activeTabId === PLANNER_TAB_ID) {
      plain = planner.getCopyText();
      pageLabel = 'Planner';
    } else if (activeTabId === AGENTS_TAB_ID) {
      plain = agentInbox.getCopyText();
      pageLabel = 'AI Agents';
    } else {
      const tab = activeTab();
      if (tab && richEditor) {
        ({ plain, html } = richEditor.getCopyPayload());
        pageLabel = `“${tab.title || 'Untitled'}”`;
      }
    }

    if (!plain) {
      setStatus('Nothing to copy on this page');
      return;
    }

    try {
      await copyTextToSystemClipboard(plain, html);
      clearTimeout(copyFeedbackTimer);
      copyPageBtn.classList.add('copied');
      copyPageBtn.innerHTML = '✓ <span>Copied</span>';
      setStatus(`Copied ${pageLabel} to clipboard`);
      copyFeedbackTimer = setTimeout(() => {
        copyFeedbackTimer = null;
        copyPageBtn.classList.remove('copied');
        copyPageBtn.innerHTML = '⧉ <span>Copy all</span>';
        syncCopyPageButton();
      }, 1600);
    } catch (error) {
      setStatus('Could not copy page to clipboard', 'error');
      console.error(error);
    }
  });

  document.querySelector('#add-tab').addEventListener('click', async (event) => {
    event.currentTarget.disabled = true;
    try {
      resetCopyPageFeedback();
      await createTab();
      renderTabs();
      syncEditor(true);
      richEditor.focus();
    } catch (error) {
      setStatus('Could not create tab', 'error');
      console.error(error);
    } finally {
      event.currentTarget.disabled = false;
    }
  });

  document.querySelector('#rename-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const id = renamingTabId;
    const title = renameInput.value.trim();
    if (!id || !title) return;
    try {
      await updateDoc(tabRef(id), { title, updatedAt: serverTimestamp() });
      renameDialog.close();
      setStatus('Tab renamed');
    } catch (error) {
      setStatus('Could not rename tab', 'error');
      console.error(error);
    }
  });
  document.querySelector('#cancel-rename').addEventListener('click', () => renameDialog.close());

  const tabsQuery = query(tabsCollection(), orderBy('createdAt', 'asc'));
  const unsubscribeTabs = onSnapshot(tabsQuery, async (snapshot) => {
    const allDocs = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
    const clipboardDoc = allDocs.find(
      (item) => item.id === CLIPBOARD_DOC_ID || item.title === CLIPBOARD_DOC_ID,
    );
    const noteDocs = allDocs.filter(
      (item) => !SYSTEM_DOC_IDS.has(item.id) && item.title !== CLIPBOARD_DOC_ID,
    );

    const plannerDoc = allDocs.find((item) => item.id === PLANNER_DOC_ID);
    plannerDocExists = Boolean(plannerDoc);
    if (plannerDoc && !plannerDirty) {
      planner.setItems(parsePlannerItems(plannerDoc.text));
      localStorage.setItem(PLANNER_BACKUP_KEY, plannerDoc.text || '');
    }

    clipboardDocExists = Boolean(clipboardDoc);

    if (!clipboardDirty) {
      const remoteItems = clipboardDoc ? parseClipboardItems(clipboardDoc.text) : [];
      const localItems = parseClipboardItems(localStorage.getItem('notepad_clipboard_backup') || '');
      const migrated = localStorage.getItem('notepad_clipboard_migrated_v2') === 'true';

      // One-time merge of any previously unsynced local items into Firestore
      if (!migrated && localItems.length > 0) {
        localStorage.setItem('notepad_clipboard_migrated_v2', 'true');
        const remoteIds = new Set(remoteItems.map((item) => item.id));
        const unsyncedLocal = localItems.filter((item) => !remoteIds.has(item.id));
        if (unsyncedLocal.length > 0) {
          const merged = [...unsyncedLocal, ...remoteItems];
          dataClipboard.setItems(merged);
          persistClipboardToFirestore(merged);
        } else {
          dataClipboard.setItems(remoteItems);
          localStorage.setItem('notepad_clipboard_backup', serializeClipboardItems(remoteItems));
        }
      } else {
        localStorage.setItem('notepad_clipboard_migrated_v2', 'true');
        dataClipboard.setItems(remoteItems);
        localStorage.setItem('notepad_clipboard_backup', serializeClipboardItems(remoteItems));
      }
    }

    if (noteDocs.length === 0) {
      if (!seedInProgress) {
        seedInProgress = true;
        try {
          await setDoc(tabRef('first'), {
            title: 'Note 1', text: '', createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
          });
        } catch (error) {
          setStatus('Could not create your first tab', 'error');
          console.error(error);
        } finally {
          seedInProgress = false;
        }
      }
      return;
    }

    // Keep unsaved local text instead of letting the (older) server copy overwrite it
    const previousTabs = new Map(tabs.map((tab) => [tab.id, tab]));
    tabs = noteDocs.map((remote) => {
      const local = previousTabs.get(remote.id);
      return local && dirtyTabs.has(remote.id) ? { ...remote, text: local.text } : remote;
    });
    if (!activeTabId || (!isPinnedTab(activeTabId) && !tabs.some((tab) => tab.id === activeTabId))) {
      setActiveTabId(tabs[0].id);
      initialTabSynced = true;
      syncEditor(true);
    } else if (!initialTabSynced) {
      initialTabSynced = true;
      syncEditor(true);
    } else {
      syncEditor();
    }
    renderTabs();
    richEditor.setDisabled(false);
    if (!dirtyTabs.has(activeTabId) && !clipboardDirty && !plannerDirty) setStatus('All changes saved');
  }, (error) => {
    setStatus('Sync unavailable', 'error');
    console.error(error);
  });

  stopAppCleanup = () => {
    unsubscribeTabs();
    agentInbox?.destroy?.();
    clearTimeout(copyFeedbackTimer);
    saveTimers.forEach((timer) => clearTimeout(timer));
    saveTimers.clear();
  };
}

if (!configured) {
  showSetup();
} else {
  showAuthLoading();
  onAuthStateChanged(auth, (user) => {
    stopAppCleanup?.();
    stopAppCleanup = null;
    document.title = 'Notepad';

    if (!user) {
      showLogin();
    } else if (!ALLOWED_EMAILS.has(user.email?.toLowerCase())) {
      showUnauthorized(user);
    } else {
      startApp(user);
    }
  });
}
