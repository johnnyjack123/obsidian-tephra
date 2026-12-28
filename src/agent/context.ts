import { formatBaseResults } from '../core/baseResults';
import type { DeckStats } from '../core/flashcards';
import { groupScope } from '../core/folders';
import { noteKindOf, outlineFor } from '../core/noteFiles';
import { formatChars, formatOutline, outlineSignature, readsBySection, recordRead, summarizeCoverage, type NoteOutline } from '../core/outline';
import { contentHash, escapeBlockEnds, shorten } from '../core/text';
import type { BaseReader } from '../services/BaseReader';
import type { NoteAccess } from '../services/NoteAccess';
import { asAgent } from '../security/FileGuard';
import type { TephraSettings } from '../settings';
import type { ScopeEntry, Session } from '../types';
import { describeMode, EMPTY_NOTE_HINT } from './prompt';

/** Context that accompanies a user message. */
export interface TurnContext {
  /** Text sent to the model in front of the user's message. */
  context: string;
  /** Notes whose content is embedded in `context`. */
  embeddedPaths: string[];
  /** Notes whose content or outline is attached to `context`. */
  attachedPaths: string[];
}

/** Facts about the world outside the notes, sent with every user message. */
export interface TurnEnvironment {
  /** When the message is sent. */
  now: Date;
  /** IANA time zone of the computer, e.g. `Europe/Berlin`; the system's zone when omitted. */
  timeZone?: string;
  /** Language tag of the user interface, e.g. `de-DE`. */
  language: string;
  /** The model that answers, e.g. `deepseek/deepseek-v4.1-flash via OpenRouter`. */
  model: string | null;
}

/** How the session's web research is set up for this turn. */
export interface WebState {
  /** Research is allowed in this session. */
  enabled: boolean;
  /** Why research is unavailable although it is enabled (e.g. no search backend), if so. */
  problem: string | null;
}

interface NoteInfo {
  entry: ScopeEntry;
  title: string;
  content: string | null;
  outline: NoteOutline | null;
  attached: 'content' | 'outline' | null;
  /** For a base: the `<base_results>` block (or why it is missing), read once per turn. */
  results?: string;
}

/** Most section titles listed per note in the context. */
const MAX_LISTED_SECTIONS = 6;

/**
 * Builds the context block for a new user message: current mode (and whether
 * it changed), web research state, the shared notes with their size and how
 * much of each the agent has read, decisions the user made on suggestions and
 * changes since the last turn, and, if enabled, the origin note when the
 * agent has not seen its current version: short notes in full, long notes
 * (see {@link readsBySection}) as an outline the agent can pick sections from.
 * Notes the settings share with every chat are attached the same way, always.
 * A base comes with the notes it shows, so a change there counts as a new
 * version too.
 *
 * Everything that varies between turns lives here, inside the new user
 * message, so the system prompt and tool list stay byte-identical and the
 * provider's prompt cache survives mode switches. That includes the current
 * date and time: every message carries its own, so the agent always knows
 * today's date and how much time passed between messages.
 *
 * @param session - The session (its `lastSeen`, `coverage`, `announcedMode` and `announcedModel` are updated).
 * @param notes - Note reader.
 * @param settings - Current settings.
 * @param web - Web research state.
 * @param env - Date, time, language and the answering model.
 * @param cards - Number of flashcard sets and cards of the session's note.
 * @param bases - Reads what a shared base shows; without it, bases are sent without their notes.
 * @returns The context block and the attached notes.
 */
