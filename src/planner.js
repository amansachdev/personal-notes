import { escapeHtml } from './markdown.js';

export const PLANNER_DOC_ID = 'planner_data';

const PRIORITIES = {
  high: { label: 'High', short: 'P1' },
  medium: { label: 'Medium', short: 'P2' },
  low: { label: 'Low', short: 'P3' },
};

function normalizePriority(value) {
  return Object.hasOwn(PRIORITIES, value) ? value : '';
}

function normalizeDue(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

export function parsePlannerItems(rawText = '') {
  if (!rawText) return [];
  try {
    const parsed = JSON.parse(rawText);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item === 'object' && item.id && typeof item.text === 'string')
      .map((item) => ({
        id: String(item.id),
        text: item.text,
        done: Boolean(item.done),
        due: normalizeDue(item.due),
        priority: normalizePriority(item.priority),
        createdAt: Number(item.createdAt) || Date.now(),
        doneAt: item.done ? Number(item.doneAt) || null : null,
      }));
  } catch {
    return [];
  }
}

export function serializePlannerItems(items = []) {
  return JSON.stringify(items);
}

function todayIso() {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - offset).toISOString().slice(0, 10);
}

function describeDue(due) {
  if (!due) return null;
  const today = todayIso();
  const dayMs = 86400000;
  const diff = Math.round((Date.parse(due) - Date.parse(today)) / dayMs);
  let label;
  if (diff === 0) label = 'Today';
  else if (diff === 1) label = 'Tomorrow';
  else if (diff === -1) label = 'Yesterday';
  else {
    const date = new Date(`${due}T00:00:00`);
    const sameYear = due.slice(0, 4) === today.slice(0, 4);
    label = date.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      ...(sameYear ? {} : { year: 'numeric' }),
    });
  }
  const state = diff < 0 ? 'overdue' : diff === 0 ? 'today' : 'upcoming';
  return { label, state };
}

