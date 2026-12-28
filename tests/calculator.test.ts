import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolSpecs } from '../src/agent/tools';
import { calculate, describeResult, formatCalcLines, MAX_CALCULATIONS, MAX_EXPRESSION_LENGTH } from '../src/core/calculator';
import { makeHarness } from './support/harness';

/** The text after the expression for a single expression, e.g. "= 0.3". */
const calc = (expression: string): string => describeResult(calculate([expression])[0]);

test('decimal amounts add up exactly', () => {
  assert.equal(calc('0.1 + 0.2'), '= 0.3');
  assert.equal(calc('1234.5 * 1.19'), '= 1469.055');
  assert.equal(calc('19.99 * 3 - 0.97'), '= 59');
  assert.equal(calc('100 - 99.99'), '= 0.01');
  assert.equal(calc('1e3 + 2.5E-1'), '= 1000.25');
});

test('operator precedence and associativity follow mathematics', () => {
  assert.equal(calc('2 + 3 * 4'), '= 14');
  assert.equal(calc('(2 + 3) * 4'), '= 20');
  assert.equal(calc('-2^2'), '= -4');
  assert.equal(calc('2^3^2'), '= 512');
  assert.equal(calc('2^-2'), '= 0.25');
  assert.equal(calc('10 - 4 - 3'), '= 3');
  assert.equal(calc('64 / 4 / 2'), '= 8');
  assert.equal(calc('2 ** 10'), '= 1024');
  assert.equal(calc('3 × 4 − 2 ÷ 4'), '= 11.5');
});

test('non-terminating fractions are rounded and spelled out exactly', () => {
  assert.equal(calc('10 / 3'), '≈ 3.33333333333333 (exactly 10/3)');
  assert.equal(calc('2 / 3'), '≈ 0.666666666666667 (exactly 2/3)');
  assert.equal(calc('1 / 3 * 3'), '= 1');
  assert.equal(calc('-1 / 7'), '≈ -0.142857142857143 (exactly -1/7)');
});

test('functions with exact results stay exact', () => {
  assert.equal(calc('sqrt(2.25)'), '= 1.5');
  assert.equal(calc('sqrt(16/9)'), '≈ 1.33333333333333 (exactly 4/3)');
  assert.equal(calc('abs(-3.5)'), '= 3.5');
  assert.equal(calc('log(1000)'), '= 3');
  assert.equal(calc('log(0.01)'), '= -2');
  assert.equal(calc('log(8, 2)'), '= 3');
  assert.equal(calc('ln(1)'), '= 0');
  assert.equal(calc('sum(1.1, 2.2, 3.3)'), '= 6.6');
  assert.equal(calc('avg(1, 2, 4)'), '≈ 2.33333333333333 (exactly 7/3)');
  assert.equal(calc('min(3, -1, 2) + max(3, -1, 2)'), '= 2');
  assert.equal(calc('fact(20)'), '= 2432902008176640000');
  assert.equal(calc('binom(49, 6)'), '= 13983816');
  assert.equal(calc('mod(17, 5)'), '= 2');
  assert.equal(calc('mod(-7, 3)'), '= 2');
});

test('rounding is commercial: halves go away from zero', () => {
  assert.equal(calc('round(2.675, 2)'), '= 2.68');
  assert.equal(calc('round(-2.5)'), '= -3');
  assert.equal(calc('round(1234.5678, -2)'), '= 1200');
  assert.equal(calc('floor(-2.5)'), '= -3');
  assert.equal(calc('ceil(2.01)'), '= 3');
  assert.equal(calc('trunc(-2.9)'), '= -2');
  assert.equal(calc('round(1469.055, 2)'), '= 1469.06');
});

test('floating-point results are marked as approximate', () => {
  assert.equal(calc('sqrt(2)'), '≈ 1.41421356237');
  assert.equal(calc('2 * pi'), '≈ 6.28318530718');
  assert.equal(calc('e'), '≈ 2.71828182846');
  assert.equal(calc('sin(0)'), '= 0');
  assert.equal(calc('cos(0)'), '= 1');
  assert.equal(calc('round(sqrt(2), 2)'), '≈ 1.41');
  assert.equal(calc('1.0001^100000'), '≈ 22015.4560486', 'not the 22015.456048528 of Math.pow');
  assert.equal(calc('1.05^-2000'), '≈ 4.18217171173e-43');
  assert.match(calc('0.5^20000'), /too close to zero/);
});

