import { contentHash } from '../core/text';
import type { NoteAccess } from '../services/NoteAccess';
import type { ScopedAgentSettings } from '../settings';
import type { Session } from '../types';
import { describeMode } from './prompt';

/** Context that accompanies a user message. */
export interface TurnContext {
  /** Text sent to the model in front of the user's message. */
  context: string;
  /** Notes whose content is embedded in `context`. */
  embeddedPaths: string[];
}

/** How the session's web research is set up for this turn. */
export interface WebState {
  /** Research is allowed in this session. */
  enabled: boolean;
  /** Why research is unavailable although it is enabled (e.g. no search backend), if so. */
  problem: string | null;
}

/**
 * Builds the context block for a new user message: current mode (and whether
 * it changed), web research state, shared notes (with "changed since you last
 * read it" markers), decisions the user made on suggestions and changes since
 * the last turn, and, if enabled, the origin note's content when the agent has
 * not seen its current version yet.
 *
 * Everything that varies between turns lives here, inside the new user
 * message, so the system prompt and tool list stay byte-identical and the
 * provider's prompt cache survives mode switches.
 *
 * @param session - The session (its `lastSeen` map and `announcedMode` are updated).
 * @param notes - Note reader.
 * @param settings - Current settings.
 * @param web - Web research state.
 * @returns The context block and the embedded notes.
 */
export async function buildTurnContext(session: Session, notes: NoteAccess, settings: ScopedAgentSettings, web: WebState): Promise<TurnContext> {
  const lastUserAt = [...session.messages].reverse().find((m) => m.role === 'user')?.createdAt ?? 0;
  const modeLine = `Mode: ${describeMode(session.mode)}`;
  const changed = session.announcedMode && session.announcedMode !== session.mode ? ` - changed from "${session.announcedMode}" since your last turn` : '';
  session.announcedMode = session.mode;
  const webLine = !web.enabled ? 'Web research: off' : web.problem ? `Web research: on, but unavailable (${web.problem})` : 'Web research: on';
  const lines: string[] = ['<context>', modeLine + changed, webLine, 'Shared notes:'];
  const contents = new Map<string, string>();

  for (const entry of session.scope) {
    const content = await notes.readContent(entry.path);
    const title = entry.path.split('/').pop()?.replace(/\.md$/, '') ?? entry.path;
    const role = entry.path === session.originPath ? ' (origin)' : '';
    let state = '';
    if (content === null) {
      state = ' - deleted';
    } else {
      contents.set(entry.path, content);
      const seen = session.lastSeen[entry.path];
      const attached = settings.autoAttachOrigin && entry.path === session.originPath && seen !== contentHash(content);
      if (attached) {
        state = ' - current content attached below';
      } else if (!seen) {
        state = ' - not read yet';
      } else if (seen !== contentHash(content)) {
        state = ' - changed since you last read it';
      }
    }
    lines.push(`- ${entry.handle} "${title}"${role}${state}`);
  }
  if (session.scope.length === 0) {
    lines.push('- (none)');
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
  lines.push('</context>');

  const embeddedPaths: string[] = [];
  const origin = session.scope.find((entry) => entry.path === session.originPath);
  const originContent = origin ? contents.get(origin.path) : undefined;
  if (settings.autoAttachOrigin && origin && originContent !== undefined) {
    const hash = contentHash(originContent);
    if (session.lastSeen[origin.path] !== hash) {
      const title = origin.path.split('/').pop()?.replace(/\.md$/, '') ?? origin.path;
      const chunk = originContent.slice(0, settings.maxNoteChars);
      const more = chunk.length < originContent.length ? `\n(The note continues. Call read_note with offset ${chunk.length} to read more.)` : '';
      lines.push(`<note handle="${origin.handle}" title="${title.replace(/"/g, "'")}" chars="${originContent.length}">`, chunk, '</note>' + more);
      session.lastSeen[origin.path] = hash;
      embeddedPaths.push(origin.path);
    }
  }
  return { context: lines.join('\n'), embeddedPaths };
}
