/**
 * A small calculator for the agent. Expressions are parsed by hand (never
 * with `eval` or `Function`) and evaluated with exact fractions of big
 * integers, so decimal amounts add up exactly (0.1 + 0.2 = 0.3). Functions
 * without exact results (square roots of non-squares, logarithms, angles)
 * fall back to floating point, and their results are marked as approximate.
 */

/** Most expressions in one call. */
export const MAX_CALCULATIONS = 20;

/** Longest expression, in characters. */
export const MAX_EXPRESSION_LENGTH = 500;

/** Significant digits of rounded exact results, such as 10/3. */
const EXACT_DIGITS = 15;

/**
 * Most significant digits of approximate results. Each approximate value
 * carries a bound of its error, and only the digits it leaves certain are
 * shown, at most these.
 */
const APPROX_DIGITS = 12;

/**
 * Significant digits a power too large to compute exactly keeps beyond the
 * digits of its exponent: rounding the base to p digits makes an error of
 * about k × 10^-p in base^k, so the working precision grows with k.
 */
const POWER_DIGITS = 40;

/** Largest exact numerator or denominator, in bits (about 1200 decimal digits). */
const MAX_BITS = 4096;

/** Deepest nesting of parentheses, function calls and powers. */
const MAX_DEPTH = 64;

/** Largest decimal exponent in a number literal such as 1e300. */
const MAX_LITERAL_EXPONENT = 1000;

/** Most arguments of one function call. */
const MAX_ARGUMENTS = 100;

/** Exact results with more digits than this are shown rounded. */
const MAX_EXACT_DIGITS = 60;

/** Fractions with more digits than this are not spelled out. */
const MAX_FRACTION_DIGITS = 30;

/** One evaluated line. */
export interface CalcLine {
  /** The expression as the agent wrote it, trimmed. */
  expression: string;
  /** Name of the variable the line assigns, if it is an assignment such as `net = 100 + 20`. */
  variable?: string;
  /** The result in plain decimal notation, e.g. `1469.055`; absent on error. */
  result?: string;
  /** Whether `result` is rounded. */
  approximate?: boolean;
  /** The exact fraction, e.g. `10/3`, when `result` is rounded but the value is exact. */
  fraction?: string;
  /** How far an approximate result may be off, e.g. `2.2e-6`, when rounding errors leave not even its first digit certain. */
  uncertainty?: string;
  /** Why the line could not be evaluated. */
  error?: string;
}

/**
 * A number during evaluation: an exact fraction `n / d` in lowest terms with
 * `d > 0`. `approx` marks values that come from floating point (a function
 * without an exact result, or the constants pi and e); every result that
 * depends on such a value is approximate too. `err` bounds how far such a
 * value may be from the true one, as `log10` of the absolute error
 * (minus infinity when exact).
 */
interface Value {
  n: bigint;
  d: bigint;
  approx: boolean;
  err: number;
}

class CalcError extends Error {}

const ZERO = 0n;
const ONE = 1n;
const TWO = 2n;
const TEN = 10n;

/**
 * Evaluates expressions in order. A line of the form `name = expression`
 * defines a variable for the lines after it; variables live only within one
 * call. Lines are independent otherwise: an error in one does not stop the
 * others, but a variable whose line failed stays undefined.
 *
 * @param expressions - Expressions as written by the agent.
 * @returns One result per expression, in the same order.
 */
export function calculate(expressions: readonly string[]): CalcLine[] {
  const variables = new Map<string, Value>();
  deadline = Date.now() + MAX_MILLISECONDS;
  try {
    return expressions.map((raw) => evaluateLine(raw, variables));
  } finally {
    deadline = Infinity;
  }
}

function evaluateLine(raw: string, variables: Map<string, Value>): CalcLine {
  const expression = raw.trim();
  try {
    if (expression.length === 0) {
      throw new CalcError('the expression is empty');
    }
    if (expression.length > MAX_EXPRESSION_LENGTH) {
      return { expression: `${expression.slice(0, 60)}…`, error: `the expression is longer than ${MAX_EXPRESSION_LENGTH} characters; split it with variables` };
    }
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)([\s\S]*)$/.exec(expression);
    let variable: string | undefined;
    let body = expression;
    if (assignment) {
      variable = assignment[1];
      body = assignment[2];
      if (FUNCTIONS.has(variable) || CONSTANTS.has(variable)) {
        throw new CalcError(`"${variable}" is a built-in name; choose another variable name`);
      }
    }
    const value = new Parser(tokenize(body), variables).parse();
    if (variable) {
      variables.set(variable, value);
    }
    return { expression, ...(variable ? { variable } : {}), ...present(value) };
  } catch (error) {
    if (error instanceof CalcError) {
      return { expression, error: error.message };
    }
    throw error;
  }
}

/**
 * Formats evaluated lines for the model, one per line, e.g.
 * `1234.5 * 1.19 = 1469.055` or `10 / 3 ≈ 3.33333333333333 (exactly 10/3)`.
 *
 * @param lines - Results of {@link calculate}.
 * @returns Plain text.
 */
export function formatCalcLines(lines: readonly CalcLine[]): string {
  return lines.map((line) => `${line.expression} ${describeResult(line)}`).join('\n');
}

/**
 * The part of a line after the expression: `= result`, `≈ result (exactly
 * a/b)` or `→ error: …`.
 *
 * @param line - One result of {@link calculate}.
 * @returns The text after the expression.
 */
export function describeResult(line: CalcLine): string {
  if (line.error !== undefined || line.result === undefined) {
    return `→ error: ${line.error ?? 'no result'}`;
  }
  const value = `${line.approximate ? '≈' : '='} ${line.result}`;
  if (line.uncertainty) {
    return `${value} (±${line.uncertainty}, rounding errors)`;
  }
  return line.fraction ? `${value} (exactly ${line.fraction})` : value;
}

// ---------------------------------------------------------------------------
// Tokens

type OperatorText = '+' | '-' | '*' | '/' | '^' | '(' | ')' | ',';

type Token = { kind: 'number'; text: string; at: number } | { kind: 'name'; text: string; at: number } | { kind: 'op'; text: OperatorText; at: number };

