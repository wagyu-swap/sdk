// Fails when a published declaration file of @wagyu-swap/sdk names a wire-format field (`xmr1DepositAddress`,
// `hlFills`, `awaiting_hxmr`…). The public model must not expose the API's wire format: only adapt.ts knows it.
// Runs on the build output, so `pnpm check` calls it after `pnpm build`. Usage: node tools/public-surface.ts

import { readdirSync, readFileSync } from 'node:fs';

const WIRE_NAMES = /xmr1|Xmr|hlFills|awaiting_hxmr/g;
const dist = new URL('../packages/sdk/dist/', import.meta.url);

const declarations = readdirSync(dist).filter((file) => file.endsWith('.d.ts'));
if (declarations.length === 0) {
  console.error('packages/sdk/dist has no .d.ts files: run `pnpm build` first');
  process.exit(1);
}

const hits = declarations.flatMap((file) =>
  readFileSync(new URL(file, dist), 'utf8')
    .split('\n')
    .flatMap((line, index) =>
      line.match(WIRE_NAMES) ? [`packages/sdk/dist/${file}:${index + 1}: ${line.trim()}`] : [],
    ),
);
if (hits.length > 0) {
  console.error(`The published types name wire-format fields:\n${hits.join('\n')}`);
  process.exit(1);
}
console.log(`public surface: ${declarations.length} declaration files, no wire-format names`);
