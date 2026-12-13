import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: true,
};

await build({
  ...shared,
  entryPoints: [path.join(root, 'src', 'mcp', 'server.ts')],
  outfile: path.join(root, 'dist', 'mcp', 'server.mjs'),
  banner: {
    js: "import { createRequire as __ttCreateRequire } from 'node:module'; const require = __ttCreateRequire(import.meta.url);",
  },
});

await build({
  ...shared,
  entryPoints: [path.join(root, 'src', 'cli', 'index.ts')],
  outfile: path.join(root, 'dist', 'cli', 'agy-tokens.mjs'),
  banner: {
    js: '#!/usr/bin/env node',
  },
});

console.log('Bundled server.mjs and agy-tokens.mjs');
