// npm run mobile:assets: what the phone app bundles from the web's own code into mobile/app/assets/: the same mermaid as
// the desktop, and the desktop's page code for HTML pages (scripts/mobile-page.ts, issue 754). The outputs are
// git-ignored; CI runs this before building the APK.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(path.join(root, 'web', 'package.json'));
const src = path.join(path.dirname(require.resolve('mermaid/package.json')), 'dist', 'mermaid.min.js');
const dest = path.join(root, 'mobile', 'app', 'assets', 'mermaid', 'mermaid.min.js');
fs.copyFileSync(src, dest);
console.log(`copied ${path.relative(root, src)} → ${path.relative(root, dest)}`);

const page = path.join(root, 'mobile', 'app', 'assets', 'page', 'page.js');
await build({ entryPoints: [path.join(root, 'scripts', 'mobile-page.ts')], outfile: page, bundle: true, minify: true, format: 'iife', target: 'chrome100', logLevel: 'warning' });
console.log(`built scripts/mobile-page.ts → ${path.relative(root, page)} (${fs.statSync(page).size} bytes)`);
