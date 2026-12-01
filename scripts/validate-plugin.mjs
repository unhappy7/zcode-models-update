import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const plugin = resolve(fileURLToPath(new URL('../plugins/gateway-model-refresh', import.meta.url)));

function findCli() {
  if (process.env.ZCODE_CLI) return process.env.ZCODE_CLI;
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    for (const name of ['zcode', 'zcode.cmd']) {
      const candidate = join(directory, name);
      try { accessSync(candidate, constants.X_OK); return candidate; }
      catch { /* keep looking */ }
    }
  }
  return undefined;
}

const cli = findCli();
if (!cli) {
  console.error('ZCode CLI not found. Set ZCODE_CLI to the ZCode executable (or its zcode.cjs entry) and rerun.');
  process.exit(1);
}

const nodeEntry = /\.[cm]?js$/u.test(cli);
const args = [...(nodeEntry ? [cli] : []), 'plugins', 'validate', plugin];
const result = spawnSync(nodeEntry ? process.execPath : cli, args, { stdio: 'inherit', shell: false, env: process.env });
process.exit(result.status ?? 1);