/** Operator characters, including the typographic ones a model may copy from a note. */
const OPERATORS: ReadonlyMap<string, OperatorText> = new Map<string, OperatorText>([
  ['+', '+'],
  ['-', '-'],
  ['\u2212', '-'],
  ['*', '*'],
  ['\u00d7', '*'],
  ['\u00b7', '*'],
  ['/', '/'],
  ['\u00f7', '/'],
  ['^', '^'],
  ['(', '('],
  [')', ')'],
  [',', ','],
]);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (number) {
      tokens.push({ kind: 'number', text: number[0], at: i });
      i += number[0].length;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
    if (name) {
      tokens.push({ kind: 'name', text: name[0], at: i });
      i += name[0].length;
      continue;
    }
    if (text.startsWith('**', i)) {
      tokens.push({ kind: 'op', text: '^', at: i });
      i += 2;
      continue;
    }
    const op = OPERATORS.get(char);
    if (op) {
      tokens.push({ kind: 'op', text: op, at: i });
      i++;
      continue;
    }
    if (char === '%') {
      throw new CalcError('"%" is not supported: write 19% of x as x * 19 / 100, and the remainder of a / b as mod(a, b)');
    }
    if (char === '=') {
      throw new CalcError('"=" is only allowed once, right after a variable name, e.g. net = 100 + 20');
    }
    throw new CalcError(`unexpected character "${char}" at position ${i + 1}: use numbers with a dot as decimal separator, without units, currency signs or thousands separators`);
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser and evaluator

/**
 * Recursive descent over the grammar
 * `sum := product (('+' | '-') product)*`,
 * `product := unary (('*' | '/') unary)*`,
 * `unary := ('+' | '-') unary | power`,
 * `power := primary ('^' unary)?` (right-associative, so -2^2 = -4 and 2^3^2 = 2^9),
 * `primary := number | name | name '(' arguments ')' | '(' sum ')'`.
 * Values are computed while parsing.
 */
class Parser {
  private pos = 0;
  private depth = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly variables: ReadonlyMap<string, Value>,
  ) {}

  parse(): Value {
    if (this.tokens.length === 0) {
      throw new CalcError('the expression is empty');
    }
    const value = this.sum();
    const extra = this.tokens[this.pos];
    if (extra) {
      if (extra.kind === 'op' && extra.text === ',') {
        throw new CalcError(`unexpected "," at position ${extra.at + 1}: use a dot as decimal separator and no thousands separators; commas only separate function arguments`);
      }
      if (extra.kind === 'op' && extra.text === ')') {
        throw new CalcError(`unmatched ")" at position ${extra.at + 1}`);
      }
      throw new CalcError(`unexpected "${extra.text}" at position ${extra.at + 1}: write * for multiplication`);
    }
    return value;
  }

  private peekOp(...ops: string[]): string | null {
    const token = this.tokens[this.pos];
    return token && token.kind === 'op' && ops.includes(token.text) ? token.text : null;
  }

  private enter(): void {
    if (++this.depth > MAX_DEPTH) {
      throw new CalcError('the expression is nested too deeply');
    }
  }

  private sum(): Value {
    let value = this.product();
    for (let op = this.peekOp('+', '-'); op; op = this.peekOp('+', '-')) {
      this.pos++;
      const right = this.product();
      value = op === '+' ? add(value, right) : add(value, negate(right));
    }
    return value;
  }

  private product(): Value {
    let value = this.unary();
    for (let op = this.peekOp('*', '/'); op; op = this.peekOp('*', '/')) {
      this.pos++;
      const right = this.unary();
      value = op === '*' ? multiply(value, right) : divide(value, right);
    }
    return value;
  }

  private unary(): Value {
    const op = this.peekOp('+', '-');
    if (op) {
      this.pos++;
      this.enter();
      const value = this.unary();
      this.depth--;
      return op === '-' ? negate(value) : value;
    }
    return this.power();
  }

  private power(): Value {
    const base = this.primary();
    if (this.peekOp('^')) {
      this.pos++;
      this.enter();
      const exponent = this.unary();
      this.depth--;
      return power(base, exponent);
    }
    return base;
  }

  private primary(): Value {
    const token = this.tokens[this.pos];
    if (!token) {
      throw new CalcError('the expression ends too early');
    }
    if (token.kind === 'number') {
      this.pos++;
      return parseLiteral(token.text);
    }
    if (token.kind === 'name') {
      this.pos++;
      if (this.peekOp('(')) {
        return this.call(token);
      }
      const variable = this.variables.get(token.text);
      if (variable) {
        return variable;
      }
      const constant = CONSTANTS.get(token.text);
      if (constant) {
        return constant;
      }
      if (FUNCTIONS.has(token.text)) {
        throw new CalcError(`${token.text} is a function: write ${token.text}(…)`);
      }
      throw new CalcError(`unknown name "${token.text}"; known: ${[...CONSTANTS.keys(), ...this.variables.keys()].join(', ')} and the functions ${[...FUNCTIONS.keys()].join(', ')}`);
    }
    if (token.text === '(') {
      this.pos++;
      this.enter();
      const value = this.sum();
      this.depth--;
      if (!this.peekOp(')')) {
        throw new CalcError('missing ")"');
      }
      this.pos++;
      return value;
    }
    throw new CalcError(`unexpected "${token.text}" at position ${token.at + 1}`);
  }

  private call(name: Token): Value {
    const fn = FUNCTIONS.get(name.text);
    if (!fn) {
      throw new CalcError(`unknown function "${name.text}"; known: ${[...FUNCTIONS.keys()].join(', ')}`);
    }
    this.pos++; // "("
    this.enter();
    const args: Value[] = [];
    if (!this.peekOp(')')) {
      args.push(this.sum());
      while (this.peekOp(',')) {
        this.pos++;
        if (args.length >= MAX_ARGUMENTS) {
          throw new CalcError(`${name.text} takes at most ${MAX_ARGUMENTS} arguments`);
        }
        args.push(this.sum());
      }
    }
    if (!this.peekOp(')')) {
      throw new CalcError(`missing ")" after the arguments of ${name.text}`);
    }
    this.pos++;
    this.depth--;
    if (args.length < fn.min || args.length > fn.max) {
      const expected = fn.min === fn.max ? `${fn.min}` : fn.max === Infinity ? `at least ${fn.min}` : `${fn.min} or ${fn.max}`;
      const singular = fn.min === 1 && (fn.max === 1 || fn.max === Infinity);
      throw new CalcError(`${name.text} takes ${expected} argument${singular ? '' : 's'}, not ${args.length}`);
    }
    return fn.apply(args);
  }
}

