// Type-checks the code blocks of the documentation agents copy: every ```ts block against the built package (through
// its `exports`, as an installed copy resolves them), and every ```python block with the Python package's own mypy
// setup through uv (without uv the Python blocks are skipped, except in CI, where that fails). A block is a fragment:
// the names it uses without defining them (`wagyu`, `order`…) come from a typed prelude. Runs on the build output, so
// `pnpm check` calls it after `pnpm build`. Usage: node tools/docs-snippets.ts

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname;
const DOCS = ['README.md', 'packages/sdk/README.md', 'python/README.md', 'llms.txt', 'skills/wagyu-swap-api/SKILL.md'];

/** The names TypeScript blocks use without defining them. A block's own import or declaration shadows them. */
const TS_PRELUDE = `type Sdk = typeof import('@wagyu-swap/sdk');
declare const Wagyu: Sdk['Wagyu'];
declare const CHAINS: Sdk['CHAINS'];
declare const parseUnits: Sdk['parseUnits'], formatUnits: Sdk['formatUnits'], transactionUrl: Sdk['transactionUrl'];
declare const isAddressForChain: Sdk['isAddressForChain'];
declare const sameAddress: Sdk['sameAddress'], normalizeAddress: Sdk['normalizeAddress'];
declare const addressExposure: Sdk['addressExposure'];
declare const wagyu: import('@wagyu-swap/sdk').Wagyu;
declare const order: import('@wagyu-swap/sdk').CreatedOrder;
declare const quote: import('@wagyu-swap/sdk').Quote;
declare const request: import('@wagyu-swap/sdk').SwapCreateRequest;
declare const signal: AbortSignal;
declare const address: string, input: string, pasted: string, refundAddress: string, hash: string;
declare const a: string, b: string, senderAddress: string, moneroAddress: string, userMoneroAddress: string;
declare function askCustomer(field: { chainId: number; prefill: string | null }): Promise<string>;
declare function getCheckToken(): Promise<string>;
declare function showMinimum(usd: number | undefined): void;
declare function showNoRoute(): void;
declare function showPaused(message: string): void;
`;

const PY_IMPORTS = 'from collections.abc import Callable\nfrom wagyu_sdk import *\nfrom wagyu_sdk.types import *\n';
/** The names Python blocks use without defining them, declared only in a block that does not bind them itself. */
const PY_PRELUDE: ReadonlyArray<readonly [name: string, type: string]> = [
  ['wagyu', 'Wagyu'],
  ['order', 'CreatedSwapOrder'],
  ['order_id', 'str'],
  ['session_id', 'str'],
  ['monero_address', 'str'],
  ['user_monero_address', 'str'],
  ['tx_hash', 'str'],
  ['MY_HL_ADDRESS', 'str'],
  ['MY_MONERO_ADDRESS', 'str'],
  ['ask_customer', 'Callable[..., str]'],
  ['get_check_token', 'Callable[[], str]'],
];

interface Block {
  /** Where the block is, as `file:line`. */
  readonly at: string;
  readonly source: string;
}

function blocks(language: string): Block[] {
  const fence = new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, 'gm');
  return DOCS.flatMap((doc) => {
    const text = readFileSync(join(root, doc), 'utf8');
    return [...text.matchAll(fence)].map((match) => ({
      at: `${doc}:${text.slice(0, match.index).split('\n').length}`,
      source: match[1] ?? '',
    }));
  });
}

/** A file name that says where its block is, so a diagnostic points back to the doc. */
function fileName(block: Block, extension: string): string {
  return `${block.at.replace(/\W+/g, '_')}.${extension}`;
}

function checkTypeScript(): boolean {
  const found = blocks('ts');
  // Inside packages/sdk, so `@wagyu-swap/sdk` resolves to the build through the package's own `exports`, and `effect`
  // to its dev dependency.
  const dir = join(root, 'packages/sdk/.docs-snippets');
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(dir, 'prelude.d.ts'), TS_PRELUDE);
    for (const block of found) writeFileSync(join(dir, fileName(block, 'ts')), block.source);
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        extends: '../tsconfig.json',
        compilerOptions: { moduleDetection: 'force', isolatedDeclarations: false, declaration: false },
        include: ['*.ts'],
      }),
    );
    const result = spawnSync(join(root, 'node_modules/.bin/tsc'), ['-p', join(dir, 'tsconfig.json')], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      console.error(`TypeScript blocks in the docs do not compile:\n${result.stdout}${result.stderr}`);
      return false;
    }
    console.log(`docs snippets: ${found.length} TypeScript blocks compile`);
    return true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkPython(): boolean {
  if (spawnSync('uv', ['--version']).status !== 0) {
    const { CI } = process.env;
    if (CI) {
      console.error('docs snippets: uv is not installed, so the Python blocks cannot be checked');
      return false;
    }
    console.log('docs snippets: uv is not installed, so the Python blocks were not checked');
    return true;
  }
  const found = blocks('python');
  const dir = mkdtempSync(join(tmpdir(), 'wagyu-docs-'));
  try {
    for (const block of found) {
      const declared = PY_PRELUDE.filter(
        ([name]) => !new RegExp(`^\\s*${name}\\s*=|\\b(as|for|def) ${name}\\b`, 'm').test(block.source),
      ).map(([name, type]) => `${name}: ${type}\n`);
      writeFileSync(join(dir, fileName(block, 'py')), [PY_IMPORTS, ...declared, block.source].join(''));
    }
    const python = join(root, 'python');
    const mypy = ['--config-file', join(python, 'pyproject.toml'), '--no-incremental', '.'];
    // From the blocks' directory, so a diagnostic names the block's file and not a temporary path.
    const result = spawnSync('uv', ['run', '--project', python, '--locked', 'mypy', ...mypy], {
      cwd: dir,
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      console.error(`Python blocks in the docs do not type-check:\n${result.stdout}${result.stderr}`);
      return false;
    }
    console.log(`docs snippets: ${found.length} Python blocks type-check`);
    return true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Both run, so one failure does not hide the other.
const typescript = checkTypeScript();
const python = checkPython();
if (!(typescript && python)) process.exit(1);
