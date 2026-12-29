/**
 * Shared domain types for sessions, scope, annotations and chat history.
 * Everything in here is plain JSON so it can be persisted as-is.
 */
import type { CalcLine } from './core/calculator';
import type { CoverageRecord } from './core/outline';

/**
 * How much the agent may change notes in a session. The mode applies to every
 * shared note alike; there is no per-note access level.
 * - `feedback`: the agent reads, answers, comments, pings and points, but never changes text.
 * - `propose`: edits become inline suggestions that the user accepts or rejects (plus everything from `feedback`).
 * - `edit`: edits are applied directly, highlighted and revertible (plus everything from `feedback`).
 */
export type SessionMode = 'feedback' | 'propose' | 'edit';

/**
 * How much the model reasons before answering. `default` sends nothing (the
 * model or server decides), `none` turns thinking off where the model allows it.
 */
export type EffortSetting = 'default' | 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * How a note ended up in the session scope. `always`: the user shares the
 * note with every chat in the settings.
 */
export type ScopeSource = 'origin' | 'user' | 'link-request' | 'folder' | 'always';

/**
 * One note the agent may access in a session. The agent only ever sees the
 * handle (e.g. `n2`), never a raw vault path it could manipulate.
 */
export interface ScopeEntry {
  /** Short, session-local identifier the model uses to address the note. */
  handle: string;
  /** Vault path of the note, kept up to date on renames. */
  path: string;
  /** Epoch milliseconds when the grant was given. */
  grantedAt: number;
  /** How the grant came about, shown in the scope panel. */
  source: ScopeSource;
  /** For notes shared through a folder (`source: 'folder'`): that folder's path. */
  folder?: string;
}

/**
 * A folder the user shared: every Markdown note in it and its subfolders is
 * shared, including notes added later. Notes the user revoked one by one
 * stay out.
 */
export interface FolderGrant {
  /** Vault path of the folder (`''` for the whole vault), kept up to date on renames. */
  path: string;
  /** Epoch milliseconds when the folder was shared. */
  grantedAt: number;
  /** Notes in the folder the user revoked individually. */
  excluded: string[];
}

/**
 * Text-quote anchor in the style of the W3C Web Annotation model: the quoted
 * text plus some context on both sides and a position hint. Used to find the
 * annotated passage again after the note changed.
 */
export interface TextAnchor {
  /** The annotated text itself (may be empty for point anchors). */
  exact: string;
  /** Up to {@link ANCHOR_CONTEXT} characters directly before `exact`. */
  prefix: string;
  /** Up to {@link ANCHOR_CONTEXT} characters directly after `exact`. */
  suffix: string;
  /** Last known start offset (hint only). */
  start: number;
  /** Last known end offset (hint only). */
  end: number;
}

/** Number of context characters stored on each side of an anchor. */
export const ANCHOR_CONTEXT = 48;

/** The kinds of annotations the agent can leave in a note. */
export type AnnotationKind = 'comment' | 'ping' | 'suggestion' | 'change';

/** Fields shared by all annotation kinds. */
export interface AnnotationBase {
  /** Globally unique id, e.g. `c-k3j2…`. */
  id: string;
  /** Short id shown to the model and user, e.g. `c3`, `s1`. */
  label: string;
  /** Session that created the annotation. */
  sessionId: string;
  /** Vault path of the annotated note. */
  path: string;
  /** Where the annotation sits in the note. */
  anchor: TextAnchor;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds of the last change. */
  updatedAt: number;
  /** True when the anchor could not be found in the current note text. */
  orphaned: boolean;
}

/** A remark the agent attached to a passage. Rendered inline, never written to the file. */
export interface CommentAnnotation extends AnnotationBase {
  kind: 'comment';
  /** Plain-text comment body. */
  body: string;
  /** `open` comments are shown inline, `resolved` ones only in the list. */
  status: 'open' | 'resolved';
  /** Epoch milliseconds of the agent's last revision of the body, if it revised it. */
  editedAt?: number;
}

/** A short-lived marker the agent placed to draw attention to a spot. */
export interface PingAnnotation extends AnnotationBase {
  kind: 'ping';
  /** Short label shown next to the marker. */
  text: string;
  /** Epoch milliseconds after which the ping is no longer shown inline. */
  expiresAt: number;
  /** `dismissed` pings were closed by the user. */
  status: 'open' | 'dismissed';
}