// ---------------------------------------------------------------------------
// Exact arithmetic

/** Error bound of an exact value (`log10` of zero). */
const EXACT = -Infinity;

/** `log10` of the relative rounding error of one floating-point function call (two units in the last place). */
const LOG_EPSILON = Math.log10(2 * Number.EPSILON);

/** Wall-clock time one call may take; the calculation runs on the main thread of Obsidian. */
const MAX_MILLISECONDS = 1500;

/** Most decimal digits of the exponent of a power that is computed rounded. */
const MAX_ROUNDED_EXPONENT_DIGITS = 100;

let deadline = Infinity;

function checkTime(): void {
  if (Date.now() > deadline) {
    throw new CalcError('the calculation takes too long; use smaller numbers or fewer steps');
  }
}

function abs(value: bigint): bigint {
  return value < ZERO ? -value : value;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = abs(a);
  let y = abs(b);
  while (y !== ZERO) {
    [x, y] = [y, x % y];
  }
  return x;
}

/** Upper bound of the bit length of `value`. */
function bits(value: bigint): number {
  return abs(value).toString(16).length * 4;
}

/** `log10` of a positive integer, to about 15 digits. */
function log10Of(value: bigint): number {
  const text = value.toString();
  const head = text.slice(0, 17);
  return Math.log10(Number(head)) + (text.length - head.length);
}

/** `log10 |n / d|`; minus infinity for zero. */
function magnitude(value: { n: bigint; d: bigint }): number {
  return value.n === ZERO ? -Infinity : log10Of(abs(value.n)) - log10Of(value.d);
}

/** `log10(10^a + 10^b)`: the sum of two error bounds given by their logarithms. */
function plusLog(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) {
    return Infinity;
  }
  if (a === -Infinity) {
    return b;
  }
  if (b === -Infinity) {
    return a;
  }
  const high = Math.max(a, b);
  return high + Math.log10(1 + 10 ** (Math.min(a, b) - high));
}

/** An error bound (as `log10`) times a positive factor. */
function timesLog(error: number, factor: number): number {
  if (error === -Infinity || factor === 0) {
    return -Infinity;
  }
  const result = error + Math.log10(factor);
  return Number.isNaN(result) ? Infinity : result;
}

function make(n: bigint, d: bigint, err: number): Value {
  checkTime();
  if (d === ZERO) {
    throw new CalcError('division by zero');
  }
  if (d < ZERO) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  if (g > ONE) {
    n /= g;
    d /= g;
  }
  if (bits(n) > MAX_BITS || bits(d) > MAX_BITS) {
    throw new CalcError('a number in the calculation is too large');
  }
  return { n, d, approx: err !== EXACT, err };
}

function integer(value: bigint, err = EXACT): Value {
  return make(value, ONE, err);
}

function add(a: Value, b: Value): Value {
  return make(a.n * b.d + b.n * a.d, a.d * b.d, plusLog(a.err, b.err));
}

function negate(a: Value): Value {
  return { ...a, n: -a.n };
}

function multiply(a: Value, b: Value): Value {
  const err = plusLog(plusLog(magnitude(a) + b.err, magnitude(b) + a.err), a.err + b.err);
  return make(a.n * b.n, a.d * b.d, err);
}

function divide(a: Value, b: Value): Value {
  if (b.n === ZERO) {
    throw new CalcError('division by zero');
  }
  const size = magnitude(b);
  if (b.err >= size) {
    throw new CalcError('the divisor is so rounded (≈) that it could be zero');
  }
  // (|Δa| + |a/b|·|Δb|) / (|b| - |Δb|)
  const err = plusLog(a.err, magnitude(a) - size + b.err) - size - Math.log10(1 - 10 ** (b.err - size));
  return make(a.n * b.d, a.d * b.n, err);
}

function compare(a: Value, b: Value): number {
  const left = a.n * b.d;
  const right = b.n * a.d;
  return left < right ? -1 : left > right ? 1 : 0;
}

function isInteger(value: Value): boolean {
  return value.d === ONE;
}

/** Rounds `n / d` towards minus infinity. */
function floorDiv(n: bigint, d: bigint): bigint {
  const q = n / d;
  return n % d !== ZERO && n < ZERO ? q - ONE : q;
}

/** Rounds `n / d` (with `d > 0`) to the nearest integer, halves away from zero. */
function roundHalfAway(n: bigint, d: bigint): bigint {
  const q = (TWO * abs(n) + d) / (TWO * d);
  return n < ZERO ? -q : q;
}

function pow10(exponent: number): bigint {
  return TEN ** BigInt(exponent);
}

/** Integer square root (largest r with r * r <= value) of a non-negative integer. */
function isqrt(value: bigint): bigint {
  if (value < TWO) {
    return value;
  }
  let x = ONE << BigInt(Math.ceil(bits(value) / 2) + 1);
  for (;;) {
    const y = (x + value / x) / TWO;
    if (y >= x) {
      return x;
    }
    x = y;
  }
}

function parseLiteral(text: string): Value {
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) {
    throw new CalcError(`"${text}" is not a number`);
  }
  const digits = `${match[1]}${match[2] ?? ''}` || '0';
  let exponent = -(match[2]?.length ?? 0);
  if (match[3] !== undefined) {
    const written = Number(match[3]);
    if (!Number.isFinite(written) || Math.abs(written) > MAX_LITERAL_EXPONENT) {
      throw new CalcError(`the exponent of ${text} is too large`);
    }
    exponent += written;
  }
  const n = BigInt(digits);
  return exponent >= 0 ? make(n * pow10(exponent), ONE, EXACT) : make(n, pow10(-exponent), EXACT);
}

// ---------------------------------------------------------------------------
// Floating point bridge

