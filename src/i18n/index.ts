import { de } from './de';
import { en, type Messages } from './en';

/** Key of a UI string. */
export type MessageKey = keyof Messages;

/** Values that can be interpolated into a UI string. */
export type MessageVars = Record<string, string | number>;

let messages: Messages = en;
let localeTag = 'en-US';
let german = false;

/**
 * Selects the UI language. German is used for every `de*` language code,
 * English for everything else. Pure, so it can run in tests.
 *
 * @param language - Obsidian's language code, e.g. `de` or `en-GB`.
 */
export function setLanguage(language: string): void {
  german = language.toLowerCase().startsWith('de');
  messages = german ? de : en;
  localeTag = german ? 'de-DE' : language && language.includes('-') ? language : 'en-US';
}

/**
 * Returns a UI string in the current language. `{name}` placeholders are
 * replaced with `vars.name`; unknown placeholders stay as they are.
 *
 * @param key - String key.
 * @param vars - Placeholder values.
 * @returns The translated text.
 */
export function t(key: MessageKey, vars?: MessageVars): string {
  const template = messages[key] ?? en[key] ?? key;
  if (!vars) {
    return template;
  }
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

/**
 * Returns a UI string for a number of things: the `.one` variant of the key
 * for exactly one (e.g. "1 card"), otherwise the key itself ("3 cards").
 * `{count}` is filled in, formatted for the current language.
 *
 * @param key - String key of the plural form.
 * @param count - The number.
 * @param vars - Further placeholder values.
 * @returns The translated text.
 */
export function tCount(key: MessageKey, count: number, vars?: MessageVars): string {
  const one = `${key}.one`;
  const chosen = count === 1 && one in messages ? (one as MessageKey) : key;
  return t(chosen, { ...vars, count: formatNumber(count) });
}

/**
 * Returns the BCP 47 tag used for number and date formatting.
 *
 * @returns E.g. `de-DE` or `en-US`.
 */
export function locale(): string {
  return localeTag;
}

/**
 * Tells whether the UI is German.
 *
 * @returns `true` for German.
 */
export function isGerman(): boolean {
  return german;
}

/**
 * Formats a number with the current locale.
 *
 * @param value - Number to format.
 * @param fractionDigits - Maximum fraction digits.
 * @returns Localized number.
 */
export function formatNumber(value: number, fractionDigits = 0): string {
  return value.toLocaleString(localeTag, { maximumFractionDigits: fractionDigits, minimumFractionDigits: 0 });
}

/**
 * Formats a token count compactly, e.g. `850`, `12,3k` or `1,2M`.
 *
 * @param tokens - Token count.
 * @returns Short localized text.
 */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) {
    return formatNumber(tokens);
  }
  if (tokens < 1_000_000) {
    return `${formatNumber(tokens / 1000, tokens < 10_000 ? 1 : 0)}k`;
  }
  return `${formatNumber(tokens / 1_000_000, 1)}M`;
}

/**
 * Formats a price in US dollars with as many digits as small amounts need,
 * e.g. `$0.0042`, `$0.153` or `$2.40` (`0,0042 $` in German).
 *
 * @param usd - Amount in US dollars.
 * @returns Localized amount.
 */
export function formatCost(usd: number): string {
  const format = (value: number, digits: number): string =>
    value.toLocaleString(localeTag, { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (usd > 0 && usd < 0.0001) {
    return `< ${format(0.0001, 4)}`;
  }
  return format(usd, usd === 0 || usd >= 1 ? 2 : usd < 0.01 ? 4 : 3);
}

/**
 * Formats a duration compactly, e.g. `850 ms` or `2,4 s`.
 *
 * @param ms - Milliseconds.
 * @returns Short localized text.
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${formatNumber(ms)} ms`;
  }
  if (ms < 60_000) {
    return `${formatNumber(ms / 1000, 1)} s`;
  }
  return `${formatNumber(Math.floor(ms / 60_000))} min ${formatNumber(Math.round((ms % 60_000) / 1000))} s`;
}