/** A proposed edit waiting for the user's decision (mode `propose`). */
export interface SuggestionAnnotation extends AnnotationBase {
  kind: 'suggestion';
  /** Text that will be replaced; the anchor's `exact` tracks it. */
  oldText: string;
  /** Replacement text. */
  newText: string;
  /** The agent's short explanation of this one edit, or of the whole batch when it gave none for the edit. */
  reason: string;
  /** Edit batch this suggestion belongs to. */
  batchId: string;
  /** Lifecycle of the suggestion. `replaced`: the agent withdrew it for a revised version. */
  status: 'pending' | 'accepted' | 'rejected' | 'replaced';
  /** Labels of the suggestions or changes that replaced it. */
  replacedBy?: string[];
  /** True when the anchored text no longer equals `oldText`, so it cannot be applied. */
  outdated: boolean;
  /** For a canvas or base: what the edit adds or changes that the user should check before accepting. */
  warnings?: string[];
}

/** An edit that was already applied (mode `edit` or an accepted suggestion). */
export interface ChangeAnnotation extends AnnotationBase {
  kind: 'change';
  /** Text before the edit, kept for reverting. */
  oldText: string;
  /** Text after the edit; the anchor tracks it. */
  newText: string;
  /** The agent's short explanation of this one edit, or of the whole batch when it gave none for the edit. */
  reason: string;
  /** Edit batch this change belongs to. */
  batchId: string;
  /** `open` changes are highlighted, `kept` were acknowledged, `reverted` were undone. */
  status: 'open' | 'kept' | 'reverted';
}

/** Any annotation kind. */
export type Annotation = CommentAnnotation | PingAnnotation | SuggestionAnnotation | ChangeAnnotation;

/** A tool invocation requested by the model. */
export interface ToolCall {
  /** Provider-assigned id used to match the result. */
  id: string;
  /** Tool name. */
  name: string;
  /** Parsed arguments (validated before execution). */
  arguments: Record<string, unknown>;
}

/** Link from a chat entry to something in a note, rendered as a clickable chip. */
export interface ChatTarget {
  /** Vault path of the note. */
  path: string;
  /** Annotation to reveal, if any. */
  annotationId?: string;
  /** Passage to highlight when there is no annotation (e.g. a cursor move). */
  anchor?: TextAnchor;
}

/** Fields shared by all chat entries. */
interface ChatMessageBase {
  /** Unique id. */
  id: string;
  /** Epoch milliseconds. */
  createdAt: number;
}

/** A passage the user selected in a note and attached to a chat message. */
export interface PassageReference {
  /** Unique id (also used as the editor highlight id). */
  id: string;
  /** Vault path of the note the passage is in. */
  path: string;
  /** Location and text of the passage at the time it was selected. */
  anchor: TextAnchor;
}

/** A message the user typed. */
export interface UserMessage extends ChatMessageBase {
  role: 'user';
  /** What the user typed (shown in the UI). */
  text: string;
  /**
   * Plugin-generated context (scope list, mode, change notices, auto-attached
   * note) sent to the model together with `text` but not shown as chat text.
   */
  context: string;
  /** Paths whose content is embedded in `context`, used for redaction on revoke. */
  embeddedPaths: string[];
  /** Passages the user attached to this message (optional for older sessions). */
  references?: PassageReference[];
}

/** Raw provider payload kept so the assistant turn can be replayed byte-for-byte. */
export interface RawAssistantContent {
  /** Provider family that produced the payload. */
  provider: 'anthropic';
  /** Model id that produced it; raw blocks are only replayed to the same model. */
  model: string;
  /** History epoch at creation; bumped whenever earlier history gets redacted. */
  epoch: number;
  /** The provider's content blocks, unchanged. */
  content: unknown[];
}

/** A reply from the model, possibly with tool calls. */
export interface AssistantMessage extends ChatMessageBase {
  role: 'assistant';
  /** Visible text of the reply. */
  text: string;
  /** Tool calls requested in this turn. */
  toolCalls: ToolCall[];
  /** Raw provider content for exact replay (Anthropic only). */
  raw?: RawAssistantContent;
  /** Token counts and timings of the model call that produced this turn. */
  stats?: CallStats;
  /** Web research the provider ran server-side during this turn (Anthropic web tools). */
  research?: ResearchItem[];
  /** Long notes the agent had only partly read when it gave this answer (set on the run's final answer). */
  partialReads?: PartialRead[];
}