test('large and small numbers switch to scientific notation', () => {
  assert.equal(calc('2^100'), '= 1267650600228229401496703205376');
  assert.equal(calc('2^300'), '≈ 2.03703597633449e90');
  assert.equal(calc('1 / 2^40'), '= 0.0000000000009094947017729282379150390625');
  assert.equal(calc('1 / 3^40'), '≈ 8.22526333996996e-20 (exactly 1/12157665459056928801)');
});

test('variables carry results to later lines of the same call', () => {
  const lines = calculate(['net = 100 + 250.5', 'vat = net * 0.19', 'net + vat', 'round(net + vat, 2)']);
  assert.deepEqual(
    lines.map((line) => describeResult(line)),
    ['= 350.5', '= 66.595', '= 417.095', '= 417.1'],
  );
  assert.equal(lines[0].variable, 'net');
  assert.equal(formatCalcLines(lines).split('\n')[1], 'vat = net * 0.19 = 66.595');
  assert.match(describeResult(calculate(['net'])[0]), /unknown name "net"/, 'variables do not outlive a call');
});

test('a failed line leaves its variable undefined but the other lines run', () => {
  const lines = calculate(['a = 1 / 0', 'a + 1', '2 + 2']);
  assert.match(describeResult(lines[0]), /division by zero/);
  assert.match(describeResult(lines[1]), /unknown name "a"/);
  assert.equal(describeResult(lines[2]), '= 4');
});

test('mistakes get an error that says how to write it', () => {
  assert.match(calc('1,5 + 2'), /dot as decimal separator/);
  assert.match(calc('1.234,56'), /dot as decimal separator/);
  assert.match(calc('19%'), /x \* 19 \/ 100/);
  assert.match(calc('12 €'), /without units, currency signs/);
  assert.match(calc('2(3 + 4)'), /write \* for multiplication/);
  assert.match(calc('2 pi'), /write \* for multiplication/);
  assert.match(calc('(1 + 2'), /missing "\)"/);
  assert.match(calc('1 + 2)'), /unmatched "\)"/);
  assert.match(calc('1 +'), /ends too early/);
  assert.match(calc(''), /empty/);
  assert.match(calc('sqrt'), /sqrt is a function/);
  assert.match(calc('foo(1)'), /unknown function "foo"/);
  assert.match(calc('round(1, 2, 3)'), /round takes 1 or 2 arguments, not 3/);
  assert.match(calc('round(1.5, 0.5)'), /whole number/);
  assert.match(calc('pi = 3'), /built-in name/);
  assert.match(calc('1 == 1'), /"=" is only allowed once/);
});

test('undefined operations are refused instead of returning nonsense', () => {
  assert.match(calc('1 / 0'), /division by zero/);
  assert.match(calc('1 / (0.5 - 0.5)'), /division by zero/);
  assert.match(calc('0^-1'), /division by zero/);
  assert.match(calc('mod(1, 0)'), /division by zero/);
  assert.match(calc('sqrt(-4)'), /not a real number/);
  assert.match(calc('(-8)^(1/3)'), /not a real number/);
  assert.match(calc('ln(0)'), /not defined/);
  assert.match(calc('log(8, 1)'), /base of log/);
  assert.match(calc('asin(2)'), /from -1 to 1/);
  assert.match(calc('fact(-1)'), /whole number from 0 to 300/);
  assert.match(calc('fact(2.5)'), /whole number/);
});

test('huge inputs are refused quickly instead of hanging', () => {
  const started = Date.now();
  assert.match(calc('2^2^2^2^2'), /too large/);
  assert.match(calc('10^10^10'), /too large/);
  assert.match(calc('1e5000'), /exponent .* too large/);
  assert.match(calc('fact(1000)'), /whole number from 0 to 300/);
  assert.match(calc('binom(100000, 50000)'), /too large/);
  assert.match(calc('-'.repeat(200) + '1'), /nested too deeply/);
  assert.match(calc('('.repeat(100) + '1' + ')'.repeat(100)), /nested too deeply/);
  assert.match(calc('1+'.repeat(MAX_EXPRESSION_LENGTH) + '1'), /longer than/);
  assert.equal(calc('(-1)^1000001'), '= -1');
  assert.ok(Date.now() - started < 2000, 'all refusals are fast');
});

