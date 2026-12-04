// Send planner tests (Discord #198). Runs the real collectUtxosForAmount from index.html,
// with no network and no keys. Alpha allows exactly one input per transaction, so a send
// is a list of one-input transactions.
//
//   node tests/planner/planner.test.mjs
//
// Every plan must: use exactly one input per transaction, never reuse a coin, balance
// exactly (input = outputs + fee), pay at least the flat fee, have no output below the
// dust limit, deliver exactly the requested amount, and use the fewest transactions
// possible. Exits non-zero on any failure.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = fs.readFileSync(path.join(root, 'index.html'), 'utf8').split(/\r?\n/);
const grab = (re) => {
  const s = src.findIndex((l) => re.test(l));
  if (s < 0) throw new Error(`not found in index.html: ${re}`);
  let e = s + 1;
  while (!/^            }?;?$/.test(src[e])) e++;
  return src.slice(s, e + 1).join('\n');
};
const plan = new Function('console',
  `${grab(/^\s*const SatoshiMath = \{/)}\n${grab(/^\s*function collectUtxosForAmount\(/)}\nreturn collectUtxosForAmount;`
)({ log() {}, warn() {}, error() {} });

const SAT = 100000000, FEE = 10000, DUST = 546;
const R = 'alpha1qrecipient', S = 'alpha1qsender';
const coin = (v, i) => ({ tx_hash: i.toString(16).padStart(64, '0'), tx_pos: 0, value: v, height: 100 });
let failures = 0;
const fail = (name, why) => { failures++; console.log(`FAIL  ${name}: ${why}`); };

// Smallest number of coins that can carry `amount` (each coin sends between DUST and value-FEE).
function minTxCount(values, amount) {
  const maxs = values.map((v) => v - FEE).filter((m) => m >= DUST).sort((a, b) => b - a);
  let cap = 0;
  for (let k = 1; k <= maxs.length; k++) {
    cap += maxs[k - 1];
    if (cap >= amount) return DUST * k <= amount ? k : null;
  }
  return null;
}

function check(name, values, amount, { expectTx, expectError, recipient = R, sender = S, quiet = false } = {}) {
  const r = plan(values.map(coin), amount, recipient, sender);
  const best = minTxCount(values, amount);
  if (!r.success) {
    if (expectError && expectError.test(r.error)) { if (!quiet) console.log(`ok    ${name}: refused (${r.error})`); return; }
    if (best === null) { if (!quiet) console.log(`ok    ${name}: refused, unsplittable (${r.error})`); return; }
    return fail(name, `refused a sendable amount: ${r.error}`);
  }
  if (expectError) return fail(name, `expected an error, got a plan`);
  const used = new Set();
  let delivered = 0;
  for (const [i, t] of r.transactions.entries()) {
    const key = `${t.input.tx_hash}:${t.input.tx_pos}`;
    if (used.has(key)) return fail(name, `tx${i} reuses a coin`);
    used.add(key);
    const out = t.outputs.reduce((s, o) => s + o.value, 0);
    if (t.input.value !== out + t.fee) return fail(name, `tx${i} does not balance: input ${t.input.value}, outputs ${out}, fee ${t.fee}`);
    if (t.fee < FEE) return fail(name, `tx${i} fee ${t.fee} below ${FEE}`);
    if (t.outputs.some((o) => o.value < DUST)) return fail(name, `tx${i} has a dust output`);
    if (t.outputs[0].address !== recipient) return fail(name, `tx${i} first output is not the recipient`);
    delivered += t.outputs[0].value;
  }
  if (delivered !== amount) return fail(name, `delivered ${delivered}, asked ${amount}`);
  if (best !== null && r.transactions.length !== best) return fail(name, `${r.transactions.length} transactions, fewest possible is ${best}`);
  if (expectTx !== undefined && r.transactions.length !== expectTx) return fail(name, `${r.transactions.length} transactions, expected ${expectTx}`);
  const fees = r.transactions.map((t) => t.fee);
  if (!quiet) console.log(`ok    ${name}: ${r.transactions.length} tx (one input each), total fee ${fees.reduce((a, b) => a + b, 0)} sat`);
}

// Fixed fixtures: sends that need several inputs, and the edge cases that broke the old planner.
const many = [...Array(60).fill(0.2 * SAT), 50 * SAT];
check('one coin covers it: 5 ALPHA from 60x0.2 + 1x50', many, 5 * SAT, { expectTx: 1 });
check('needs 3 inputs: 25 ALPHA from 10+10+10', [10 * SAT, 10 * SAT, 10 * SAT], 25 * SAT, { expectTx: 3 });
check('needs 2 inputs: 15 ALPHA from 3+7+10', [3 * SAT, 7 * SAT, 10 * SAT], 15 * SAT, { expectTx: 2 });
check('needs all 60 small coins: 11.9 ALPHA from 60x0.2', Array(60).fill(0.2 * SAT), 60 * (0.2 * SAT - FEE) - 10000, { expectTx: 60 });
check('send all (Max) from 3+7+20', [3 * SAT, 7 * SAT, 20 * SAT], 30 * SAT - 3 * FEE, { expectTx: 3 });
check('remainder under dust (old planner burned ~5 ALPHA fee)', [10 * SAT, 10 * SAT, 10 * SAT], 2 * (10 * SAT - FEE) + 300, { expectTx: 3 });
check('dust shift must not starve a small coin', [1e8, 10546, 10546], (1e8 - FEE) + 546 + 100, { expectTx: 3 });
check('self-send with change', [5 * SAT], 1 * SAT, { expectTx: 1, recipient: S, sender: S });
check('below the dust limit', [10 * SAT], 300, { expectError: /dust/ });
check('more than the balance', [1 * SAT, 1 * SAT], 2 * SAT, { expectError: /Insufficient/ });

// Randomized and brute-force sweeps.
let runs = 0;
for (let k = 0; k < 20000; k++, runs++) {
  const vals = Array.from({ length: 1 + Math.floor(Math.random() * 40) }, () => Math.floor(Math.random() ** 3 * 50 * SAT) + 1);
  const cap = vals.filter((v) => v >= FEE + DUST).reduce((s, v) => s + v - FEE, 0);
  check(`random #${k}`, vals, Math.floor(Math.random() * cap * 1.05) + 1, { quiet: true });
}
for (let k = 0; k < 100000; k++, runs++) {
  const vals = Array.from({ length: 2 + Math.floor(Math.random() * 4) }, () => 10546 + Math.floor(Math.random() * 3000));
  const cap = vals.reduce((s, v) => s + v - FEE, 0);
  check(`near-dust #${k}`, vals, DUST + Math.floor(Math.random() * (cap - DUST + 1)), { quiet: true });
}

console.log(`\n${runs} swept plans checked; ${failures ? failures + ' FAILURE(S)' : 'all passed'}`);
process.exit(failures ? 1 : 0);
