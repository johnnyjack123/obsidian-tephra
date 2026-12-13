import { t, type MessageKey } from '../i18n';
import type { EffortSetting } from '../types';

/** Identifier of a chat slash command. */
export type SlashCommandId =
  | 'feedback'
  | 'propose'
  | 'edit'
  | 'web'
  | 'effort'
  | 'model'
  | 'compact'
  | 'cards'
  | 'new'
  | 'sessions'
  | 'share'
  | 'pin'
  | 'accept'
  | 'reject'
  | 'stop'
  | 'settings'
  | 'delete'
  | 'help';

/** A slash command of the chat composer. */
export interface SlashCommand {
  /** Identifier used by the chat view to execute the command. */
  id: SlashCommandId;
  /** Names the command can be typed as; the first is shown in the UI. */
  names: readonly string[];
  /** Lucide icon name. */
  icon: string;
  /** Key of the one-line description. */
  description: MessageKey;
  /** Hint for an optional argument, e.g. `on|off`. */
  argument?: string;
}

/** All slash commands in display order. Names are English in every UI language. */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { id: 'feedback', names: ['feedback', 'review'], icon: 'message-square-text', description: 'slash.feedback' },
  { id: 'propose', names: ['suggest', 'propose'], icon: 'git-pull-request-draft', description: 'slash.propose' },
  { id: 'edit', names: ['edit'], icon: 'pencil-line', description: 'slash.edit' },
  { id: 'web', names: ['web'], icon: 'globe', description: 'slash.web', argument: 'on|off' },
  { id: 'effort', names: ['effort', 'reasoning', 'thinking'], icon: 'brain', description: 'slash.effort', argument: 'off|low|medium|high|default' },
  { id: 'model', names: ['model'], icon: 'cpu', description: 'slash.model', argument: 'name' },
  { id: 'compact', names: ['compact', 'summarize'], icon: 'fold-vertical', description: 'slash.compact' },
  { id: 'cards', names: ['cards', 'flashcards', 'study', 'learn'], icon: 'layers', description: 'slash.cards' },
  { id: 'new', names: ['new', 'clear'], icon: 'square-pen', description: 'slash.new' },
  { id: 'sessions', names: ['sessions', 'chats', 'history'], icon: 'history', description: 'slash.sessions' },
  { id: 'share', names: ['share', 'add'], icon: 'file-plus-2', description: 'slash.share' },
  { id: 'pin', names: ['pin'], icon: 'pin', description: 'slash.pin' },
  { id: 'accept', names: ['accept'], icon: 'check-check', description: 'slash.accept' },
  { id: 'reject', names: ['reject'], icon: 'x', description: 'slash.reject' },
  { id: 'stop', names: ['stop'], icon: 'square', description: 'slash.stop' },
  { id: 'settings', names: ['settings'], icon: 'settings', description: 'slash.settings' },
  { id: 'delete', names: ['delete'], icon: 'trash-2', description: 'slash.delete' },
  { id: 'help', names: ['help', '?'], icon: 'circle-help', description: 'slash.help' },
];

const EFFORT_WORDS: Record<string, EffortSetting | null> = {
  default: null,
  auto: null,
  profile: null,
  model: 'default',
  none: 'none',
  off: 'none',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

/**
 * Reads the argument of `/effort`.
 *
 * @param argument - Typed level (e.g. `high`, `off`, `default`).
 * @returns The level, `null` for "use the profile's default", or `undefined` if not understood.
 */
export function parseEffort(argument: string): EffortSetting | null | undefined {
  const key = argument.trim().toLowerCase().replace(/\s+/g, '-');
  return key in EFFORT_WORDS ? EFFORT_WORDS[key] : undefined;
}

/** A parsed slash command line. */
export interface ParsedSlash {
  /** The typed command name, lower-case, without the slash. */
  name: string;
  /** Everything after the name, trimmed. */
  argument: string;
}

/**
 * Parses composer input that starts with a slash.
 *
 * @param input - Composer text.
 * @returns The command name and argument, or `null` if the text is not a single-line slash command.
 */
export function parseSlash(input: string): ParsedSlash | null {
  const match = /^\/(\S*)(?:\s+(.*))?$/s.exec(input.trim());
  if (!match || input.trim().includes('\n')) {
    return null;
  }
  return { name: match[1].toLowerCase(), argument: (match[2] ?? '').trim() };
}

/**
 * Finds the command for a typed name (exact match on any of its names).
 *
 * @param name - Command name without slash.
 * @returns The command, or `undefined`.
 */
export function findCommand(name: string): SlashCommand | undefined {
  const wanted = name.toLowerCase();
  return SLASH_COMMANDS.find((command) => command.names.includes(wanted));
}

/**
 * Lists the commands matching what the user typed so far: commands whose
 * names start with the input come first, then those that contain it.
 *
 * @param partial - Typed text after the slash.
 * @returns Matching commands in display order.
 */
export function matchCommands(partial: string): SlashCommand[] {
  const query = partial.toLowerCase();
  if (!query) {
    return [...SLASH_COMMANDS];
  }
  const prefix = SLASH_COMMANDS.filter((command) => command.names.some((name) => name.startsWith(query)));
  const contains = SLASH_COMMANDS.filter((command) => !prefix.includes(command) && command.names.some((name) => name.includes(query)));
  return [...prefix, ...contains];
}

/**
 * Returns the name to show for a command: the alias the user is typing if
 * it matches, otherwise the primary name.
 *
 * @param command - The command.
 * @param partial - Typed text after the slash.
 * @returns Name without slash.
 */
export function displayName(command: SlashCommand, partial: string): string {
  const query = partial.toLowerCase();
  return (query && command.names.find((name) => name.startsWith(query))) || command.names[0];
}

/**
 * Returns the localized description of a command.
 *
 * @param command - The command.
 * @returns One line of help text.
 */
export function describeCommand(command: SlashCommand): string {
  return t(command.description);
}
