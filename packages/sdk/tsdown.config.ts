import { defineConfig } from 'tsdown';

export default defineConfig({
  // effect.ts is a separate entry: only it imports `effect`, an optional peer dependency.
  entry: ['src/index.ts', 'src/effect.ts'],
  format: 'esm',
  // Web APIs only (fetch, AbortSignal, URL): the same build runs on Node, Bun, Deno, browsers and edge runtimes.
  platform: 'neutral',
  target: 'es2023',
  // Declarations come from oxc's isolated declarations (tsconfig `isolatedDeclarations`): no type checker needed.
  // The package ships the compiled code and its declarations only; the sources and their maps stay in the repository.
  dts: true,
  sourcemap: false,
  // The code both entry points share, under a stable name: editors open dist/shared.d.ts on "Go to definition".
  hash: false,
  outputOptions: { chunkFileNames: 'shared.js' },
  clean: true,
  // The published package's checks, on every build: publint (strict) and arethetypeswrong (ESM only).
  publint: { strict: true },
  attw: { profile: 'esm-only', level: 'error' },
});
