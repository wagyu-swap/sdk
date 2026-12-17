// Writes the documentation sections several docs share, each from one source written in TypeScript spelling:
// tools/docs/<name>.md. In a .md file a section stands between `<!-- generated:<name> -->` and
// `<!-- /generated:<name> -->`; in llms.txt, plain text agents read, between its heading and the next heading, with no
// markers. python/README.md gets the Python spelling (TO_PYTHON), and SKILL.md a note naming the Python fields. Tables
// are re-aligned after each change. Also checks that each operation the raw-only table names is in openapi.json.
// With --check, writes nothing and fails when a doc differs, as `pnpm docs:check` runs it.
// Usage: node tools/docs-sync.ts [--check]

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname;
const check = process.argv.includes('--check');

/**
 * How python/README.md spells what the sections spell in TypeScript, applied in this order: a phrase comes before a
 * name it contains (`orders.list({ sessionId })` before `sessionId`).
 */
const TO_PYTHON: ReadonlyArray<readonly [typescript: string, python: string]> = [
  ['orders.list({ sessionId })', 'orders.list(session_id=...)'],
  ['swaps.tokens({ q })', 'swaps.tokens(q=...)'],
  ['aborted', 'cancelled'],
  ['`true`', '`True`'],
  ['`null`', 'None'],
  ['continueWithDeposit', 'continue_with_deposit'],
  ['sessionId', 'session_id'],
  ['outcomeUnknown', 'outcome_unknown'],
  ['createdOrder', 'created_order_id'],
  ['retryAfter', 'retry_after'],
  ['rateLimitResource', 'rate_limit_resource'],
  ['maxPayees', 'max_payees'],
  ['shortMessage', 'short_message'],
  ['toTokens', 'to_tokens'],
  ['requestId', 'request_id'],
];

/**
 * The Python fields the failures table names, for the note in SKILL.md, in its order (`createdOrder` is two fields in
 * Python). Each must be a field of the Python package's errors or model.
 */
const PYTHON_FIELDS: readonly (readonly string[])[] = [
  ['outcome_unknown'],
  ['created_order_id', 'created_session_id'],
  ['retry_after'],
  ['rate_limit_resource'],
  ['param'],
  ['max_payees'],
  ['to_tokens'],
  ['short_message'],
  ['request_id'],
];

interface Target {
  readonly file: string;
  readonly section: string;
  readonly python?: boolean;
  /** Followed by the note naming the Python fields. */
  readonly pythonNote?: boolean;
  /** In a plain-text file: the heading the section follows, without markers. */
  readonly heading?: string;
}

const TARGETS: readonly Target[] = [
  { file: 'packages/sdk/README.md', section: 'failures' },
  { file: 'packages/sdk/README.md', section: 'raw-only' },
  { file: 'python/README.md', section: 'failures', python: true },
  { file: 'python/README.md', section: 'raw-only', python: true },
  { file: 'skills/wagyu-swap-api/SKILL.md', section: 'failures', pythonNote: true },
  { file: 'llms.txt', section: 'failures', heading: '### When something fails' },
];

const read = (file: string) => readFileSync(join(root, file), 'utf8');

function toPython(text: string): string {
  // A bare identifier is replaced as a whole word, so a longer name that starts with it is left alone.
  return TO_PYTHON.reduce(
    (result, [typescript, python]) =>
      /^\w+$/.test(typescript)
        ? result.replace(new RegExp(`\\b${typescript}\\b`, 'g'), python)
        : result.replaceAll(typescript, python),
    text,
  );
}

/** Pads every Markdown table's cells to its widest cell in each column, as the docs lay them out. */
function alignTables(text: string): string {
  return text.replace(/(?:^\|.*\|\n)+/gm, (table) => {
    const rows = table
      .trimEnd()
      .split('\n')
      .map((row) =>
        row
          .slice(1, -1)
          .split('|')
          .map((cell) => cell.trim()),
      );
    const widths = rows[0]?.map((_, column) => Math.max(3, ...rows.map((row) => row[column]?.length ?? 0))) ?? [];
    return rows
      .map((row) => {
        const divider = row.every((cell) => /^-+$/.test(cell));
        const cells = widths.map((width, column) => (divider ? '-'.repeat(width) : (row[column] ?? '').padEnd(width)));
        return `| ${cells.join(' | ')} |\n`;
      })
      .join('');
  });
}

