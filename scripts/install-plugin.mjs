import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

// Upgrade existing ~/.gemini/config/plugins/token-tracker cleanly in place
const targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'token-tracker');

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

const serverBundle = path.join(projectRoot, 'dist', 'mcp', 'server.mjs');
const cliBundle = path.join(projectRoot, 'dist', 'cli', 'agy-tokens.mjs');
const uiBundle = path.join(projectRoot, 'dist', 'ui', 'index.html');

for (const file of [serverBundle, cliBundle, uiBundle]) {
  if (!fs.existsSync(file)) {
    console.error(`Build output missing: ${file}. Run "npm run build" first.`);
    process.exit(1);
  }
}

fs.mkdirSync(targetDir, { recursive: true });
copyRecursive(path.join(projectRoot, 'plugin'), targetDir);

const copyTargets = [
  [serverBundle, path.join(targetDir, 'dist', 'mcp', 'server.mjs')],
  [cliBundle, path.join(targetDir, 'dist', 'cli', 'agy-tokens.mjs')],
  [uiBundle, path.join(targetDir, 'dist', 'ui', 'index.html')],
];

for (const [src, dest] of copyTargets) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

const mcpConfig = {
  mcpServers: {
    'token-tracker': {
      command: 'node',
      args: ['${PLUGIN_ROOT}/dist/mcp/server.mjs', '--data-dir=${PLUGIN_DATA}'],
    },
  },
};

fs.writeFileSync(
  path.join(targetDir, 'mcp_config.json'),
  JSON.stringify(mcpConfig, null, 2) + '\n',
  'utf8',
);

console.log(`Installed self-contained Token Tracker v2 plugin to: ${targetDir}`);