export async function buildTurnContext(
  session: Session,
  notes: NoteAccess,
  settings: TephraSettings,
  web: WebState,
  env: TurnEnvironment,
  cards?: DeckStats,
  bases?: Pick<BaseReader, 'read'>,
): Promise<TurnContext> {
  const lastUserAt = [...session.messages].reverse().find((m) => m.role === 'user')?.createdAt ?? 0;
  const modeLine = `Mode: ${describeMode(session.mode)}`;
  const changed = session.announcedMode && session.announcedMode !== session.mode ? ` - changed from "${session.announcedMode}" since your last turn` : '';
  session.announcedMode = session.mode;
  const webLine = !web.enabled ? 'Web research: off' : web.problem ? `Web research: on, but unavailable (${web.problem})` : 'Web research: on';
  const nowLine = `Now: ${describeNow(env.now, env.timeZone)}. User interface language: ${languageName(env.language)}.`;
  // The model is named when the chat starts and whenever the user switches it.
  let modelLine: string | null = null;
  if (env.model && env.model !== session.announcedModel) {
    modelLine = `Model answering this chat: ${env.model}${session.announcedModel ? ` - changed from ${session.announcedModel} since your last turn` : ''}`;
    session.announcedModel = env.model;
  }
  const coverage = (session.coverage ??= {});

  // Notes of large shared folders that the agent has not opened are listed by handle only, without reading them.
  const groups = groupScope(session);
  const isDetailed = (entry: ScopeEntry, groupSize: number): boolean =>
    groupSize <= FOLDER_DETAIL_LIMIT || entry.path === session.originPath || session.lastSeen[entry.path] !== undefined || coverage[entry.path] !== undefined;
  const detailedEntries = [...groups.notes, ...groups.folders.flatMap((group) => group.entries.filter((entry) => isDetailed(entry, group.entries.length)))];
  const infos: NoteInfo[] = [];
  for (const entry of detailedEntries) {
    const content = await notes.readContent(entry.path, asAgent(session));
    const info: NoteInfo = {
      entry,
      title: titleOf(entry.path),
      content,
      outline: content === null ? null : outlineFor(entry.path, content),
      attached: null,
    };
    if (content !== null && noteKindOf(entry.path) === 'base' && bases) {
      const reading = await bases.read(entry.path, content);
      info.results = reading.ok ? formatBaseResults(entry.handle, info.title, reading.views) : '(The notes this base shows could not be read.)';
    }
    infos.push(info);
  }

  // Decide what of the origin note, and of the notes shared with every chat, goes along with this message.
  const attachments: string[] = [];
  const embeddedPaths: string[] = [];
  for (const info of infos) {
    const isOrigin = info.entry.path === session.originPath;
    if ((isOrigin && settings.autoAttachOrigin) || info.entry.source === 'always') {
      attach(info, session, settings, attachments, embeddedPaths);
    }
  }

  const lines: string[] = ['<context>', nowLine, modeLine + changed, webLine];
  if (modelLine) {
    lines.push(modelLine);
  }
  if (cards && cards.sets > 0) {
    lines.push(`Flashcard sets of this note: ${cards.sets} (${cards.cards} cards)`);
  }
  lines.push('Shared notes:');
  const infoFor = new Map(infos.map((info) => [info.entry.path, info]));
  for (const entry of groups.notes) {
    lines.push(describeNote(session, infoFor.get(entry.path) as NoteInfo, settings));
  }
  if (groups.notes.length === 0 && groups.folders.length === 0) {
    lines.push('- (none)');
  }
  const announced = (session.announcedFolders ??= {});
  for (const { grant, entries } of groups.folders) {
    lines.push(`Shared folder "${escapeAttr(grant.path)}" (${entries.length} notes; notes added to it later are shared with you automatically):`);
    // The handle list is repeated only when the folder changed, or after a summary dropped the earlier one.
    const signature = entries.map((entry) => entry.handle).join(',');
    const listed = announced[grant.path] === signature;
    let unlisted = 0;
    for (const entry of entries) {
      const info = infoFor.get(entry.path);
      if (info) {
        lines.push(`  ${describeNote(session, info, settings)}`);
      } else if (!listed) {
        lines.push(`  - ${entry.handle} "${titleOf(entry.path)}" (${escapeAttr(entry.path)}) - not read yet`);
      } else {
        unlisted++;
      }
    }
    if (unlisted > 0) {
      lines.push(`  (${unlisted} more notes not read yet, unchanged since they were listed in an earlier context)`);
    }
    if (entries.length === 0) {
      lines.push('  - (no notes yet)');
    }
    announced[grant.path] = signature;
  }

  const decisions: string[] = [];
  for (const annotation of session.annotations) {
    if (annotation.updatedAt <= lastUserAt || annotation.createdAt === annotation.updatedAt) {
      continue;
    }
    if (annotation.kind === 'suggestion' && annotation.status !== 'pending') {
      decisions.push(`${annotation.label} ${annotation.status}`);
    } else if (annotation.kind === 'change' && annotation.status !== 'open') {
      decisions.push(`${annotation.label} ${annotation.status === 'reverted' ? 'reverted by the user' : 'kept'}`);
    } else if (annotation.kind === 'comment' && annotation.status === 'resolved') {
      decisions.push(`${annotation.label} resolved`);
    }
  }
  if (decisions.length > 0) {
    lines.push(`Status changes since the last message: ${decisions.join(', ')}`);
  }
  lines.push('</context>', ...attachments);

  const attachedPaths = infos.filter((info) => info.attached !== null).map((info) => info.entry.path);
  return { context: lines.join('\n'), embeddedPaths, attachedPaths };
}