/** Words joined as a list: `a`, `b` and `c`. */
function list(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** Lines of at most 120 characters, broken at spaces. */
function wrap(text: string): string {
  const lines: string[] = [];
  for (const word of text.split(' ')) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= 120) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return `${lines.join('\n')}\n`;
}

function pythonNote(): string {
  const fields = PYTHON_FIELDS.map((group) => group.map((field) => `\`${field}\``).join(' and '));
  return wrap(`In Python the fields are ${list(fields)}; cancelling a call counts as aborting it.`);
}

function render(target: Target): string {
  const source = read(`tools/docs/${target.section}.md`);
  const text = alignTables(target.python ? toPython(source) : source);
  return target.pythonNote ? `${text}\n${pythonNote()}\n` : `${text}\n`;
}

/** The file with the section replaced, or an error when it has no single place for it. */
function place(text: string, target: Target, section: string): string {
  if (target.heading !== undefined) {
    const needle = `\n${target.heading}\n\n`;
    const start = text.indexOf(needle);
    if (start < 0 || text.includes(needle, start + needle.length)) {
      throw new Error(`${target.file}: needs exactly one "${target.heading}" heading`);
    }
    const from = start + needle.length;
    // The section ends at the next heading of the same depth or shallower, not at a deeper one or a `#` comment.
    const depth = /^#+/.exec(target.heading)?.[0].length ?? 6;
    const next = new RegExp(`\\n#{1,${depth}} `, 'g');
    next.lastIndex = from;
    const end = next.exec(text);
    if (!end) throw new Error(`${target.file}: no heading after "${target.heading}"`);
    return text.slice(0, from) + section + text.slice(end.index + 1);
  }
  const open = `<!-- generated:${target.section} -->\n`;
  const close = `<!-- /generated:${target.section} -->\n`;
  const [before, rest, ...more] = text.split(open);
  const [, after, ...extra] = (rest ?? '').split(close);
  if (rest === undefined || after === undefined || more.length > 0 || extra.length > 0) {
    throw new Error(`${target.file}: needs exactly one ${open.trim()} … ${close.trim()}`);
  }
  return `${before}${open}${section}${close}${after}`;
}

/** The problems with the sources themselves: an operation or a Python field that does not exist. */
function validate(): string[] {
  const spec = JSON.parse(read('openapi.json')) as { paths: Record<string, Record<string, { operationId?: string }>> };
  const operations = new Set(
    Object.values(spec.paths).flatMap((item) => Object.values(item).map((operation) => operation.operationId)),
  );
  const named = read('tools/docs/raw-only.md')
    .split('\n')
    .filter((row) => /^\| `/.test(row))
    .flatMap((row) => [...(row.split('|')[1] ?? '').matchAll(/`(\w+)`/g)].map((match) => match[1] ?? ''));
  const python = ['_errors.py', '_model.py'].map((file) => read(`python/src/wagyu_sdk/${file}`)).join('\n');
  return [
    ...named
      .filter((id) => !operations.has(id))
      .map((id) => `tools/docs/raw-only.md names ${id}, which openapi.json has no operation for`),
    ...PYTHON_FIELDS.flat()
      .filter((field) => !new RegExp(`^ +${field}: `, 'm').test(python))
      .map((field) => `docs-sync.ts: PYTHON_FIELDS names ${field}, which no Python error or model has`),
  ];
}

const problems = validate();
const docs = new Map<string, string>();
for (const target of TARGETS) {
  const text = docs.get(target.file) ?? read(target.file);
  docs.set(target.file, place(text, target, render(target)));
}
const stale = [...docs].filter(([file, text]) => text !== read(file)).map(([file]) => file);
if (check) {
  problems.push(...stale.map((file) => `${file} differs from tools/docs/: run pnpm docs:sync`));
} else {
  for (const file of stale) writeFileSync(join(root, file), docs.get(file) ?? '');
}
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(check ? `docs sync: ${TARGETS.length} sections match` : `docs sync: ${stale.length} files changed`);
