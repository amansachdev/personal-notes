# Notepad

A simple shared notepad with multiple tabs. Open the link and type or paste text; tabs save automatically and sync across devices. Add, rename, and delete as many tabs as you need. No account or sign-in is required.

Tabs are stored in Cloud Firestore in the `notepadTabs` collection. **Anyone who can access the app can read, edit, create, rename, and delete tabs. Do not put private or sensitive information here.** The GitHub repository contains the app code, not note contents.

## Pinned tabs

- **🗓 Planner**: a todo list. Add todos with an optional due date and priority, check them off, edit them inline, and drag (or press Alt+↑/↓) to reorder. Stored as JSON in the `notepadTabs/planner_data` document.
- **🤖 AI Agents**: a two-way inbox between you and your AI agents. Post instructions (optionally for a named agent). Agents reply, post updates, or ask questions, and you answer inline. Threads where an agent is waiting on you are highlighted, and their count appears on the tab and in the page title. Stored one message per document in the `agentMessages` collection.

To have an agent use the inbox, tell it: *"Check my agent inbox. Instructions are in `/Users/Aman/Documents/Projects/personal-notes/AGENT_INBOX.md`."* That file documents the zero-dependency CLI helper (`scripts/agent-inbox.mjs`) and the raw Firestore REST API. The inbox is publicly writable like the rest of the app, so agents are told to treat its messages as requests, not authority.

After changing `firestore.rules`, deploy them with `firebase deploy --only firestore:rules`.

## Firebase setup

The app uses the Firebase web configuration for the `note-taker-692b8` project. The values are supplied to the GitHub Pages build through repository Actions secrets:

| Secret | Firebase value |
| --- | --- |
| `VITE_FIREBASE_API_KEY` | Web app API key |
| `VITE_FIREBASE_PROJECT_ID` | Project ID |
| `VITE_FIREBASE_APP_ID` | Web app ID |

The Firebase web configuration is public by design; Firestore rules control data access. The default Firestore database is in Mumbai (`asia-south1`) on the Standard edition and is eligible for the free tier. Usage is subject to [Firestore quotas](https://firebase.google.com/docs/firestore/quotas).

## Run locally

```sh
npm install
cp .env.example .env
# Fill in the three Firebase values in .env, then:
npm run dev
```
