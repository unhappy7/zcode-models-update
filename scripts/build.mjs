import { build } from 'esbuild';
import { readFile, writeFile, mkdir, readdir, copyFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = join(root, 'plugins/gateway-model-refresh');
const dist = join(plugin, 'dist');
await mkdir(dist, { recursive: true });
await build({
  entryPoints: [join(root, 'src/server.mjs')], outfile: join(dist, 'server.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22',
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  legalComments: 'inline',
});
const ui = await build({
  entryPoints: [join(root, 'src/panel.mjs')], bundle: true, platform: 'browser',
  format: 'esm', target: 'es2022', minify: true, write: false, legalComments: 'inline',
});
const template = await readFile(join(root, 'src/panel.html'), 'utf8');
const html = template.replace('/* APP_SCRIPT */', () => ui.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
if (html.includes('/* APP_SCRIPT */')) throw new Error('UI script not inserted.');
await writeFile(join(dist, 'panel.html'), html);

const licenses = join(plugin, 'licenses');
await mkdir(licenses, { recursive: true });
const seen = new Set();
async function collect(packageDir) {
  const pkg = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
  if (seen.has(pkg.name)) return;
  seen.add(pkg.name);
  for (const file of await readdir(packageDir)) {
    if (/^(license|notice|copying)(\.|$)/i.test(file)) {
      await copyFile(join(packageDir, file), join(licenses, `${pkg.name.replaceAll('/', '__')}-${file}`));
    }
  }
  for (const dependency of Object.keys(pkg.dependencies ?? {})) {
    const path = join(root, 'node_modules', dependency);
    await collect(path);
  }
}
await collect(join(root, 'node_modules/@modelcontextprotocol/server'));
await collect(join(root, 'node_modules/@modelcontextprotocol/ext-apps'));
console.log(JSON.stringify({ plugin: relative(root, plugin), server: 'dist/server.mjs', panelBytes: Buffer.byteLength(html), licenses: seen.size }));