/**
 * The exact value of a finite double: doubling it until it is whole never rounds.
 *
 * @throws {CalcError} If `x` is not finite, which would never become whole.
 */
function exactDouble(x: number): Value {
  if (!Number.isFinite(x)) {
    throw new CalcError('a number is too large for this function');
  }
  let scaled = x;
  let shift = 0;
  while (!Number.isInteger(scaled)) {
    scaled *= 2;
    shift++;
  }
  return make(BigInt(scaled), ONE << BigInt(shift), EXACT);
}

/**
 * A double result with the bound of its error (as `log10`).
 *
 * @throws {CalcError} If the result is not a finite real number.
 */
function fromNumber(x: number, err: number): Value {
  if (Number.isNaN(x)) {
    throw new CalcError('the result is not a real number');
  }
  if (!Number.isFinite(x)) {
    throw new CalcError('the result is too large');
  }
  // A double cannot be closer to zero than its smallest step, so a result that underflows to 0 keeps an error too.
  return { ...exactDouble(x), approx: true, err: Number.isNaN(err) ? Infinity : plusLog(err, Math.log10(Number.MIN_VALUE)) };
}

function toNumber(value: Value): number {
  if (bits(value.n) <= 53 && bits(value.d) <= 53) {
    return Number(value.n) / Number(value.d);
  }
  const digits = significantDigits(value, 17);
  return digits ? Number(`${digits.negative ? '-' : ''}${digits.digits[0]}.${digits.digits.slice(1)}e${digits.exponent}`) : 0;
}

/**
 * A value as a double, with the bound of the double's error: the value's own
 * error plus what converting it lost (10^20 + 1 becomes 10^20).
 */
function toDouble(value: Value): { x: number; err: number } {
  const x = toNumber(value);
  if (!Number.isFinite(x)) {
    throw new CalcError('a number is too large for this function');
  }
  const exact = exactDouble(x);
  const lost = magnitude({ n: exact.n * value.d - value.n * exact.d, d: exact.d * value.d });
  return { x, err: plusLog(value.err, lost) };
}

/**
 * Applies a floating-point function of one argument. Its error is the
 * argument's error times the slope there, plus the function's own rounding.
 *
 * @param fn - The function.
 * @param slope - |f'(x)| at the argument, given the argument and the result.
 * @param value - The argument.
 * @param bound - Another bound of the error (as `log10`) where the slope is no help, e.g. at the edge of sqrt or asin.
 */
function unary(fn: (x: number) => number, slope: (x: number, result: number) => number, value: Value, bound?: (err: number) => number): Value {
  const { x, err } = toDouble(value);
  const result = fn(x);
  const linear = timesLog(err, slope(x, result));
  const carried = bound ? Math.min(linear, bound(err)) : linear;
  return fromNumber(result, plusLog(carried, Math.log10(Math.abs(result)) + LOG_EPSILON));
}

// ---------------------------------------------------------------------------
// Operators and functions

/** Significant digits of an approximate value that its error leaves certain, up to `limit`; 0 when not even the first one is. */
function trustedDigits(value: Value, limit = APPROX_DIGITS): number {
  if (!value.approx) {
    return limit;
  }
  const digits = Math.floor(magnitude(value) - value.err);
  return Number.isNaN(digits) ? 0 : Math.max(0, Math.min(limit, digits));
}

/**
 * Error bound (as `log10`) of a power `result = base^k` whose base has the
 * relative error r: |result| · ((1 + r)^|k| - 1) for a positive exponent,
 * and |result| · ((1 - r)^-|k| - 1) for a negative one, which grows without
 * limit as r nears 1.
 *
 * @throws {CalcError} If the exponent is negative and the base could be zero.
 */
function powerError(base: Value, k: bigint, result: Value): number {
  if (!base.approx) {
    return EXACT;
  }
  return magnitude(result) + relativePowerError(10 ** (base.err - magnitude(base)), log10Of(abs(k)), k < ZERO);
}

/**
 * `log10` of the relative error of x^y when x has the relative error `r`:
 * (1 + r)^|y| - 1 ≤ exp(|y|·r) - 1, and (1 - r)^-|y| - 1 ≤ exp(|y|·r / (1 - r)) - 1.
 *
 * @param logY - `log10(|y|)`, so that a huge exponent does not overflow.
 * @throws {CalcError} If `negative` and the base could be zero.
 */
function relativePowerError(r: number, logY: number, negative: boolean): number {
  if (negative && !(r < 1)) {
    throw new CalcError('the base is so rounded (≈) that it could be zero');
  }
  const grown = 10 ** (logY + Math.log10(negative ? r / (1 - r) : r));
  if (grown > 300) {
    return Infinity;
  }
  return Math.log10(Math.expm1(grown) || grown);
}

function power(base: Value, exponent: Value): Value {
  if (isInteger(exponent) && !exponent.approx) {
    const k = exponent.n;
    if (k === ZERO) {
      return integer(ONE);
    }
    if (base.n === ZERO) {
      if (k < ZERO) {
        throw new CalcError('division by zero');
      }
      // An error e of the base 0 becomes e^k.
      return integer(ZERO, base.approx ? Number(k > 1000n ? 1000n : k) * base.err : EXACT);
    }
    const magnitudeOfK = abs(k);
    if (abs(base.n) === ONE && base.d === ONE) {
      const unit = integer(base.n < ZERO && (magnitudeOfK & ONE) === ONE ? -ONE : ONE);
      return { ...unit, approx: base.approx, err: powerError(base, k, unit) };
    }
    const size = Math.max(bits(base.n), bits(base.d));
    if (magnitudeOfK <= BigInt(MAX_BITS) && size * Number(magnitudeOfK) <= MAX_BITS) {
      const n = base.n ** magnitudeOfK;
      const d = base.d ** magnitudeOfK;
      const exact = k < ZERO ? make(d, n, EXACT) : make(n, d, EXACT);
      const err = powerError(base, k, exact);
      return { ...exact, approx: base.approx, err };
    }
    return roundedPower(base, k);
  }
  if (base.n < ZERO && !isInteger(exponent)) {
    throw new CalcError('a negative number to a fractional power is not a real number');
  }
  if (base.n === ZERO) {
    if (exponent.n <= ZERO) {
      throw new CalcError('zero to a power of zero or less is not defined here');
    }
    return integer(ZERO, base.approx ? toNumber(exponent) * base.err : EXACT);
  }
  const x = toDouble(base);
  const y = toDouble(exponent);
  const relative = 10 ** (x.err - Math.log10(Math.abs(x.x)));
  if (!(relative < 1) && y.x > 0) {
    // The base could be zero: the result lies between 0 and (|x| + error)^y.
    const top = y.x * plusLog(Math.log10(Math.abs(x.x)), x.err);
    return integer(ZERO, plusLog(top, top + LOG_EPSILON));
  }
  const result = Math.pow(x.x, y.x);
  // The base's share is exact for any size of its error; the exponent's is |r·ln x| times its error.
  const fromBase = Math.log10(Math.abs(result)) + relativePowerError(relative, Math.log10(Math.abs(y.x)), y.x < 0);
  const err = plusLog(fromBase, timesLog(y.err, Math.abs(result * Math.log(x.x))));
  return fromNumber(result, plusLog(err, Math.log10(Math.abs(result)) + LOG_EPSILON));
}