function newId() {
  return `todo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createPlanner({ container, onSaveItems, onChange }) {
  let items = [];
  let editingId = null;
  let showCompleted = localStorage.getItem('planner_show_completed') === 'true';
  let dragId = null;

  container.innerHTML = `
    <div class="planner-inner">
      <form class="planner-add" id="planner-add-form" autocomplete="off">
        <input id="planner-add-text" class="planner-add-text" maxlength="500" placeholder="Add a todo… (press Enter)" aria-label="New todo" />
        <div class="planner-add-meta">
          <input id="planner-add-due" class="planner-date" type="date" aria-label="Due date (optional)" title="Due date (optional)" />
          <select id="planner-add-priority" class="planner-select" aria-label="Priority (optional)" title="Priority (optional)">
            <option value="">No priority</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
          <button class="button planner-add-btn" type="submit">Add</button>
        </div>
      </form>
      <div class="planner-list" id="planner-open" role="list" aria-label="Open todos"></div>
      <div class="planner-completed" id="planner-completed-wrap"></div>
    </div>`;

  const form = container.querySelector('#planner-add-form');
  const textInput = container.querySelector('#planner-add-text');
  const dueInput = container.querySelector('#planner-add-due');
  const priorityInput = container.querySelector('#planner-add-priority');
  const openList = container.querySelector('#planner-open');
  const completedWrap = container.querySelector('#planner-completed-wrap');

  function commit(nextItems) {
    items = nextItems;
    render();
    onChange?.(items);
    onSaveItems(items);
  }

  function priorityOptions(selected) {
    return ['', 'high', 'medium', 'low']
      .map((value) => {
        const label = value ? PRIORITIES[value].label : 'No priority';
        return `<option value="${value}" ${value === selected ? 'selected' : ''}>${label}</option>`;
      })
      .join('');
  }

  function renderItem(item) {
    const id = escapeHtml(item.id);
    if (item.id === editingId) {
      return `<div class="planner-item editing" role="listitem" data-id="${id}">
        <form class="planner-edit" data-edit-form="${id}">
          <input class="planner-edit-text" name="text" maxlength="500" value="${escapeHtml(item.text)}" required aria-label="Todo text" />
          <div class="planner-add-meta">
            <input class="planner-date" name="due" type="date" value="${escapeHtml(item.due)}" aria-label="Due date" />
            <select class="planner-select" name="priority" aria-label="Priority">${priorityOptions(item.priority)}</select>
            <button class="cancel-button" type="button" data-action="cancel-edit">Cancel</button>
            <button class="button planner-add-btn" type="submit">Save</button>
          </div>
        </form>
      </div>`;
    }

    const due = item.done ? null : describeDue(item.due);
    const priority = item.priority ? PRIORITIES[item.priority] : null;
    return `<div class="planner-item ${item.done ? 'done' : ''}" role="listitem" data-id="${id}" tabindex="0" ${item.done ? '' : 'draggable="true"'}>
      ${item.done ? '<span class="planner-handle-spacer"></span>' : '<span class="planner-handle" title="Drag to reorder (or Alt+↑/↓)" aria-hidden="true">⋮⋮</span>'}
      <input type="checkbox" class="planner-check" data-action="toggle" ${item.done ? 'checked' : ''} aria-label="Mark “${escapeHtml(item.text)}” as ${item.done ? 'not done' : 'done'}" />
      <span class="planner-text" data-action="edit" title="Click to edit">${escapeHtml(item.text)}</span>
      <span class="planner-meta">
        ${priority ? `<span class="planner-priority" data-priority="${item.priority}" title="${priority.label} priority">${priority.short}</span>` : ''}
        ${due ? `<span class="planner-due" data-state="${due.state}" title="Due ${escapeHtml(item.due)}">${escapeHtml(due.label)}</span>` : ''}
      </span>
      <button type="button" class="data-icon-btn" data-action="edit" title="Edit" aria-label="Edit todo">✎</button>
      <button type="button" class="data-icon-btn delete" data-action="delete" title="Delete" aria-label="Delete todo">×</button>
    </div>`;
  }

  function render() {
    const open = items.filter((item) => !item.done);
    const done = items
      .filter((item) => item.done)
      .sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));

    openList.innerHTML = open.length
      ? open.map(renderItem).join('')
      : `<div class="data-empty planner-empty"><div class="data-empty-title">${done.length ? 'All done 🎉' : 'Nothing planned yet'}</div><p>Add a todo above. You can set an optional due date and priority, then drag to reorder.</p></div>`;

    completedWrap.innerHTML = done.length
      ? `<div class="planner-completed-header">
          <button type="button" class="planner-toggle-completed" data-action="toggle-completed" aria-expanded="${showCompleted}">${showCompleted ? '▾' : '▸'} Completed (${done.length})</button>
          ${showCompleted ? '<button type="button" class="planner-clear" data-action="clear-completed">Clear completed</button>' : ''}
        </div>
        ${showCompleted ? `<div class="planner-list" role="list" aria-label="Completed todos">${done.map(renderItem).join('')}</div>` : ''}`
      : '';

    if (editingId) {
      const input = container.querySelector('.planner-edit-text');
      if (input && document.activeElement !== input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }
  }

  function moveItem(id, targetId, placeAfter) {
    if (id === targetId) return;
    const next = items.filter((item) => item.id !== id);
    const moving = items.find((item) => item.id === id);
    const targetIndex = next.findIndex((item) => item.id === targetId);
    if (!moving || targetIndex < 0) return;
    next.splice(placeAfter ? targetIndex + 1 : targetIndex, 0, moving);
    commit(next);
  }

  function moveByOffset(id, offset) {
    const open = items.filter((item) => !item.done);
    const index = open.findIndex((item) => item.id === id);
    const target = open[index + offset];
    if (index < 0 || !target) return;
    moveItem(id, target.id, offset > 0);
    container.querySelector(`.planner-item[data-id="${CSS.escape(id)}"]`)?.focus();
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = textInput.value.trim();
    if (!text) return;
    const item = {
      id: newId(),
      text,
      done: false,
      due: normalizeDue(dueInput.value),
      priority: normalizePriority(priorityInput.value),
      createdAt: Date.now(),
      doneAt: null,
    };
    textInput.value = '';
    dueInput.value = '';
    priorityInput.value = '';
    commit([...items.filter((entry) => !entry.done), item, ...items.filter((entry) => entry.done)]);
    textInput.focus();
  });

  container.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const { action } = target.dataset;
    const row = target.closest('.planner-item');
    const id = row?.dataset.id;

    if (action === 'toggle-completed') {
      showCompleted = !showCompleted;
      localStorage.setItem('planner_show_completed', String(showCompleted));
      render();
    } else if (action === 'clear-completed') {
      const count = items.filter((item) => item.done).length;
      if (window.confirm(`Permanently delete ${count} completed todo${count === 1 ? '' : 's'}?`)) {
        commit(items.filter((item) => !item.done));
      }
    } else if (action === 'toggle' && id) {
      commit(
        items.map((item) =>
          item.id === id ? { ...item, done: !item.done, doneAt: item.done ? null : Date.now() } : item,
        ),
      );
    } else if (action === 'edit' && id) {
      editingId = id;
      render();
    } else if (action === 'cancel-edit') {
      editingId = null;
      render();
    } else if (action === 'delete' && id) {
      commit(items.filter((item) => item.id !== id));
    }
  });

  container.addEventListener('submit', (event) => {
    const editForm = event.target.closest('[data-edit-form]');
    if (!editForm) return;
    event.preventDefault();
    const id = editForm.dataset.editForm;
    const data = new FormData(editForm);
    const text = String(data.get('text') || '').trim();
    if (!text) return;
    editingId = null;
    commit(
      items.map((item) =>
        item.id === id
          ? {
              ...item,
              text,
              due: normalizeDue(String(data.get('due') || '')),
              priority: normalizePriority(String(data.get('priority') || '')),
            }
          : item,
      ),
    );
  });

  container.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && editingId) {
      editingId = null;
      render();
      return;
    }
    const row = event.target.closest('.planner-item');
    if (!row || event.target !== row || row.classList.contains('done')) return;
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      moveByOffset(row.dataset.id, event.key === 'ArrowUp' ? -1 : 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      editingId = row.dataset.id;
      render();
    }
  });

  openList.addEventListener('dragstart', (event) => {
    const row = event.target.closest('.planner-item[draggable="true"]');
    if (!row) return;
    dragId = row.dataset.id;
    row.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', dragId);
  });

  openList.addEventListener('dragover', (event) => {
    if (!dragId) return;
    const row = event.target.closest('.planner-item');
    if (!row || row.dataset.id === dragId) return;
    event.preventDefault();
    const rect = row.getBoundingClientRect();
    const after = event.clientY > rect.top + rect.height / 2;
    openList.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
    row.classList.add(after ? 'drop-after' : 'drop-before');
  });

  openList.addEventListener('drop', (event) => {
    if (!dragId) return;
    event.preventDefault();
    const row = event.target.closest('.planner-item');
    if (row && row.dataset.id !== dragId) {
      moveItem(dragId, row.dataset.id, row.classList.contains('drop-after'));
    }
  });

  openList.addEventListener('dragend', () => {
    dragId = null;
    openList.querySelectorAll('.dragging, .drop-before, .drop-after').forEach((el) =>
      el.classList.remove('dragging', 'drop-before', 'drop-after'),
    );
  });

  render();

  function formatItemForCopy(item) {
    const meta = [];
    if (item.priority && PRIORITIES[item.priority]) meta.push(`[${PRIORITIES[item.priority].short}]`);
    if (item.due) meta.push(`(due ${item.due})`);
    const suffix = meta.length ? ` ${meta.join(' ')}` : '';
    return `- [${item.done ? 'x' : ' '}] ${item.text}${suffix}`;
  }

  function getCopyText() {
    if (!items.length) return '';
    const open = items.filter((item) => !item.done).map(formatItemForCopy);
    const done = items
      .filter((item) => item.done)
      .sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0))
      .map(formatItemForCopy);
    if (open.length && done.length) return `${open.join('\n')}\n\n${done.join('\n')}`;
    return [...open, ...done].join('\n');
  }

  return {
    setItems(nextItems = []) {
      items = nextItems;
      if (editingId && !items.some((item) => item.id === editingId)) editingId = null;
      // Don't wipe an in-progress inline edit when a remote update arrives.
      if (!editingId) render();
      onChange?.(items);
    },
    getItems() {
      return items;
    },
    getCopyText,
    focus() {
      textInput.focus();
    },
  };
}
