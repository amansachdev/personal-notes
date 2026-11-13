#!/usr/bin/env node
/**
 * agent-inbox: read and write the notepad's "AI Agents" tab from the command line.
 * Zero dependencies (Node 18+). Talks to the Firestore REST API. See AGENT_INBOX.md.
 *
 *   node scripts/agent-inbox.mjs list [--all | --done] [--for NAME] [--json]
 *   node scripts/agent-inbox.mjs show <threadId> [--json]
 *   node scripts/agent-inbox.mjs ask    --as NAME "question"  [--wait] [--timeout SEC]
 *   node scripts/agent-inbox.mjs update --as NAME "status update"
 *   node scripts/agent-inbox.mjs reply <threadId> --as NAME "text" [--question] [--wait] [--timeout SEC]
 *   node scripts/agent-inbox.mjs wait <threadId> [--timeout SEC] [--interval SEC]
 *   node scripts/agent-inbox.mjs done <threadId>  |  reopen <threadId>
 *
 * Env: FIREBASE_PROJECT_ID (default note-taker-692b8), FIREBASE_API_KEY (optional).
 */

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'note-taker-692b8';
const API_KEY = process.env.FIREBASE_API_KEY || '';
const COLLECTION = 'agentMessages';
const ME = 'me';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && ['as', 'for', 'timeout', 'interval', 'kind'].includes(key)) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function withKey(url) {
  if (!API_KEY) return url;
  return `${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(API_KEY)}`;
}

