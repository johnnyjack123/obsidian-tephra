# Tephra

> **tephra** */ˈtɛf.rə/*: the fragments a volcano throws out. Obsidian is volcanic glass, and Tephra only ever gets the fragments of your vault that you hand it.

An AI agent for the Obsidian sidebar that **only sees the notes you share with it**. It reads, comments, suggests edits or edits directly, and everything it does stays visible in the note and can be undone.

Use a local model (llama.cpp, LM Studio, Ollama, …) or a cloud provider (Anthropic, OpenRouter or any OpenAI-compatible API). The interface is available in English and German.

> [!WARNING]
> **Still being tested - a backup first is mandatory.** Tephra is young and is still being tried out. Bugs, including
> critical ones that damage or lose notes, cannot be ruled out. Before you install it, make a complete copy of your
> vault - every vault you use it in - and keep backing it up while you use Tephra. Obsidian's core plugin *File
> recovery* keeps snapshots of your notes and can help, but it does not replace backups made by hand.

> [!NOTE]
> **Written entirely with AI.** All of Tephra's code - the plugin and its tests - was written by an AI (Claude, by
> Anthropic) under its author's direction. The features were tried out by a human in Obsidian, so far in a test vault.
> Its security was checked by an audit, also done by AI, not by a human security expert.

## Why

Most AI plugins can read your whole vault. Tephra starts from the other end: the agent has no tool to list, search or open arbitrary files. It knows only the notes you share, one by one or as a folder, and it has to ask before it opens a linked note. Isolation comes before convenience.

## Features

**Working on notes**

- **A chat per note.** Each chat belongs to the note it started from and follows the note open in the editor. Pin it to keep it on one note. A note you open from the chat keeps the chat where it is, and a line under its header says which note the editor shows. Text you typed but did not send stays with its chat on this device, also across restarts.
- **Three modes.** *Feedback* only reads and comments. *Suggest* shows each edit in the text, only the words it changes struck through next to the new ones (new lines as a green block between the lines; a table, callout or display formula it changes shown as it reads now with its new version below, an inline formula or embed with the new one right after it), and you accept or reject it on its card, which says in a few words what that one edit does. Ask the agent to change a suggestion you have not decided yet and it replaces it with a revised one, so you accept only the final version; it can revise its open comments the same way. A preview shows the note as if the edit were applied, rendering only the lines it changes, without changing the file. *Edit* applies changes as undoable editor actions and highlights the words they wrote, and any formula, table, callout or embed they wrote in as a whole, until you keep or revert them.
- **Cards beside the note.** Comments, suggestions and changes appear as cards in a column next to the text, each joined to its passage by a thin line. Without room for the column, a small marker next to the line opens the card below it. Comments and reasons are rendered like chat answers, formulas included. Their text can be selected and copied, and formulas in suggestions are shown rendered in the note. A note that another plugin shows in its own view, such as a Kanban board, has no cards there: *Show in note* opens it in the editor (with plugins like Kanban, reading view or a restart bring their view back). The *Annotations* tab also lists what the chats of other notes left in this one.
- **Comments, pings and a cursor.** Comments are anchored to the text without being written into the file. The agent's own cursor shows where it is reading or working.
- **Ask about a passage.** Select text and press *Ask* to attach it to your next message.
- **Long notes.** The agent first gets the outline of a long note and then reads only the sections it needs. It can also search a shared note, like Ctrl+F.
- **Exact calculations.** For every number it computes, checks or writes into a note (sums, percentages, VAT, averages, invoice totals), the agent uses a built-in calculator instead of doing the math in its head. Decimal amounts are exact (0.1 + 0.2 = 0.3); rounded results (roots, logarithms, angles) carry a bound of their error and show only the digits that are certain, and the chat shows each calculation with its result. The calculator is part of the plugin: it evaluates arithmetic only and runs no code.
- **Canvases and bases.** The agent reads and edits `.canvas` files (JSON Canvas) and `.base` files (YAML) as text, and sees which notes a base shows: its views with their columns and up to 50 entries each (so sharing a base shares the file names and the values of its columns, formula columns included, but not the notes' text). An edit that would leave the file invalid is refused before anything is written. Web addresses, images, HTML and plugin code are looked for in the decoded content (text cards, link and file cards, every value of a base), where JSON or YAML escapes cannot hide them; each card is checked on its own, a new link card always counts (its page sees the whole address), and in *Edit* mode a canvas edit with such content waits for your confirmation. Changes appear in the chat line by line, with *Undo* or *Accept* and any warnings above them; edits to a base are always suggestions, because a base decides which notes the agent sees. Notes on canvas cards or in a base can be requested like linked notes. Comments, pings and the cursor stay in Markdown notes.

**Sharing**

- Share notes and whole folders by dragging them from the file explorer. You see what the agent can access and can revoke it at any time; revoking also removes the note's text from the chat history. A shared folder covers its Markdown notes; canvases and bases are shared one by one.
- **Shared with every chat.** Notes, canvases and bases listed in the settings, such as a base with your open tasks, are shared with every chat without asking and sent along whenever they changed. Each chat lists them under *Access*, where you can remove one for that chat.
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
- **Every edit is checked.** The agent has to quote the text it replaces. A request for a note the agent linked itself says so and shows the note's full path. Large deletions, replacing a whole note, frontmatter changes, removed links or headings and any change to plugin code (for example `dataviewjs` blocks or inline `$=` queries) need your confirmation.
- **No hidden leaks through URLs.** Addresses from a search, from your messages or from a shared note open directly. Any other address, including one the agent built or wrote into a note itself, is shown to you in full first and opens only if you allow it. Addresses in your local network are always blocked.
- **Safe rendering.** Answers are shown without HTML or embeds. Remote images become links, and plugin code is shown as plain text instead of running.
- **One guard for every file.** All file access goes through a single module that only reaches the notes you shared and the plugin's own folder (`.obsidian/plugins/tephra`). Other notes, the rest of the vault's configuration and the files on your computer are out of its reach, even for a bug in the plugin or an agent taken over by prompt injection. A test fails if any other code touches the vault or the file system directly.
- **Keys stay in Obsidian's secret storage**, not in the plugin data. If an endpoint's address changes outside this device's settings (for example through sync), nothing is sent until you confirm the new address.

The isolation happens in the plugin, not in the operating system: Obsidian plugins run with full rights. What the plugin guarantees is that the model gets nothing you did not share. Shared content goes to the provider you choose; for fully local processing, use a local model.

## Network use

Tephra connects only to what you set up or switch on. There is no telemetry, no analytics and no account of its own.

- **Your model provider.** Each message goes to the endpoint of the chosen profile, together with the chat history, your personal instructions and the parts of shared notes the agent reads. The plugin also asks that endpoint for its list of models. With a local server (llama.cpp, LM Studio, Ollama, …) nothing leaves your computer.
- **Web research, only in chats where you switch it on.** It is off in every new chat. Search queries go to the search provider you chose (DuckDuckGo, your SearXNG instance, Brave, Tavily, or Anthropic's server-side search), and the agent opens pages from the results, from your messages or from shared notes; any other address only after you allow it. Addresses in your local network are blocked.
- **models.dev**, for hosted models whose server does not report the context size or prices. The plugin downloads the public model list (about 7 MB, at most once a week) and searches it on your device: no model name, chat or note is sent. Local servers are never looked up. You can switch this off in the settings (*Look up context sizes on models.dev*).

## Installation

1. In Obsidian, open *Settings → Community plugins*. If community plugins are still turned off, turn them on there first.
2. Select **Browse**, search for **Tephra** and select **Install**.
3. Select **Enable**.

Requires Obsidian 1.13 or later, on desktop or mobile. On older versions Obsidian installs Tephra 1.0.1, the last release that supports them. Obsidian then offers new versions under *Settings → Community plugins → Check for updates*.

To install by hand instead, download `tephra-<version>.zip` from the [latest release](https://github.com/johnnyjack123/obsidian-tephra/releases/latest), extract it into `<your vault>/.obsidian/plugins/` (this creates the folder `tephra`) and enable **Tephra** under *Settings → Community plugins*.

## Getting started

1. In *Settings → Tephra*, add a model profile with the **+** next to *Models*. There are presets for llama.cpp, Anthropic, OpenRouter and other OpenAI-compatible servers. Select a profile to edit it.
2. Open a note and the chat tab in the right sidebar. Tephra adds this tab once on each device, also on phones, which have no ribbon. If you close it, open the chat again with the robot icon in the ribbon or **Open agent chat** from the command palette.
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

## License

[MIT](LICENSE.md) © johnnyjack123
