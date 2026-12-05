#!/usr/bin/env node
// Fails unless package.json, manifest.json, server.json and SERVER_VERSION all carry the same
// version (and the one given, when a release tag is checked).
import { readFileSync } from 'node:fs';
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const found = {
  'package.json': JSON.parse(read('package.json')).version,
  'manifest.json': JSON.parse(read('manifest.json')).version,
  'server.json': JSON.parse(read('server.json')).version,
  'server.json packages[0]': JSON.parse(read('server.json')).packages?.[0]?.version,
  'src/server.ts': /SERVER_VERSION = '([^']+)'/.exec(read('src/server.ts'))?.[1]
};
const expected = process.argv[2] || found['package.json'];
const wrong = Object.entries(found).filter(([, v]) => v !== expected);
if (wrong.length) {
  console.error(`Version ${expected} expected, but: ${wrong.map(([f, v]) => `${f} has ${v}`).join('; ')}`);
  process.exit(1);
}
console.log(`All version fields are ${expected}.`);

// The desktop bundle's tool list should name every tool the server registers.
const registered = new Set(
  ['read', 'write', 'files', 'business', 'operations', 'tasks', 'insights'].flatMap((f) =>
    [...read(`src/tools/${f}.ts`).matchAll(/registerTool\(\s*'(syteline_[a-z_]+)'/g)].map((m) => m[1])
  )
);
const listed = new Set(JSON.parse(read('manifest.json')).tools.map((t) => t.name));
const missing = [...registered].filter((t) => !listed.has(t));
const extra = [...listed].filter((t) => !registered.has(t));
if (missing.length || extra.length) {
  console.error(`manifest.json tools are out of date.${missing.length ? ` Missing: ${missing.join(', ')}.` : ''}${extra.length ? ` Not registered: ${extra.join(', ')}.` : ''}`);
  process.exit(1);
}
console.log(`manifest.json lists all ${registered.size} tools.`);