/**
 * `value` rounded to `count` significant digits, as an approximate value with error bound `err`.
 *
 * @throws {CalcError} If its decimal exponent is beyond what a number literal may have.
 */
function roundSignificant(value: Value, count: number, err: number): Value {
  const digits = significantDigits(value, count);
  if (!digits) {
    return integer(ZERO, err);
  }
  if (Math.abs(digits.exponent) > MAX_LITERAL_EXPONENT) {
    throw new CalcError(digits.exponent > 0 ? 'the result is too large' : 'the result is too close to zero to compute');
  }
  const n = digits.negative ? -BigInt(digits.digits) : BigInt(digits.digits);
  const shift = digits.exponent - digits.digits.length + 1;
  return shift >= 0 ? make(n * pow10(shift), ONE, err) : make(n, pow10(-shift), err);
}

/**
 * A whole power whose exact value would be too large, by squaring in decimal
 * floating point whose precision grows with the exponent (see
 * {@link POWER_DIGITS}). Far more accurate than `Math.pow`, whose error grows
 * with the exponent (1.0001^100000).
 */
function roundedPower(base: Value, k: bigint): Value {
  const magnitudeOfK = abs(k);
  const exponentDigits = magnitudeOfK.toString().length;
  if (exponentDigits > MAX_ROUNDED_EXPONENT_DIGITS) {
    throw new CalcError(`the exponent is too large; at most 10^${MAX_ROUNDED_EXPONENT_DIGITS} unless the result is exact`);
  }
  const precision = POWER_DIGITS + exponentDigits;
  const start = significantDigits(base, precision);
  if (!start) {
    return integer(ZERO, base.err);
  }
  // A number is m × 10^e with a positive mantissa m of at most `precision` digits.
  let square: [bigint, number] = [BigInt(start.digits), start.exponent - start.digits.length + 1];
  let result: [bigint, number] = [ONE, 0];
  const beyond = ([m, e]: [bigint, number]): boolean => Math.abs(e + m.toString().length - 1) > MAX_LITERAL_EXPONENT;
  let rest = magnitudeOfK;
  while (rest > ZERO) {
    checkTime();
    if ((rest & ONE) === ONE) {
      result = roundMantissa(result[0] * square[0], result[1] + square[1], precision);
    }
    rest >>= ONE;
    if (rest > ZERO) {
      square = roundMantissa(square[0] * square[0], square[1] * 2, precision);
      if (beyond(square)) {
        // Every factor still to come is at least this far from 1, so the result cannot come back into range.
        break;
      }
    }
  }
  const outOfRange = rest > ZERO || beyond(result);
  const growing = compare({ n: abs(base.n), d: base.d, approx: false, err: EXACT }, integer(ONE)) > 0;
  if (outOfRange) {
    throw new CalcError(growing === k > ZERO ? 'the result is too large' : 'the result is too close to zero to compute');
  }
  const [m, e] = roundMantissa(result[0], result[1], POWER_DIGITS);
  const negative = base.n < ZERO && (magnitudeOfK & ONE) === ONE;
  const value = e >= 0 ? make(m * pow10(e), ONE, EXACT) : make(m, pow10(-e), EXACT);
  const signed = negative ? negate(value) : value;
  const exact = k < ZERO ? roundSignificant(divide(integer(ONE), signed), POWER_DIGITS, EXACT) : signed;
  // The roundings above stay below one unit in the last of POWER_DIGITS digits.
  const err = plusLog(magnitude(exact) - POWER_DIGITS + 1, powerError(base, k, exact));
  return { ...exact, approx: true, err };
}

/** Rounds the mantissa of m × 10^e (m > 0) to `precision` digits, halves away from zero. */
function roundMantissa(m: bigint, e: number, precision: number): [bigint, number] {
  const digits = m.toString().length;
  if (digits <= precision) {
    return [m, e];
  }
  const drop = digits - precision;
  let rounded = roundHalfAway(m, pow10(drop));
  let exponent = e + drop;
  if (rounded.toString().length > precision) {
    rounded /= TEN;
    exponent++;
  }
  return [rounded, exponent];
}

/**
 * Sine, cosine or tangent. Their slope is at most 1, so the error of the
 * angle carries over; sin(pi) comes out as 0 within the error of pi. A
 * tangent whose cosine could be 0 within its error is not defined.
 */
function trig(name: 'sin' | 'cos' | 'tan', value: Value): Value {
  if (value.n === ZERO && !value.approx) {
    return integer(name === 'cos' ? ONE : ZERO);
  }
  const { x, err } = toDouble(value);
  const sin = Math.sin(x);
  const cos = Math.cos(x);
  const sinErr = plusLog(err, Math.log10(Math.abs(sin)) + LOG_EPSILON);
  const cosErr = plusLog(err, Math.log10(Math.abs(cos)) + LOG_EPSILON);
  if (name === 'sin') {
    return fromNumber(sin, sinErr);
  }
  if (name === 'cos') {
    return fromNumber(cos, cosErr);
  }
  const cosSize = Math.log10(Math.abs(cos));
  if (cosErr >= cosSize) {
    throw new CalcError('tan is not defined at odd multiples of pi/2');
  }
  const tan = sin / cos;
  // (|Δsin| + |tan|·|Δcos|) / (|cos| - |Δcos|)
  const tanErr = plusLog(sinErr, Math.log10(Math.abs(tan)) + cosErr) - cosSize - Math.log10(1 - 10 ** (cosErr - cosSize));
  return fromNumber(tan, plusLog(tanErr, Math.log10(Math.abs(tan)) + LOG_EPSILON));
}