/** A note the agent had read only in part when it answered, shown under the answer. */
export interface PartialRead {
  /** Vault path of the note. */
  path: string;
  /** Share of the current version the agent had seen, 0 to 100. */
  percent: number;
  /** Titles of the sections it had read. */
  sections: string[];
  /** Number of headings in the note. */
  sectionCount: number;
}

/** A web page shown as a source in the chat. */
export interface WebLink {
  /** Page title (or the URL when the title is unknown). */
  title: string;
  /** Absolute http(s) URL. */
  url: string;
}

/** One server-side research step reported by the provider. */
export interface ResearchItem {
  /** Whether the model searched or read a page. */
  kind: 'search' | 'fetch';
  /** Search query (searches only). */
  query?: string;
  /** Page address (fetches only). */
  url?: string;
  /** Pages the search returned or the page that was read. */
  results: WebLink[];
  /** Error code when the step failed. */
  error?: string;
}

/**
 * Token counts and timings of one model call. Every field is optional
 * because providers report different subsets; `null` means "not reported".
 */
export interface CallStats {
  /** Prompt tokens including the ones served from the cache. */
  inputTokens: number | null;
  /** Prompt tokens served from the provider's prompt cache. */
  cachedTokens: number | null;
  /** Prompt tokens written to the cache (Anthropic). */
  cacheWriteTokens: number | null;
  /** Generated tokens. */
  outputTokens: number | null;
  /** Prompt processing time in milliseconds. */
  prefillMs: number | null;
  /** `server` when the server reported the prefill time, `ttft` when it is the measured time to the first token. */
  prefillSource: 'server' | 'ttft' | null;
  /** Generation time in milliseconds (first to last token). */
  generationMs: number | null;
  /** Average output speed in tokens per second. */
  tokensPerSecond: number | null;
  /** Wall-clock duration of the whole call in milliseconds. */
  durationMs: number;
  /** Whether the answer was streamed. */
  streamed: boolean;
  /** Price of the call in US dollars, as charged by the provider or estimated from list prices. */
  cost?: number | null;
  /** `cost` is an estimate from list prices, not what the provider reported. */
  costEstimated?: boolean;
  /** Upstream provider that served the call (OpenRouter), if reported. */
  provider?: string | null;
  /** Model that actually answered, if the server reported it. */
  model?: string | null;
}

/** The result of one tool call. */
export interface ToolMessage extends ChatMessageBase {
  role: 'tool';
  /** Id of the tool call this result answers. */
  toolCallId: string;
  /** Tool name. */
  name: string;
  /** Text sent back to the model. */
  content: string;
  /** Whether the call failed or was refused. */
  isError: boolean;
  /** Note whose content is embedded in `content`, if any (for redaction). */
  embeddedPath?: string;
  /** Short line shown in the chat for this action. */
  summary: string;
  /** Lucide icon name for the activity line. */
  icon: string;
  /** Optional link into a note. */
  target?: ChatTarget;
  /** Web pages found or read by a research tool, shown as a source list. */
  links?: WebLink[];
  /** Expressions the calculator evaluated, with their results. */
  calculations?: CalcLine[];
}

/** A UI-only notice (errors, mode switches, …); never sent to the model. */
export interface EventMessage extends ChatMessageBase {
  role: 'event';
  /** Notice text. */
  text: string;
  /** Visual tone. */
  tone: 'info' | 'warning' | 'error';
}

/**
 * Marks where the conversation was compacted: the model sees this summary
 * instead of every entry before it. Earlier entries stay visible in the chat.
 */
export interface SummaryMessage extends ChatMessageBase {
  role: 'summary';
  /** The summary the model wrote. */
  text: string;
  /** Number of chat entries the summary replaces. */
  replaced: number;
  /** Context tokens before the compaction, if known. */
  tokensBefore: number | null;
  /** What started the compaction. */
  trigger: 'auto' | 'manual' | 'overflow';
  /** Token counts, timings and price of the summary request. */
  stats?: CallStats;
}

