import { readFile, readdir, stat, realpath } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = join(root, 'plugins/gateway-model-refresh');
const manifest = JSON.parse(await readFile(join(plugin, '.zcode-plugin/plugin.json'), 'utf8'));
const sourcePackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'gateway-model-refresh');
assert.equal(manifest.version, sourcePackage.version);
assert.equal(manifest.ui.surfaces[0].server, 'gateway-refresh');
assert.equal(manifest.ui.surfaces[0].resourceUri, 'ui://gateway-model-refresh/panel.html');
for (const resource of ['dist/server.mjs', 'dist/panel.html', 'skills/gateway-model-refresh/SKILL.md']) {
  const actual = await realpath(join(plugin, resource));
  const rel = relative(plugin, actual);
  assert.ok(!rel.startsWith('..') && !isAbsolute(rel), `Escaping resource: ${resource}`);
}
const panel = await readFile(join(plugin, 'dist/panel.html'), 'utf8');
assert.ok(Buffer.byteLength(panel) < 4 * 1024 * 1024);
assert.ok(!panel.includes('/* APP_SCRIPT */'));
assert.ok(!/src=["']https?:/.test(panel));
const marketplace = JSON.parse(await readFile(join(root, 'plugins/marketplace.json'), 'utf8'));
const entry = marketplace.plugins.find(x => x.name === manifest.name);
assert.ok(entry);
assert.equal(entry.version, manifest.version);
assert.equal(resolve(root, 'plugins', entry.source), plugin);
const files = [];
for (const directory of ['src', 'scripts', 'tests']) {
  for (const file of await readdir(join(root, directory))) {
    if (file.endsWith('.mjs')) files.push(join(root, directory, file));
  }
}
files.push(join(plugin, 'dist/server.mjs'));
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', env: process.env });
  assert.equal(result.status, 0, result.stderr);
}
console.log(JSON.stringify({ syntaxChecked: files.length, manifest: manifest.name, version: manifest.version, marketplace: marketplace.name, serverBytes: (await stat(join(plugin, 'dist/server.mjs'))).size, panelBytes: Buffer.byteLength(panel) }));
