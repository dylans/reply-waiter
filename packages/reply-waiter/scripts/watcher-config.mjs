import fs from 'node:fs';
import path from 'node:path';
import { schema } from './watcher-schema.mjs';

const root = path.resolve(import.meta.dirname, '..');
const hosts = { github: 'GitHub', gitlab: 'GitLab' };
const json = value => JSON.stringify(value, null, 2);
const entries = Object.entries(schema);
const forHost = (field, host) => ({ ...field, ...field.overrides?.[host] });

function values(host, example = false) {
  const result = {};
  for (const [key, descriptor] of entries) {
    if (!descriptor.hosts.includes(host)) continue;
    const field = forHost(descriptor, host);
    if (example && field.omit) continue;
    result[key] = example && Object.hasOwn(field, 'example') ? field.example : field.default;
  }
  return result;
}

function table() {
  const rows = ['| Setting | Type | Default | Hosts | Description |', '| --- | --- | --- | --- | --- |'];
  const fields = entries.flatMap(([key, field]) => [
    [key, field],
    ...Object.entries(field.fields ?? {}).map(([name, nested]) => [key + '[].' + name, { hosts: field.hosts, ...nested }]),
  ]);
  for (const [key, field] of fields) {
    const names = field.hosts.map(host => hosts[host]);
    const defaults = field.hosts.map(host => JSON.stringify(forHost(field, host).default));
    const display = new Set(defaults).size === 1 ? defaults[0] : defaults.map((value, i) => names[i] + ' ' + value).join(', ');
    rows.push(['', '`' + key + '`', field.type, field.label ?? display, names.join(', '), field.description, ''].join(' | ').trim());
  }
  return rows.join('\n');
}

const check = process.argv.includes('--check');
function output(name, contents) {
  const file = path.join(root, name);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === contents) return;
  if (!check) return fs.writeFileSync(file, contents);
  console.error(`Stale ${name}. Run node scripts/watcher-config.mjs in packages/reply-waiter.`);
  process.exitCode = 1;
}

const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const start = '<!-- watcher-settings -->';
const end = '<!-- /watcher-settings -->';
const [before, rest] = readme.split(start);
const [, after] = rest?.split(end) ?? [];
if (after === undefined || readme.split(start).length !== 2 || readme.split(end).length !== 2) throw new Error('Expected one watcher settings table');
output('README.md', [before + start, table(), end + after].join('\n'));
for (const host of Object.keys(hosts)) output(host + '.example.json', json(values(host, true)) + '\n');
const modules = Object.keys(hosts).map(host => `export const ${host}Defaults = ${json(values(host))};`);
const projectDefaults = Object.fromEntries(Object.entries(schema.projects.fields).map(([name, field]) => [name, field.default]));
modules.push(`export const gitlabProjectDefaults = ${json(projectDefaults)};`);
output('watcher-defaults.mjs', modules.join('\n\n') + '\n');
