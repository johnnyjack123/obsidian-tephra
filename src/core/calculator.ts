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
 * Significant digits of approximate results. A double carries about 16, and
 * a few can be lost along the way, so only the ones that can be trusted are shown.
 */
const APPROX_DIGITS = 12;

/**
 * Significant digits a power too large to compute exactly keeps beyond the
 * digits of its exponent: rounding the base to p digits makes an error of
 * about k × 10^-p in base^k, so the working precision grows with k.
 */
const POWER_DIGITS = 40;

/** Highest whole exponent for a base that is already rounded (≈): its error grows with the exponent. */
const MAX_APPROX_EXPONENT = 1000n;

/** Relative size below which a sine or cosine of a rounded angle is rounding noise, e.g. sin(pi). */
const TRIG_NOISE = 4 * Number.EPSILON;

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
  /** Why the line could not be evaluated. */
  error?: string;
}

/**
 * A number during evaluation: an exact fraction `n / d` in lowest terms with
 * `d > 0`. `approx` marks values that come from floating point (a function
 * without an exact result, or the constants pi and e); every result that
 * depends on such a value is approximate too.
 */
interface Value {
  n: bigint;
  d: bigint;
  approx: boolean;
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
  return expressions.map((raw) => {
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
  });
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

function make(n: bigint, d: bigint, approx: boolean): Value {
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
  return { n, d, approx };
}

function integer(value: bigint, approx = false): Value {
  return make(value, ONE, approx);
}

function add(a: Value, b: Value): Value {
  return make(a.n * b.d + b.n * a.d, a.d * b.d, a.approx || b.approx);
}

function negate(a: Value): Value {
  return { n: -a.n, d: a.d, approx: a.approx };
}

function multiply(a: Value, b: Value): Value {
  return make(a.n * b.n, a.d * b.d, a.approx || b.approx);
}

function divide(a: Value, b: Value): Value {
  if (b.n === ZERO) {
    throw new CalcError('division by zero');
  }
  return make(a.n * b.d, a.d * b.n, a.approx || b.approx);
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
  return exponent >= 0 ? make(n * pow10(exponent), ONE, false) : make(n, pow10(-exponent), false);
}

// ---------------------------------------------------------------------------
// Floating point bridge

/** A finite double as a fraction (via 17 significant digits, enough to round-trip). */
function fromNumber(x: number): Value {
  if (Number.isNaN(x)) {
    throw new CalcError('the result is not a real number');
  }
  if (!Number.isFinite(x)) {
    throw new CalcError('the result is too large');
  }
  const value = parseLiteral(Math.abs(x).toExponential(16).replace('e+', 'e'));
  return { ...(x < 0 ? negate(value) : value), approx: true };
}

function toNumber(value: Value): number {
  if (bits(value.n) <= 53 && bits(value.d) <= 53) {
    return Number(value.n) / Number(value.d);
  }
  const digits = significantDigits(value, 17);
  return digits ? Number(`${digits.negative ? '-' : ''}${digits.digits[0]}.${digits.digits.slice(1)}e${digits.exponent}`) : 0;
}

/** Applies a floating-point function; the result is approximate. */
function viaFloat(fn: (...xs: number[]) => number, ...values: Value[]): Value {
  return fromNumber(fn(...values.map(toNumber)));
}

// ---------------------------------------------------------------------------
// Operators and functions

function power(base: Value, exponent: Value): Value {
  if (isInteger(exponent) && !exponent.approx) {
    const k = exponent.n;
    if (base.n === ZERO) {
      if (k < ZERO) {
        throw new CalcError('division by zero');
      }
      return integer(k === ZERO ? ONE : ZERO, base.approx);
    }
    const magnitude = abs(k);
    if (base.approx && magnitude > MAX_APPROX_EXPONENT) {
      throw new CalcError(`the base is already rounded (≈), so a power above ${MAX_APPROX_EXPONENT} would not be accurate`);
    }
    if (abs(base.n) === ONE && base.d === ONE) {
      return integer(base.n < ZERO && magnitude % TWO === ONE ? -ONE : ONE, base.approx);
    }
    const size = Math.max(bits(base.n), bits(base.d));
    if (magnitude <= BigInt(MAX_BITS) && size * Number(magnitude) <= MAX_BITS) {
      const n = base.n ** magnitude;
      const d = base.d ** magnitude;
      return k < ZERO ? make(d, n, base.approx) : make(n, d, base.approx);
    }
    return roundedPower(base, k);
  }
  if (base.n < ZERO && !isInteger(exponent)) {
    throw new CalcError('a negative number to a fractional power is not a real number');
  }
  return viaFloat(Math.pow, base, exponent);
}

/**
 * `value` rounded to `count` significant digits, as an approximate value.
 *
 * @throws {CalcError} If its decimal exponent is beyond what a number literal may have.
 */
function roundSignificant(value: Value, count: number): Value {
  const digits = significantDigits(value, count);
  if (!digits) {
    return integer(ZERO, true);
  }
  if (Math.abs(digits.exponent) > MAX_LITERAL_EXPONENT) {
    throw new CalcError(digits.exponent > 0 ? 'the result is too large' : 'the result is too close to zero to compute');
  }
  const n = digits.negative ? -BigInt(digits.digits) : BigInt(digits.digits);
  const shift = digits.exponent - digits.digits.length + 1;
  return shift >= 0 ? make(n * pow10(shift), ONE, true) : make(n, pow10(-shift), true);
}

/**
 * A whole power whose exact value would be too large, by squaring in decimal
 * floating point whose precision grows with the exponent (see
 * {@link POWER_DIGITS}). Far more accurate than `Math.pow`, whose error grows
 * with the exponent (1.0001^100000).
 */
function roundedPower(base: Value, k: bigint): Value {
  const magnitude = abs(k);
  const precision = POWER_DIGITS + magnitude.toString().length;
  const start = significantDigits(base, precision);
  if (!start) {
    return integer(ZERO, true);
  }
  // A number is m × 10^e with a positive mantissa m of at most `precision` digits.
  let square: [bigint, number] = [BigInt(start.digits), start.exponent - start.digits.length + 1];
  let result: [bigint, number] = [ONE, 0];
  const beyond = ([m, e]: [bigint, number]): boolean => Math.abs(e + m.toString().length - 1) > MAX_LITERAL_EXPONENT;
  let rest = magnitude;
  while (rest > ZERO) {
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
  const growing = compare({ n: abs(base.n), d: base.d, approx: false }, integer(ONE)) > 0;
  if (outOfRange) {
    throw new CalcError(growing === k > ZERO ? 'the result is too large' : 'the result is too close to zero to compute');
  }
  const [m, e] = roundMantissa(result[0], result[1], POWER_DIGITS);
  const negative = base.n < ZERO && (magnitude & ONE) === ONE;
  const value = e >= 0 ? make(m * pow10(e), ONE, true) : make(m, pow10(-e), true);
  const signed = negative ? negate(value) : value;
  return k < ZERO ? roundSignificant(divide(integer(ONE, true), signed), POWER_DIGITS) : signed;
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
 * Sine, cosine or tangent. A rounded angle near a multiple of pi gives
 * rounding noise instead of 0 (sin(pi) = 1.2e-16 in floating point), and
 * near an odd multiple of pi/2 a huge tangent instead of none; both are
 * recognized by their size relative to the angle.
 */
function trig(name: 'sin' | 'cos' | 'tan', value: Value): Value {
  if (value.n === ZERO && !value.approx) {
    return integer(name === 'cos' ? ONE : ZERO);
  }
  const x = toNumber(value);
  const noise = TRIG_NOISE * Math.abs(x);
  const sin = Math.sin(x);
  const cos = Math.cos(x);
  const sine = Math.abs(sin) < noise ? 0 : sin;
  const cosine = Math.abs(cos) < noise ? 0 : cos;
  if (name === 'sin') {
    return fromNumber(sine);
  }
  if (name === 'cos') {
    return fromNumber(cosine);
  }
  if (cosine === 0) {
    throw new CalcError('tan is not defined at odd multiples of pi/2');
  }
  return fromNumber(sine / cosine);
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
  return roundSignificant(value, APPROX_DIGITS);
}

function roundTo(value: Value, places: number, mode: 'round' | 'floor' | 'ceil' | 'trunc'): Value {
  const source = asDecimal(value);
  const scale = places >= 0 ? make(pow10(places), ONE, false) : make(ONE, pow10(-places), false);
  const scaled = multiply(source, scale);
  let whole: bigint;
  switch (mode) {
    case 'round':
      whole = roundHalfAway(scaled.n, scaled.d);
      break;
    case 'floor':
      whole = floorDiv(scaled.n, scaled.d);
      break;
    case 'ceil':
      whole = -floorDiv(-scaled.n, scaled.d);
      break;
    case 'trunc':
      whole = scaled.n / scaled.d;
      break;
  }
  return divide(integer(whole, source.approx), scale);
}

function sqrt(value: Value): Value {
  if (value.n < ZERO) {
    throw new CalcError('the square root of a negative number is not a real number');
  }
  if (!value.approx) {
    const rn = isqrt(value.n);
    const rd = isqrt(value.d);
    if (rn * rn === value.n && rd * rd === value.d) {
      return make(rn, rd, false);
    }
  }
  return viaFloat(Math.sqrt, value);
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
  if (name === 'ln') {
    return viaFloat(Math.log, value);
  }
  return base ? viaFloat((x, b) => Math.log(x) / Math.log(b), value, base) : viaFloat(Math.log10, value);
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

function unaryFloat(fn: (x: number) => number): CalcFunction {
  return { min: 1, max: 1, apply: ([x]) => (x.n === ZERO && !x.approx && fn(0) === 0 ? integer(ZERO) : viaFloat(fn, x)) };
}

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
        const quotient = divide(a, b);
        return add(a, negate(multiply(b, integer(floorDiv(quotient.n, quotient.d), quotient.approx))));
      },
    },
  ],
  ['ln', { min: 1, max: 1, apply: ([x]) => logarithm(x, undefined, 'ln') }],
  ['log', { min: 1, max: 2, apply: ([x, base]) => logarithm(x, base, 'log') }],
  ['exp', { min: 1, max: 1, apply: ([x]) => (x.n === ZERO && !x.approx ? integer(ONE) : viaFloat(Math.exp, x)) }],
  ['sin', { min: 1, max: 1, apply: ([x]) => trig('sin', x) }],
  ['cos', { min: 1, max: 1, apply: ([x]) => trig('cos', x) }],
  ['tan', { min: 1, max: 1, apply: ([x]) => trig('tan', x) }],
  ['asin', { min: 1, max: 1, apply: ([x]) => unaryFloat(Math.asin).apply([inRange(x, 'asin')]) }],
  ['acos', { min: 1, max: 1, apply: ([x]) => viaFloat(Math.acos, inRange(x, 'acos')) }],
  ['atan', unaryFloat(Math.atan)],
  ['fact', { min: 1, max: 1, apply: ([x]) => factorial(x) }],
  ['binom', { min: 2, max: 2, apply: ([n, k]) => binomial(n, k) }],
]);

const CONSTANTS: ReadonlyMap<string, Value> = new Map<string, Value>([
  ['pi', fromNumber(Math.PI)],
  ['e', fromNumber(Math.E)],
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

function present(value: Value): Pick<CalcLine, 'result' | 'approximate' | 'fraction'> {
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
  const digits = significantDigits(value, value.approx ? APPROX_DIGITS : EXACT_DIGITS);
  const result = digits ? notation(digits.negative, digits.digits, digits.exponent) : '0';
  const small = value.n.toString().length + value.d.toString().length <= MAX_FRACTION_DIGITS;
  return { result, approximate: true, ...(!value.approx && small ? { fraction: `${value.n}/${value.d}` } : {}) };
}