/**
 * Attaches a note the agent has not seen in its current version: in full if
 * it is short, as an outline if it is long, a base with the notes it shows.
 */
function attach(info: NoteInfo, session: Session, settings: TephraSettings, attachments: string[], embeddedPaths: string[]): void {
  const { entry, content, outline } = info;
  if (content === null || outline === null) {
    return;
  }
  const coverage = (session.coverage ??= {});
  const name = escapeAttr(info.title);
  const kind = noteKindOf(entry.path) ?? 'markdown';
  if (!readsBySection(outline, settings.outlineThreshold)) {
    const hash = contentHash(info.results === undefined ? content : `${content}\n${info.results}`);
    if (session.lastSeen[entry.path] === hash) {
      return;
    }
    const chunk = content.slice(0, settings.maxNoteChars);
    const more = chunk.length < content.length ? `\n(The note continues. Call read_note with offset ${chunk.length} to read more.)` : '';
    const kindAttr = kind === 'markdown' ? '' : ` kind="${kind}"`;
    attachments.push(`<note handle="${entry.handle}" title="${name}"${kindAttr} chars="${content.length}">`, escapeBlockEnds(chunk), '</note>' + more);
    if (info.results !== undefined) {
      attachments.push(info.results);
    }
    if (content.trim().length === 0) {
      attachments.push(EMPTY_NOTE_HINT);
    }
    session.lastSeen[entry.path] = hash;
    coverage[entry.path] = recordRead(coverage[entry.path], content, outline, 0, chunk.length);
    embeddedPaths.push(entry.path);
    info.attached = 'content';
    return;
  }
  const signature = outlineSignature(outline);
  if (coverage[entry.path]?.outline === signature) {
    return;
  }
  attachments.push(
    `<outline handle="${entry.handle}" title="${name}" chars="${content.length}" sections="${outline.sections.length}">`,
    ...formatOutline(outline, content),
    '</outline>',
    '(Long note: only its outline is attached. Read the sections you need with read_note and its section parameter.)',
  );
  coverage[entry.path] = { ...(coverage[entry.path] ?? { hash: contentHash(content), ranges: [], blocks: {} }), outline: signature };
  // Headings are note content too: listed so a revoke removes the outline as well.
  embeddedPaths.push(entry.path);
  info.attached = 'outline';
}

/**
 * Describes a moment unambiguously for the model, e.g.
 * `Wednesday, 2026-12-16, 20:41 (time zone Europe/Berlin, UTC+01:00)`.
 *
 * @param now - The moment.
 * @param timeZone - IANA time zone; the system's zone when omitted.
 * @returns Weekday, ISO date, 24-hour time, time zone and UTC offset in English.
 */