/** Integer argument of a function, e.g. the digits of round. */
function integerArgument(value: Value, name: string, what: string, min: number, max: number): number {
  if (!isInteger(value) || value.approx || value.n < BigInt(min) || value.n > BigInt(max)) {
    throw new CalcError(`the ${what} of ${name} must be a whole number from ${min} to ${max}`);
  }
  return Number(value.n);
}

/**
 * An approximate value rounded to its trusted digits first, so that
 * rounding functions see the decimal the floating-point value stands for
 * (2.675, not 2.67499999999999982236431605997495353221893310546875).
 */
function asDecimal(value: Value): Value {
  if (!value.approx) {
    return value;
  }
  // All certain digits, not only the ones shown: a value known to 40 digits is not made coarser.
  const count = Math.max(1, trustedDigits(value, POWER_DIGITS));
  const snapped = magnitude(value) - count + 1 - Math.log10(2);
  return roundSignificant(value, count, plusLog(value.err, snapped));
}

type RoundingMode = 'round' | 'floor' | 'ceil' | 'trunc';

/** The whole number an exact value rounds to. */
function wholeOf(value: Value, mode: RoundingMode): bigint {
  switch (mode) {
    case 'round':
      return roundHalfAway(value.n, value.d);
    case 'floor':
      return floorDiv(value.n, value.d);
    case 'ceil':
      return -floorDiv(-value.n, value.d);
    case 'trunc':
      return value.n / value.d;
  }
}

/**
 * `value` rounded to `places` decimal places. Of an approximate value, the
 * true value may round to another step: then the result's error spans every
 * step the true value could round to.
 */
function roundTo(value: Value, places: number, mode: RoundingMode): Value {
  const source = asDecimal(value);
  const scale = places >= 0 ? make(pow10(places), ONE, EXACT) : make(ONE, pow10(-places), EXACT);
  const exact = (v: Value): Value => ({ ...v, approx: false, err: EXACT });
  const whole = wholeOf(multiply(exact(source), scale), mode);
  const rounded = divide(integer(whole), scale);
  if (!source.approx) {
    return rounded;
  }
  if (!Number.isFinite(source.err)) {
    return { ...rounded, approx: true, err: source.err };
  }
  // Slightly widened, so that converting the bound to a double cannot make it smaller; beyond doubles, a power of ten.
  const width = 10 ** source.err * (1 + 1e-9);
  const reach = Number.isFinite(width) ? exactDouble(width || Number.MIN_VALUE) : make(pow10(Math.ceil(source.err)), ONE, EXACT);
  const lowest = wholeOf(multiply(exact(add(source, negate(reach))), scale), mode);
  const highest = wholeOf(multiply(exact(add(source, reach)), scale), mode);
  const span = lowest === highest ? EXACT : magnitude(divide(integer(highest - lowest), scale));
  return { ...rounded, approx: true, err: Math.max(source.err, span) };
}

/**
 * Square root. Of an exact number that is no square, it is computed with
 * integers to {@link POWER_DIGITS} digits, so that sqrt(10^20 + 1) - 10^10
 * still shows 5e-11.
 */
function sqrt(value: Value): Value {
  if (value.n < ZERO) {
    throw new CalcError('the square root of a negative number is not a real number');
  }
  if (!value.approx) {
    const rn = isqrt(value.n);
    const rd = isqrt(value.d);
    if (rn * rn === value.n && rd * rd === value.d) {
      return make(rn, rd, EXACT);
    }
    // sqrt(v) · 10^places = sqrt(v · 10^(2·places)), rounded down by less than one unit.
    const places = POWER_DIGITS + 2 - Math.floor(magnitude(value) / 2);
    const radicand = places >= 0 ? (value.n * pow10(2 * places)) / value.d : value.n / (value.d * pow10(-2 * places));
    const root = isqrt(radicand);
    const exact = places >= 0 ? make(root, pow10(places), EXACT) : make(root * pow10(-places), ONE, EXACT);
    return { ...exact, approx: true, err: -places };
  }
  // Near 0 the slope is no help: sqrt(x ± e) differs from sqrt(x) by at most sqrt(e).
  return unary(Math.sqrt, (_x, r) => (r > 0 ? 1 / (2 * r) : Infinity), value, (err) => err / 2);
}

/** `k` if `value` is exactly `base^k` for a whole `k`, else null. */
function exactLog(value: Value, base: bigint): bigint | null {
  if (value.approx || value.n <= ZERO || base < TWO) {
    return null;
  }
  const count = (start: bigint): bigint | null => {
    let rest = start;
    let k = ZERO;
    while (rest > ONE && rest % base === ZERO) {
      rest /= base;
      k++;
    }
    return rest === ONE ? k : null;
  };
  if (value.d === ONE) {
    return count(value.n);
  }
  if (value.n === ONE) {
    const k = count(value.d);
    return k === null ? null : -k;
  }
  return null;
}

/** Natural logarithm of a positive value with the bound of its error (as `log10`). */
function naturalLog(value: Value): { ln: number; err: number } {
  const size = magnitude(value);
  if (Math.abs(size) > 300) {
    // Beyond the range of a double: from the digits, to about 14 places.
    const ln = size * Math.LN10;
    return { ln, err: plusLog(Math.log10(Math.abs(ln)) - 14, value.err - size + Math.log10(1.5)) };
  }
  const offset = add({ ...value, approx: false, err: EXACT }, integer(-ONE));
  if (!value.approx && compare({ ...offset, n: abs(offset.n) }, make(ONE, TWO, EXACT)) < 0) {
    // Near 1, log1p of the exact difference keeps the digits that ln(1 + 1e-15) would lose.
    const t = toDouble(offset);
    const ln = Math.log1p(t.x);
    return { ln, err: plusLog(timesLog(t.err, 1 / (1 + t.x)), Math.log10(Math.abs(ln)) + LOG_EPSILON) };
  }
  const { x, err } = toDouble(value);
  const ln = Math.log(x);
  return { ln, err: plusLog(timesLog(err, 1 / x), Math.log10(Math.abs(ln)) + LOG_EPSILON) };
}

