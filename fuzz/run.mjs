// Runs the same random inputs through every port, and fails on any difference that known.mjs has no issue for.
//
//   node fuzz/run.mjs [--seed N|random] [--count N] [--ports typescript,python,...]
//
// KANONAK_FUZZ_SWIFT is a command that runs Swift's, such as a container's, where Swift isn't installed.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as bindings from './bindings.mjs';
import * as canonical from './canonical.mjs';
import * as codec from './codec.mjs';
import { compare, gone, report } from './compare.mjs';
import * as expressions from './expressions.mjs';
import * as host from './host.mjs';
import { KNOWN } from './known.mjs';
import * as patterns from './patterns.mjs';
import * as wire from './wire.mjs';
import { PORTS } from './ports.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(ROOT, 'fuzz', '.out');
/** Many times what any port needs, and less than host.mjs's long texts take one whose work grows with their square. */
const SECONDS = 60;
const SCHEMA = join(OUT, 'schema.json');

const { values: options } = parseArgs({
  options: {
    seed: { type: 'string', default: '105' },
    count: { type: 'string', default: '3000' },
    ports: { type: 'string', default: Object.keys(PORTS).join(',') },
  },
});
const seed = options.seed === 'random' ? Math.floor(Math.random() * 0x100000000) : Number(options.seed);
const names = options.ports.split(',');
const unknown = names.filter((name) => !(name in PORTS));
if (unknown.length > 0) throw new Error(`no port is named ${unknown.join(' or ')}; the ports are ${Object.keys(PORTS).join(', ')}`);
if (names.length < 2) throw new Error('a difference needs at least two ports to compare');

function execute(name, command, seconds) {
  const swift = name === 'swift' && process.env.KANONAK_FUZZ_SWIFT;
  const [program, ...args] = swift ? [...swift.split(' '), ...command] : command;
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: seconds && seconds * 1000 });
    let said = '';
    child.stdout.on('data', (data) => (said += data));
    child.stderr.on('data', (data) => (said += data));
    child.on('error', (error) => reject(new Error(`${name}: ${program} didn't start: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else if (child.killed) reject(new Error(`${name} hadn't answered every input after ${seconds} seconds, so some input takes it far too long`));
      else reject(new Error(`${name}: ${command.join(' ')} ended with ${signal ?? `exit ${code}`}\n${said}`));
    });
  });
}

async function outcomes(name, inputs, count) {
  const out = join(OUT, name);
  mkdirSync(out, { recursive: true });
  const placed = (command) => command.map((part) => part.replaceAll('{out}', out));
  for (const command of PORTS[name].build) await execute(name, placed(command));
  const results = join(out, 'results.txt');
  rmSync(results, { force: true });
  await execute(name, [...placed(PORTS[name].run), inputs, results, SCHEMA], SECONDS);
  const lines = readFileSync(results, 'utf8').trimEnd().split('\n');
  if (lines.length !== count) throw new Error(`${name} gave ${lines.length} results for ${count} inputs`);
  return lines;
}

console.log(`seed ${seed}, ${options.count} inputs of each kind, ports ${names.join(', ')}`);
mkdirSync(OUT, { recursive: true });
writeFileSync(SCHEMA, JSON.stringify(codec.SCHEMA));
const inputs = [canonical, codec, bindings, patterns, expressions, host, wire].flatMap(({ generate }) => generate(seed, Number(options.count)));
const file = join(OUT, 'inputs.txt');
writeFileSync(file, inputs.join('\n') + '\n');

const settled = await Promise.allSettled(names.map((name) => outcomes(name, file, inputs.length)));
const broken = settled.filter((s) => s.status === 'rejected');
if (broken.length > 0) {
  for (const { reason } of broken) console.error(reason.message);
  process.exit(2);
}
const byPort = Object.fromEntries(names.map((name, i) => [name, settled[i].value]));
const differences = compare(inputs, byPort, KNOWN);
const accepted = byPort[names[0]].filter((outcome) => outcome.startsWith('=')).length;
console.log(`${inputs.length} inputs, of which ${names[0]} accepts ${accepted}; ${differences.length} come out differently in some port`);
for (const { issue } of KNOWN) {
  console.log(`  runtime#${issue}: ${differences.filter((d) => d.issues.includes(issue)).length}`);
}
const unexplained = differences.filter((d) => d.unexplained);
if (unexplained.length > 0) {
  console.error(`\n${unexplained.length} of them have no issue. Repeat with --seed ${seed} --count ${options.count}.\n\n${report(differences)}`);
}
const everyDefault = process.argv.length === 2;
const fixed = everyDefault ? gone(differences, KNOWN) : [];
if (fixed.length > 0) {
  console.error(`\nNo difference shows ${fixed.map((issue) => `runtime#${issue}`).join(' or ')} any more: delete it from fuzz/known.mjs.`);
}
process.exit(unexplained.length + fixed.length === 0 ? 0 : 1);