test('the calculator cannot reach JavaScript objects or code', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'globalThis', 'process', 'window']) {
    assert.match(calc(name), /unknown name/, name);
    assert.match(calc(`${name}(1)`), /unknown function/, name);
  }
  assert.match(calc('constructor = 1'), /^= 1$/, 'a variable may use any free name');
  assert.match(calc('alert`1`'), /unexpected character/);
  assert.match(calc('"1" + 1'), /unexpected character/);
  assert.match(calc('[1].length'), /unexpected character/);
});

test('the calculate tool is offered with every option and works in every mode without shared notes', async () => {
  for (const clientWebSearch of [true, false]) {
    assert.ok(toolSpecs({ clientWebSearch }).some((spec) => spec.name === 'calculate'));
  }
  const h = await makeHarness({ mode: 'feedback', notes: { 'Rechnung.md': '# Rechnung' }, share: [] });
  const outcome = await h.call('calculate', { expressions: ['net = 120 + 80.5', 'vat = net * 0.19', 'round(net + vat, 2)', '10 / 3'] });
  assert.equal(outcome.isError, false);
  assert.equal(outcome.content, 'net = 120 + 80.5 = 200.5\nvat = net * 0.19 = 38.095\nround(net + vat, 2) = 238.6\n10 / 3 ≈ 3.33333333333333 (exactly 10/3)');
  assert.equal(outcome.icon, 'calculator');
  assert.equal(outcome.calculations?.length, 4, 'the chat lists every calculation');
  assert.equal(outcome.embeddedPath, undefined);
  assert.equal(outcome.readPath, undefined);
});

test('the calculate tool reports failed lines and refuses malformed calls', async () => {
  const h = await makeHarness({ mode: 'edit', notes: { 'Rechnung.md': '# Rechnung' } });
  const partly = await h.call('calculate', { expressions: ['1 + 1', '1,5 * 2'] });
  assert.equal(partly.isError, false);
  assert.match(partly.content, /1,5 \* 2 → error: .*dot as decimal separator/);
  assert.match(partly.content, /never fill in a result yourself/);
  const failed = await h.call('calculate', { expressions: ['1 / 0'] });
  assert.equal(failed.isError, true);
  assert.equal((await h.call('calculate', { expressions: '6 * 7' })).content, '6 * 7 = 42', 'a single string is accepted');
  for (const expressions of [[], [42], undefined, Array.from({ length: MAX_CALCULATIONS + 1 }, () => '1')]) {
    const refused = await h.call('calculate', { expressions });
    assert.equal(refused.isError, true, JSON.stringify(expressions));
    assert.equal(refused.calculations, undefined);
  }
  assert.equal(h.doc('Rechnung.md'), '# Rechnung', 'the note is untouched');
});

test('huge powers keep their precision or are refused, never rounded to a wrong value', () => {
  assert.match(calc(`0.${'9'.repeat(43)}^(10^99)`), /too close to zero/, 'not ≈ 1');
  assert.match(calc(`1.${'0'.repeat(43)}1^(10^50)`), /too large/, 'not ≈ 1');
  assert.equal(calc('(1 + 1e-90)^(10^90)'), '≈ 2.71828182846', 'tends to e');
  assert.match(calc('(1 + 1e-1000)^(10^1000)'), /exponent is too large/);
  assert.equal(calc('(-1.5)^3001'), '≈ -2.81752920301e528');
  assert.equal(calc('pi^2000'), '≈ 1.99409290498e994', 'the error of pi grows with the exponent, but stays below the digits shown');
  assert.equal(calc('pi^100'), '≈ 5.18784831432e49');
  assert.equal(calc('(exp(0.0001)^1000)^1000'), '≈ 2.68811714e43', 'chained powers show only the digits that survive');
});

test('many large powers in one call finish quickly', () => {
  const started = Date.now();
  const line = Array.from({ length: 20 }, () => '(1+1e-90)^(10^90)').join('+');
  const lines = calculate(Array.from({ length: MAX_CALCULATIONS }, () => line));
  assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
  assert.ok(lines.every((result) => result.error === undefined || /too long/.test(result.error)));
});