function logarithm(value: Value, base: Value | undefined, name: string): Value {
  if (value.n <= ZERO) {
    throw new CalcError(`${name} of zero or a negative number is not defined`);
  }
  if (base && (base.n <= ZERO || (base.n === base.d))) {
    throw new CalcError(`the base of ${name} must be positive and not 1`);
  }
  if (value.n === value.d && !value.approx) {
    return integer(ZERO);
  }
  const exactBase = base === undefined ? TEN : !base.approx && isInteger(base) ? base.n : null;
  if (name === 'log' && exactBase !== null) {
    const k = exactLog(value, exactBase);
    if (k !== null) {
      return integer(k);
    }
  }
  const x = naturalLog(value);
  if (name === 'ln') {
    return fromNumber(x.ln, x.err);
  }
  const b = base ? naturalLog(base) : { ln: Math.LN10, err: Math.log10(Math.LN10) + LOG_EPSILON };
  const bSize = Math.log10(Math.abs(b.ln));
  if (b.err >= bSize) {
    throw new CalcError(`the base of ${name} is so close to 1 that its rounding (≈) decides the result`);
  }
  const result = x.ln / b.ln;
  // (|Δln x| + |result|·|Δln b|) / (|ln b| - |Δln b|)
  const err = plusLog(x.err, Math.log10(Math.abs(result)) + b.err) - bSize - Math.log10(1 - 10 ** (b.err - bSize));
  return fromNumber(result, plusLog(err, Math.log10(Math.abs(result)) + LOG_EPSILON));
}

function inRange(value: Value, name: string): Value {
  if (compare(value, integer(-ONE)) < 0 || compare(value, integer(ONE)) > 0) {
    throw new CalcError(`${name} is only defined from -1 to 1`);
  }
  return value;
}

function factorial(value: Value): Value {
  const n = integerArgument(value, 'fact', 'argument', 0, 300);
  let result = ONE;
  for (let i = 2; i <= n; i++) {
    result *= BigInt(i);
  }
  return integer(result);
}

function binomial(nValue: Value, kValue: Value): Value {
  const n = integerArgument(nValue, 'binom', 'first argument', 0, 100000);
  const k = integerArgument(kValue, 'binom', 'second argument', 0, n);
  const smaller = Math.min(k, n - k);
  let result = ONE;
  for (let i = 0; i < smaller; i++) {
    result = (result * BigInt(n - i)) / BigInt(i + 1);
    if (bits(result) > MAX_BITS) {
      throw new CalcError('a number in the calculation is too large');
    }
  }
  return integer(result);
}

interface CalcFunction {
  min: number;
  max: number;
  apply: (args: Value[]) => Value;
}

/** A function with f(0) = 0 exactly, e.g. atan, applied in floating point otherwise. */
function zeroAtZero(fn: (x: number) => number, slope: (x: number) => number, bound?: (err: number) => number): CalcFunction {
  return { min: 1, max: 1, apply: ([x]) => (x.n === ZERO && !x.approx ? integer(ZERO) : unary(fn, slope, x, bound)) };
}

/** Near ±1 the slope of asin and acos is no help: they change by at most sqrt(2e) for an error e. */
const nearOne = (err: number): number => (err + Math.log10(2)) / 2;
const arcSlope = (x: number): number => 1 / Math.sqrt(Math.max(0, 1 - x * x));

const FUNCTIONS: ReadonlyMap<string, CalcFunction> = new Map<string, CalcFunction>([
  ['abs', { min: 1, max: 1, apply: ([x]) => ({ ...x, n: abs(x.n) }) }],
  ['sqrt', { min: 1, max: 1, apply: ([x]) => sqrt(x) }],
  ['round', { min: 1, max: 2, apply: ([x, places]) => roundTo(x, places ? integerArgument(places, 'round', 'number of decimal places', -20, 20) : 0, 'round') }],
  ['floor', { min: 1, max: 2, apply: ([x, places]) => roundTo(x, places ? integerArgument(places, 'floor', 'number of decimal places', -20, 20) : 0, 'floor') }],
  ['ceil', { min: 1, max: 2, apply: ([x, places]) => roundTo(x, places ? integerArgument(places, 'ceil', 'number of decimal places', -20, 20) : 0, 'ceil') }],
  ['trunc', { min: 1, max: 2, apply: ([x, places]) => roundTo(x, places ? integerArgument(places, 'trunc', 'number of decimal places', -20, 20) : 0, 'trunc') }],
  ['min', { min: 1, max: Infinity, apply: (xs) => xs.reduce((a, b) => (compare(b, a) < 0 ? b : a)) }],
  ['max', { min: 1, max: Infinity, apply: (xs) => xs.reduce((a, b) => (compare(b, a) > 0 ? b : a)) }],
  ['sum', { min: 1, max: Infinity, apply: (xs) => xs.reduce(add) }],
  ['avg', { min: 1, max: Infinity, apply: (xs) => divide(xs.reduce(add), integer(BigInt(xs.length))) }],
  [
    'mod',
    {
      min: 2,
      max: 2,
      apply: ([a, b]) => {
        if (b.n === ZERO) {
          throw new CalcError('division by zero');
        }
        // A rounded quotient may lie on either side of a whole number; floor carries that into the error.
        return add(a, negate(multiply(b, roundTo(divide(a, b), 0, 'floor'))));
      },
    },
  ],
  ['ln', { min: 1, max: 1, apply: ([x]) => logarithm(x, undefined, 'ln') }],
  ['log', { min: 1, max: 2, apply: ([x, base]) => logarithm(x, base, 'log') }],
  ['exp', { min: 1, max: 1, apply: ([x]) => (x.n === ZERO && !x.approx ? integer(ONE) : unary(Math.exp, (_x, r) => r, x)) }],
  ['sin', { min: 1, max: 1, apply: ([x]) => trig('sin', x) }],
  ['cos', { min: 1, max: 1, apply: ([x]) => trig('cos', x) }],
  ['tan', { min: 1, max: 1, apply: ([x]) => trig('tan', x) }],
  ['asin', { min: 1, max: 1, apply: ([x]) => zeroAtZero(Math.asin, arcSlope, nearOne).apply([inRange(x, 'asin')]) }],
  ['acos', { min: 1, max: 1, apply: ([x]) => unary(Math.acos, arcSlope, inRange(x, 'acos'), nearOne) }],
  ['atan', zeroAtZero(Math.atan, (x) => 1 / (1 + x * x))],
  ['fact', { min: 1, max: 1, apply: ([x]) => factorial(x) }],
  ['binom', { min: 2, max: 2, apply: ([n, k]) => binomial(n, k) }],
]);