export function describeNow(now: Date, timeZone?: string): string {
  const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      weekday: 'long',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    }).formatToParts(now);
  } catch {
    // Unknown time zone: fall back to UTC, which is always correct if less convenient.
    return `${now.toISOString().slice(0, 16).replace('T', ', ')} (UTC)`;
  }
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  const offset = part('timeZoneName').replace(/^GMT$/, 'UTC+00:00').replace(/^GMT/, 'UTC');
  return `${part('weekday')}, ${part('year')}-${part('month')}-${part('day')}, ${part('hour')}:${part('minute')} (time zone ${zone}, ${offset})`;
}

/**
 * English name of a language for the model, e.g. `German` for `de-DE`.
 *
 * @param tag - BCP 47 language tag.
 * @returns The language's English name, or the tag if it is unknown.
 */
export function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(tag.split('-')[0]) ?? tag;
  } catch {
    return tag;
  }
}

/** One line per shared note: handle, title, size and what the agent knows of it. */
function describeNote(session: Session, info: NoteInfo, settings: TephraSettings): string {
  const { entry, content, outline } = info;
  const kind = noteKindOf(entry.path);
  const roles = [entry.path === session.originPath ? 'origin' : '', entry.source === 'always' ? 'always shared' : '', kind === 'canvas' ? 'canvas' : kind === 'base' ? 'base' : ''].filter(Boolean);
  const role = roles.length > 0 ? ` (${roles.join(', ')})` : '';
  const head = `- ${entry.handle} "${info.title}"${role}`;
  if (content === null || outline === null) {
    return `${head} - deleted`;
  }
  const long = readsBySection(outline, settings.outlineThreshold);
  const size = long ? `${formatChars(content.length)} chars, about ${formatChars(Math.round(content.length / 4))} tokens, ${outline.sections.length} sections` : `${formatChars(content.length)} chars`;
  const record = session.coverage?.[entry.path];
  const seen = session.lastSeen[entry.path];
  const parts: string[] = [];

  if (info.attached === 'content') {
    parts.push('current content attached below');
  } else if (!record) {
    // Sessions from before coverage tracking only know whether the whole note was seen.
    parts.push(!seen ? 'not read yet' : seen === contentHash(content) ? 'fully read' : 'changed since you last read it');
  } else {
    const coverage = summarizeCoverage(record, content, outline);
    if (coverage.complete && coverage.seenAny) {
      parts.push('fully read, unchanged');
    } else if (!coverage.seenAny) {
      parts.push('not read yet');
    } else {
      const percent = coverage.total > 0 ? Math.min(99, Math.round((coverage.readChars / coverage.total) * 100)) : 0;
      if (coverage.readSections.length > 0) {
        const titles = coverage.readSections.slice(0, MAX_LISTED_SECTIONS).map((s) => `"${shorten(s.title || '(untitled)', 40)}"`);
        const more = coverage.readSections.length > MAX_LISTED_SECTIONS ? ', ...' : '';
        parts.push(`you have read ${percent}% (${coverage.readSections.length} of ${outline.sections.length} sections: ${titles.join(', ')}${more})`);
      } else {
        parts.push(`you have read ${percent}%`);
      }
    }
    if (coverage.changed.length > 0) {
      const titles = coverage.changed.slice(0, MAX_LISTED_SECTIONS).map((title) => `"${shorten(title, 40)}"`);
      parts.push(`changed since you read them: ${titles.join(', ')}${coverage.changed.length > MAX_LISTED_SECTIONS ? ', ...' : ''}`);
    }
    if (info.attached === 'outline') {
      parts.push('outline attached below');
    }
  }
  return `${head}, ${size} - ${parts.join('; ')}`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Shared folders up to this size list every note with its reading state. */
const FOLDER_DETAIL_LIMIT = 25;

function titleOf(path: string): string {
  return path.split('/').pop()?.replace(/\.md$/, '') ?? path;
}
