import fs from 'node:fs';
import path from 'node:path';
import { SourceTextModule, SyntheticModule } from 'node:vm';

const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..'));
const modules = new Map();
const consumers = new Set(['github-watcher.mjs: reviewThreadChanges']);
const symbol = (file, name) => path.relative(root, file) + ': ' + name;

function recordImports(file, source) {
  const use = (specifier, name) => consumers.add(symbol(path.resolve(path.dirname(file), specifier), name));
  const named = (specifier, list) => {
    for (const item of list.split(',')) {
      const [name] = item.trim().split(/\s+as\s+|\s*:\s*/);
      if (name) use(specifier, name);
    }
  };
  const namespace = (specifier, local) => {
    for (const [, name] of source.matchAll(new RegExp(`\\b${local}\\??\\.(\\w+)`, 'g'))) use(specifier, name);
  };
  const declarations = /^\s*(?:import|export)\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\}|\*\s+as\s+(\w+))?\s*from\s*['"](\.[^'"]+)['"]/gm;
  for (const [, local, list, star, specifier] of source.matchAll(declarations)) {
    if (local) use(specifier, 'default');
    if (list) named(specifier, list);
    if (star) namespace(specifier, star);
  }
  const dynamic = /^\s*(?:const|let)\s+(?:\{([^}]*)\}|(\w+))\s*=[^;\n]*?await import\(\s*(?:new URL\()?['"](\.[^'"]+)['"]/gm;
  for (const [, list, local, specifier] of source.matchAll(dynamic)) {
    if (list) named(specifier, list);
    if (local) namespace(specifier, local);
  }
}

function read(file) {
  if (!modules.has(file)) {
    const source = fs.readFileSync(file, 'utf8');
    modules.set(file, new SourceTextModule(source, { identifier: file }));
    recordImports(file, source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''));
  }
  return modules.get(file);
}

async function resolve(specifier, parent) {
  if (specifier.startsWith('node:')) {
    if (!modules.has(specifier)) modules.set(specifier, new SyntheticModule(Object.keys(await import(specifier)), () => {}));
    return modules.get(specifier);
  }
  return read(path.resolve(path.dirname(parent.identifier), specifier));
}

const files = [];
for (const folder of [root, path.join(root, 'test'), path.join(root, 'scripts')]) {
  if (!fs.existsSync(folder)) continue;
  for (const file of fs.readdirSync(folder).sort()) if (file.endsWith('.mjs')) files.push(path.join(folder, file));
}
for (const file of files) {
  const module = read(file);
  if (module.status === 'unlinked') await module.link(resolve);
}
for (const file of files) {
  for (const name of Object.getOwnPropertyNames(read(file).namespace)) {
    if (!consumers.has(symbol(file, name))) {
      console.error(symbol(file, name));
      process.exitCode = 1;
    }
  }
}