/** The doubles of pi and e are within half a unit in their last place: below 2.3e-16. */
const CONSTANT_ERROR = Math.log10(2.3e-16);

const CONSTANTS: ReadonlyMap<string, Value> = new Map<string, Value>([
  ['pi', fromNumber(Math.PI, CONSTANT_ERROR)],
  ['e', fromNumber(Math.E, CONSTANT_ERROR)],
]);

// ---------------------------------------------------------------------------
// Output

/**
 * `value` rounded to `count` significant digits (halves away from zero):
 * `digits` holds exactly `count` digits d1 d2 …, standing for
 * d1.d2… × 10^exponent. Null for zero.
 */
function significantDigits(value: Value, count: number): { negative: boolean; digits: string; exponent: number } | null {
  if (value.n === ZERO) {
    return null;
  }
  const a = abs(value.n);
  const d = value.d;
  // floor(log10(a / d)) is either the difference of the digit counts or one less.
  let exponent = a.toString().length - d.toString().length;
  const atLeast = exponent >= 0 ? a >= d * pow10(exponent) : a * pow10(-exponent) >= d;
  if (!atLeast) {
    exponent--;
  }
  const shift = count - 1 - exponent;
  const num = shift >= 0 ? a * pow10(shift) : a;
  const den = shift >= 0 ? d : d * pow10(-shift);
  let rounded = (TWO * num + den) / (TWO * den);
  if (rounded.toString().length > count) {
    rounded /= TEN;
    exponent++;
  }
  return { negative: value.n < ZERO, digits: rounded.toString(), exponent };
}

/**
 * Plain or scientific notation for significant digits, without trailing
 * zeros. From 10^digits up the plain form would end in zeros that look
 * significant but are not, so it switches to scientific notation.
 */
function notation(negative: boolean, digits: string, exponent: number): string {
  const trimmed = digits.replace(/0+$/, '') || '0';
  const sign = negative ? '-' : '';
  if (exponent >= Math.min(21, digits.length) || exponent < -7) {
    const mantissa = trimmed.length > 1 ? `${trimmed[0]}.${trimmed.slice(1)}` : trimmed;
    return `${sign}${mantissa}e${exponent}`;
  }
  if (exponent < 0) {
    return `${sign}0.${'0'.repeat(-exponent - 1)}${trimmed}`;
  }
  const whole = trimmed.length > exponent + 1 ? trimmed.slice(0, exponent + 1) : trimmed.padEnd(exponent + 1, '0');
  const fraction = trimmed.slice(exponent + 1);
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Number of decimal places of `n / d` if it terminates, else null. */
function terminatingPlaces(d: bigint): number | null {
  let rest = d;
  let twos = 0;
  let fives = 0;
  while (rest % TWO === ZERO) {
    rest /= TWO;
    twos++;
  }
  while (rest % 5n === ZERO) {
    rest /= 5n;
    fives++;
  }
  return rest === ONE ? Math.max(twos, fives) : null;
}

/** An error bound (as `log10`) for display, rounded up to two digits, e.g. `2.2e-6`. */
function formatError(err: number): string {
  let exponent = Math.floor(err);
  let mantissa = Math.ceil(10 ** (err - exponent) * 10) / 10;
  if (mantissa >= 10) {
    mantissa = 1;
    exponent++;
  }
  return `${mantissa}e${exponent}`;
}

/** @throws {CalcError} If the error of the value has no bound. */
function present(value: Value): Pick<CalcLine, 'result' | 'approximate' | 'fraction' | 'uncertainty'> {
  if (value.approx && !Number.isFinite(value.err)) {
    throw new CalcError('rounding errors make this result meaningless; compute it differently');
  }
  if (!value.approx) {
    const places = terminatingPlaces(value.d);
    if (places !== null) {
      const scaled = abs(value.n) * (pow10(places) / value.d);
      const text = scaled.toString().padStart(places + 1, '0');
      if (text.length <= MAX_EXACT_DIGITS) {
        const whole = text.slice(0, text.length - places);
        const fraction = places > 0 ? `.${text.slice(text.length - places)}` : '';
        return { result: `${value.n < ZERO ? '-' : ''}${whole}${fraction}`, approximate: false };
      }
    }
  }
  if (value.approx && (value.n === ZERO || magnitude(value) <= value.err)) {
    // Zero within its error, e.g. sin(pi), or lost in rounding errors: the bound says which numbers it could be.
    return { result: '0', approximate: true, uncertainty: formatError(value.err) };
  }
  const trusted = trustedDigits(value);
  const digits = significantDigits(value, value.approx ? Math.max(1, trusted) : EXACT_DIGITS);
  const result = digits ? notation(digits.negative, digits.digits, digits.exponent) : '0';
  if (value.approx && trusted < 1) {
    // Shown with one digit, which differs from the value by up to half a step of that digit on top of the error.
    const shown = roundSignificant(value, 1, EXACT);
    const shownErr = plusLog(value.err, magnitude({ n: shown.n * value.d - value.n * shown.d, d: shown.d * value.d }));
    return { result, approximate: true, uncertainty: formatError(shownErr) };
  }
  const small = value.n.toString().length + value.d.toString().length <= MAX_FRACTION_DIGITS;
  return { result, approximate: true, ...(!value.approx && small ? { fraction: `${value.n}/${value.d}` } : {}) };
}