test('cancellation and conversion keep only the digits that are certain', () => {
  assert.equal(calc('ln(1 + 1e-15)'), '≈ 1e-15');
  assert.equal(calc('sqrt(10^20 + 1) - 10^10'), '≈ 5e-11');
  assert.equal(calc('sqrt(2)^2 - 2'), '≈ 0 (±2.9e-42, rounding errors)');
  assert.equal(calc('exp(1) - e'), '≈ 0 (±1.5e-15, rounding errors)');
  assert.equal(calc('ln(10^500)'), '≈ 1151.2925465');
});

test('rounding noise of angles shows as 0 within its error, exact angles are computed exactly', () => {
  assert.equal(calc('sin(pi)'), '≈ 0 (±2.4e-16, rounding errors)');
  assert.equal(calc('cos(pi/2)'), '≈ 0 (±1.2e-16, rounding errors)');
  assert.match(calc('sin(1000 * pi)'), /^≈ 0 \(±/);
  assert.equal(calc('sin(1e20)'), '≈ -0.645251285266');
  assert.match(calc('sin(10^20 + 1)'), /^≈ 0 \(±1\.1e0/, 'the double of 10^20 + 1 is 10^20');
  assert.match(calc('tan(pi/2)'), /tan is not defined/);
  assert.equal(calc('sin(pi/6)'), '≈ 0.5');
  assert.equal(calc('tan(pi/4)'), '≈ 1');
  assert.equal(calc('sin(1e-20)'), '≈ 1e-20', 'a tiny angle is not noise');
});

test('rounded results never end in zeros that look significant', () => {
  assert.equal(calc('floor(pi * 1e15)'), '≈ 3.14159265359e15');
  assert.equal(calc('round(sqrt(2) * 1e12, 2)'), '≈ 1.41421356237e12');
  assert.equal(calc('10^20 / 3'), '≈ 3.33333333333333e19 (exactly 100000000000000000000/3)');
  assert.equal(calc('sqrt(2) * 123456789012'), '≈ 174594265388');
  assert.equal(calc('10^20 + 1'), '= 100000000000000000001', 'exact results are written out');
});

test('an over-long expression is not echoed back in full', () => {
  const [line] = calculate(['1+'.repeat(MAX_EXPRESSION_LENGTH) + '1']);
  assert.ok(line.expression.length <= 61);
  assert.match(line.error ?? '', /longer than/);
});

test('rounding, mod and negative powers keep the error bound honest', () => {
  const z = '(pi - 3.14159) * 1e15 - 3.2379626433';
  const y = '(pi - 3.14159) * 1e15 + 1.761037356616720';
  for (const [expression, truth] of [
    [`mod(${z}, 10)`, 0.0005],
    [`mod(${z}, 10) - 9`, -8.9995],
    [`round(${y}, -1) - 2653589800`, -10],
    [`floor(${y}) - 2653589794`, 0],
  ] as Array<[string, number]>) {
    const line = calculate([expression])[0];
    assert.ok(!line.error, `${expression}: ${line.error}`);
    const shown = Number(line.result);
    const bound = line.uncertainty ? Number(line.uncertainty) : 0;
    assert.ok(Math.abs(shown - truth) <= Math.max(bound, Math.abs(truth) * 1e-11), `${expression} shows ${describeResult(line)}, true ${truth}`);
  }
  assert.match(calc('sin(pi)^-1'), /could be zero/);
  assert.match(calc('sin(pi)^-0.5'), /could be zero/);
  assert.match(calc('sin(pi)^0.5'), /^≈ 0 \(±1\.\de-8/);
  assert.equal(calc('round(2.5)'), '= 3');
  assert.equal(calc('mod(7, 3)'), '= 1');
  assert.equal(calc('sqrt(2)^-2'), '≈ 0.5');
});

test('rounding a huge rounded number finishes', () => {
  for (const expression of ['round(pi * 10^400)', 'floor(sqrt(2) * 10^400)', 'mod(pi * 10^400, 7)', 'round(pi * 10^320)']) {
    const started = Date.now();
    const line = calculate([expression])[0];
    assert.ok(Date.now() - started < 2000, expression);
    assert.ok(line.error || line.result, expression);
  }
  assert.match(calc('round(pi * 10^400)'), /^≈ 3\.14159265359e400/);
});