async function request(method, url, body) {
  const res = await fetch(withKey(url), {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Firestore ${method} failed (${res.status}): ${text.slice(0, 500)}`);
  }
  return text ? JSON.parse(text) : null;
}

function fromFirestore(document) {
  const f = document.fields || {};
  const str = (key) => f[key]?.stringValue ?? '';
  const created = f.createdAt?.timestampValue || document.createTime;
  return {
    id: document.name.split('/').pop(),
    author: str('author'),
    to: str('to'),
    kind: str('kind'),
    text: str('text'),
    replyTo: str('replyTo'),
    status: str('status') || 'open',
    createdAt: created,
  };
}

async function fetchMessages() {
  const rows = await request('POST', `${BASE}:runQuery`, {
    structuredQuery: {
      from: [{ collectionId: COLLECTION }],
      orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'ASCENDING' }],
    },
  });
  return (rows || []).filter((row) => row.document).map((row) => fromFirestore(row.document));
}

function buildThreads(messages) {
  const byParent = new Map();
  for (const msg of messages) {
    if (!msg.replyTo) continue;
    if (!byParent.has(msg.replyTo)) byParent.set(msg.replyTo, []);
    byParent.get(msg.replyTo).push(msg);
  }
  return messages
    .filter((msg) => !msg.replyTo)
    .map((top) => {
      const replies = byParent.get(top.id) || [];
      const last = replies.at(-1) || top;
      return { ...top, replies, waitingOnUser: top.status === 'open' && last.author !== ME && last.kind === 'question' };
    });
}

async function createMessage({ author, to = '', kind, text, replyTo = '', status = 'open' }) {
  const now = new Date().toISOString();
  const doc = await request('POST', `${BASE}/${COLLECTION}`, {
    fields: {
      author: { stringValue: author },
      to: { stringValue: to },
      kind: { stringValue: kind },
      text: { stringValue: text },
      replyTo: { stringValue: replyTo },
      status: { stringValue: status },
      createdAt: { timestampValue: now },
      updatedAt: { timestampValue: now },
    },
  });
  return fromFirestore(doc);
}

async function setStatus(id, status) {
  const params = 'updateMask.fieldPaths=status&updateMask.fieldPaths=updatedAt&currentDocument.exists=true';
  await request('PATCH', `${BASE}/${COLLECTION}/${encodeURIComponent(id)}?${params}`, {
    fields: {
      status: { stringValue: status },
      updatedAt: { timestampValue: new Date().toISOString() },
    },
  });
}

function who(msg) {
  return msg.author === ME ? 'USER' : `agent:${msg.author}`;
}

function printThread(thread) {
  const flags = [thread.status.toUpperCase(), thread.waitingOnUser ? 'WAITING-ON-USER' : ''].filter(Boolean).join(' ');
  const target = thread.to ? ` -> ${thread.to}` : '';
  console.log(`=== thread ${thread.id} [${flags}] ${thread.kind} by ${who(thread)}${target} @ ${thread.createdAt}`);
  console.log(indent(thread.text, '  '));
  for (const reply of thread.replies) {
    const kind = reply.kind === 'reply' ? '' : ` (${reply.kind})`;
    console.log(`  --- ${who(reply)}${kind} @ ${reply.createdAt} [${reply.id}]`);
    console.log(indent(reply.text, '    '));
  }
  console.log('');
}

function indent(text, prefix) {
  return text
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

function requireAs(flags) {
  const name = typeof flags.as === 'string' ? flags.as.trim() : '';
  if (!name || name.toLowerCase() === ME) {
    fail('Pass --as <agent-name> (any name except "me", max 60 chars).');
  }
  return name.slice(0, 60);
}

function requireText(text) {
  if (!text || !text.trim()) fail('Message text is required.');
  return text;
}

function fail(message) {
  console.error(`agent-inbox: ${message}`);
  process.exit(1);
}

async function findThread(id) {
  const threads = buildThreads(await fetchMessages());
  const thread = threads.find((t) => t.id === id);
  if (!thread) fail(`No thread with id ${id}.`);
  return thread;
}

const userReplyIds = (thread) => new Set(thread.replies.filter((r) => r.author === ME).map((r) => r.id));

/** Polls until the user posts a reply that isn't in `knownIds`. Prints the answer(s). */
async function waitForUser(threadId, { knownIds = new Set(), timeoutSec = 900, intervalSec = 15 }) {
  const deadline = Date.now() + timeoutSec * 1000;
  process.stderr.write(`Waiting for the user to reply in thread ${threadId} (timeout ${timeoutSec}s)…\n`);
  while (Date.now() < deadline) {
    const thread = await findThread(threadId);
    const answers = thread.replies.filter((r) => r.author === ME && !knownIds.has(r.id));
    if (answers.length) {
      for (const answer of answers) console.log(answer.text);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalSec * 1000));
  }
  console.error('agent-inbox: timed out waiting for the user. Check back later with `show` or `wait`.');
  process.exit(2);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  const timeoutSec = Number(flags.timeout) || 900;
  const intervalSec = Number(flags.interval) || 15;

  switch (command) {
    case 'list': {
      let threads = buildThreads(await fetchMessages());
      if (flags.done) threads = threads.filter((t) => t.status === 'done');
      else if (!flags.all) threads = threads.filter((t) => t.status === 'open');
      if (typeof flags.for === 'string') {
        const name = flags.for.toLowerCase();
        threads = threads.filter((t) => !t.to || t.to.toLowerCase() === name || t.author.toLowerCase() === name);
      }
      if (flags.json) console.log(JSON.stringify(threads, null, 2));
      else if (!threads.length) console.log('No matching threads.');
      else threads.forEach(printThread);
      break;
    }
    case 'show': {
      const id = positional[0] || fail('Usage: show <threadId>');
      const thread = await findThread(id);
      if (flags.json) console.log(JSON.stringify(thread, null, 2));
      else printThread(thread);
      break;
    }
    case 'ask':
    case 'update': {
      const author = requireAs(flags);
      const text = requireText(positional.join(' '));
      const kind = command === 'ask' ? 'question' : 'update';
      const msg = await createMessage({ author, kind, text, to: ME });
      console.log(`Posted ${kind} ${msg.id}`);
      if (flags.wait) await waitForUser(msg.id, { timeoutSec, intervalSec });
      break;
    }
    case 'reply': {
      const [threadId, ...words] = positional;
      if (!threadId) fail('Usage: reply <threadId> --as NAME "text"');
      const author = requireAs(flags);
      const text = requireText(words.join(' '));
      await findThread(threadId);
      const msg = await createMessage({ author, kind: flags.question ? 'question' : 'reply', text, replyTo: threadId });
      console.log(`Posted reply ${msg.id} in thread ${threadId}`);
      if (flags.wait) {
        const knownIds = userReplyIds(await findThread(threadId));
        await waitForUser(threadId, { knownIds, timeoutSec, intervalSec });
      }
      break;
    }
    case 'wait': {
      const threadId = positional[0] || fail('Usage: wait <threadId>');
      const thread = await findThread(threadId);
      // Answers posted after the latest agent message count as new (they're printed immediately).
      const lastAgentIndex = thread.replies.findLastIndex((m) => m.author !== ME);
      const knownIds = new Set(
        thread.replies.slice(0, lastAgentIndex + 1).filter((m) => m.author === ME).map((m) => m.id),
      );
      await waitForUser(threadId, { knownIds, timeoutSec, intervalSec });
      break;
    }
    case 'done':
    case 'reopen': {
      const id = positional[0] || fail(`Usage: ${command} <threadId>`);
      await findThread(id);
      await setStatus(id, command === 'done' ? 'done' : 'open');
      console.log(`Thread ${id} marked ${command === 'done' ? 'done' : 'open'}`);
      break;
    }
    default:
      console.log(`Usage:
  agent-inbox list [--all | --done] [--for NAME] [--json]   Open threads (instructions/questions)
  agent-inbox show <threadId> [--json]                       One thread with replies
  agent-inbox ask --as NAME "question" [--wait]              Ask the user; --wait blocks for the answer
  agent-inbox update --as NAME "text"                        Post a status update
  agent-inbox reply <threadId> --as NAME "text" [--question] [--wait]
  agent-inbox wait <threadId> [--timeout SEC] [--interval SEC]
  agent-inbox done <threadId> | reopen <threadId>`);
      if (command && command !== 'help' && command !== '--help') process.exit(1);
  }
}

main().catch((error) => fail(error.message));