/** What a consent card asks for. */
export type ConsentKind = 'origin' | 'link' | 'risky-edit' | 'url';

/** Possible outcomes of a consent card. */
export type ConsentStatus = 'pending' | 'granted' | 'approved' | 'denied' | 'cancelled';

/** Details shown on a risky-edit card. */
export interface RiskyEditDetails {
  /** Vault path of the note. */
  path: string;
  /** Human-readable reasons why the edit needs confirmation. */
  reasons: string[];
  /** Replacements as they would be applied. */
  hunks: Array<{ oldText: string; newText: string }>;
  /** The agent's summary for the batch. */
  summary: string;
}

/** An interactive card in the chat asking the user for a decision. */
export interface ConsentMessage extends ChatMessageBase {
  role: 'consent';
  /** What is being asked. */
  kind: ConsentKind;
  /** Current state of the decision. */
  status: ConsentStatus;
  /** Path of the note the card is about. */
  path: string;
  /** For link requests: the note that contains the link. */
  fromPath?: string;
  /** For link requests: the agent wrote the link into that note itself. */
  agentLink?: boolean;
  /** The agent's stated reason (link and web page requests). */
  reason?: string;
  /** Details for risky edits. */
  edit?: RiskyEditDetails;
  /** For web page requests: the complete address, exactly as it would be opened. */
  url?: string;
}

/** Any entry in a session's chat history. */
export type ChatMessage = UserMessage | AssistantMessage | ToolMessage | EventMessage | ConsentMessage | SummaryMessage;

/**
 * A chat session. It is bound to the note it was started from (`originPath`)
 * and holds its own scope, history and annotations.
 */
export interface Session {
  /** Schema version for future migrations. */
  schema: 1;
  /** Unique id. */
  id: string;
  /** Note the session was started from; follows renames. */
  originPath: string;
  /** Display title (defaults to the note name and date). */
  title: string;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds of the last change. */
  updatedAt: number;
  /** Edit mode. */
  mode: SessionMode;
  /** Provider profile used for this session (`null` = default profile). */
  profileId: string | null;
  /** Model chosen for this chat; missing, `null` or empty = the profile's model. */
  model?: string | null;
  /** Notes the agent may currently access. */
  scope: ScopeEntry[];
  /** Folders the user shared (missing in older sessions); their notes are in `scope`. */
  folders?: FolderGrant[];
  /** Per shared folder, the list of notes the agent was last told about (to list unchanged folders briefly). */
  announcedFolders?: Record<string, string>;
  /** Stable handle per path, so a re-shared note gets its old handle back. */
  handles: Record<string, string>;
  /** Counter for new handles. */
  nextHandle: number;
  /** Counters for annotation labels per kind prefix. */
  labelCounters: Record<string, number>;
  /** Chat history. */
  messages: ChatMessage[];
  /** Annotations created in this session. */
  annotations: Annotation[];
  /** Bumped whenever earlier history is redacted, which invalidates raw replays. */
  historyEpoch: number;
  /** Content hash per path as last shown to the agent, for change notices. */
  lastSeen: Record<string, string>;
  /** Which parts of each note the agent has read (missing in older sessions). */
  coverage?: Record<string, CoverageRecord>;
  /** Link targets the user denied, so the agent is not allowed to nag. */
  deniedPaths: string[];
  /** Notes shared with every chat in the settings that the user unshared in this chat; they stay out of it. */
  optedOut?: string[];
  /** Whether the agent may research on the web in this session (missing in older sessions = off). */
  web?: boolean;
  /** Reasoning effort chosen for this chat; missing or `null` = the profile's default. */
  effort?: EffortSetting | null;
  /** Mode the agent was last told about, used to announce mode switches. */
  announcedMode?: SessionMode;
  /** Model the agent was last told it is, used to announce model switches. */
  announcedModel?: string;
  /** Context usage reported by the last model call. */
  usage?: ContextUsage;
}

/** How full the model's context window is, as of the last model call. */
export interface ContextUsage {
  /** Tokens in the context after the last call (prompt plus answer). */
  tokens: number;
  /** Epoch milliseconds of the measurement. */
  at: number;
  /** Profile the measurement belongs to. */
  profileId: string;
  /** Model the measurement belongs to (missing in older sessions). */
  model?: string;
}
