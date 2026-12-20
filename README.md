# Tephra

> **tephra** */ˈtɛf.rə/*: the fragments a volcano throws out. Obsidian is volcanic glass, and Tephra only ever gets the fragments of your vault that you hand it.

An AI agent for the Obsidian sidebar that **only sees the notes you share with it**. It reads, comments, suggests edits or edits directly, and everything it does stays visible in the note and can be undone.

Use a local model (llama.cpp, LM Studio, Ollama, …) or a cloud provider (Anthropic, OpenRouter or any OpenAI-compatible API). The interface is available in English and German.

## Why

Most AI plugins can read your whole vault. Tephra starts from the other end: the agent has no tool to list, search or open arbitrary files. It knows only the notes you share, one by one or as a folder, and it has to ask before it opens a linked note. Isolation comes before convenience.

## Features

**Working on notes**

- **A chat per note.** Each chat belongs to the note it started from and follows you as you switch notes. Pin it to keep it on one note.
- **Three modes.** *Feedback* only reads and comments. *Suggest* shows edits as inline suggestions you accept or reject. *Edit* applies changes as undoable editor actions and highlights them until you keep or revert them.
- **Comments, pings and a cursor.** Comments are anchored to the text without being written into the file. The agent's own cursor shows where it is reading or working.
- **Ask about a passage.** Select text and press *Ask* to attach it to your next message.
- **Long notes.** The agent first gets the outline of a long note and then reads only the sections it needs. It can also search a shared note, like Ctrl+F.

**Sharing**

- Share notes and whole folders by dragging them from the file explorer. You see what the agent can access and can revoke it at any time; revoking also removes the note's text from the chat history.
- The settings list every note that is connected to the agent.

**Flashcards**

- Ask the agent for study sets: one set per topic, extended later when you need more cards.
- Flip and swipe the cards with mouse, touch or keyboard. Cards you did not know come back until you know them all.
- *Explain* cards: you explain a concept in your own words, and the model checks your answer against the key points.
- Star cards and study only your favorites.

**Models and research**

- Search all models of an endpoint, switch per chat, and see the context window, the cost of each answer and the speed in tokens per second.
- Optional web research per chat (DuckDuckGo, SearXNG, Brave, Tavily or Anthropic's server-side search), with the searches and pages listed under each answer.
- Reasoning effort per chat, automatic summarizing when the context fills up, and personal instructions for every chat.

## Security model

- **No vault tools.** The agent addresses shared notes by handles such as `n1`, and every tool call is checked against the chat's shares.
- **Every edit is checked.** The agent has to quote the text it replaces. Large deletions, replacing a whole note, frontmatter changes, removed links or headings and any change to plugin code (for example `dataviewjs` blocks or inline `$=` queries) need your confirmation.
- **No leaks through URLs.** The agent may only open addresses that come from a search, from your messages or from a shared note, never ones it built or wrote into a note itself. Addresses in your local network are blocked.
- **Safe rendering.** Answers are shown without HTML or embeds. Remote images become links, and plugin code is shown as plain text instead of running.
- **Keys stay in Obsidian's secret storage**, not in the plugin data. If an endpoint's address changes outside this device's settings (for example through sync), nothing is sent until you confirm the new address.

The isolation happens in the plugin, not in the operating system: Obsidian plugins run with full rights. What the plugin guarantees is that the model gets nothing you did not share. Shared content goes to the provider you choose; for fully local processing, use a local model.

## Installation

Tephra is not in Obsidian's community plugin directory yet.

1. Download `tephra-<version>.zip` from the [latest release](https://github.com/johnnyjack123/obsidian-tephra/releases/latest).
2. Extract it into `<your vault>/.obsidian/plugins/`. This creates the folder `tephra`.
3. Enable **Tephra** under *Settings → Community plugins*.

Requires Obsidian 1.11.4 or later, on desktop or mobile.

## Getting started

1. In *Settings → Tephra*, add a model profile. There are presets for llama.cpp, Anthropic, OpenRouter and other OpenAI-compatible servers.
2. Open a note and click the robot icon in the ribbon (or run **Open agent chat** from the command palette).
3. Send a message. The first time, the plugin asks whether the agent may see the note.

Type `/` in the chat for commands such as `/edit`, `/web`, `/model`, `/cards` or `/compact`.

## Development

```bash
npm install
npm run dev     # rebuild on every change
npm run build   # type check and production build
npm test        # unit and integration tests
```

A detailed guide in German, with the full security model and where the plugin stores its data, is in [docs/guide.de.md](docs/guide.de.md).

## Built with AI

Tephra was coded entirely with AI: the code, the tests and the documentation were written by Claude (Anthropic). A human set the direction, decided what to build and tested the plugin in Obsidian.

## License

[MIT](LICENSE.md) © johnnyjack123
