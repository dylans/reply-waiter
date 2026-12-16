import fs from 'node:fs';
import path from 'node:path';
import { eventKinds, installGroups, presets, profileWatchers, providers } from '../presets.mjs';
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

function installTable() {
  const rows = ['| Provider | What wakes a session | Claude Code | Codex |', '| --- | --- | --- | --- |'];
  for (const [name, { watcher, services, wakes }] of Object.entries(providers)) {
    const codex = !watcher ? 'Yes' : services ? 'Replies, opt in for watcher' : 'Opt in';
    rows.push('| `' + name + '` | ' + wakes + ' | Yes | ' + codex + ' |');
  }
  rows.push('', '| Install option | Providers |', '| --- | --- |');
  const add = (option, names) => rows.push('| `' + option + '` | ' + names.map(name => '`' + name + '`').join(', ') + ' |');
  for (const [name, names] of Object.entries(installGroups)) add('--only ' + name, names);
  for (const name of Object.keys(presets)) add('--profile ' + name, profileWatchers(name));
  return rows.join('\n');
}

function roleTable() {
  const names = Object.keys(presets);
  const row = cells => '| ' + cells.join(' | ') + ' |';
  return [
    row(['Event', ...names.map(name => name[0].toUpperCase() + name.slice(1))]),
    row(['---', ...names.map(() => '---')]),
    ...Object.entries(eventKinds).map(([kind, label]) => row([label + ' (`' + kind + '`)', ...names.map(name => presets[name][kind])])),
  ].join('\n');
}

function updateReadme(name, tables) {
  let text = fs.readFileSync(path.join(root, name), 'utf8');
  for (const [key, contents] of Object.entries(tables)) {
    const start = '<!-- ' + key + ' -->';
    const end = '<!-- /' + key + ' -->';
    const [before, rest] = text.split(start);
    const [, after] = rest?.split(end) ?? [];
    if (after === undefined || text.split(start).length !== 2 || text.split(end).length !== 2) throw new Error(`Expected one ${key} table in ${name}`);
    text = [before + start, contents, end + after].join('\n');
  }
  output(name, text);
}

const install = installTable();
updateReadme('README.md', { 'watcher-settings': table(), 'install-options': install, 'role-presets': roleTable() });
updateReadme('../../README.md', { 'install-options': install });
for (const host of Object.keys(hosts)) output(host + '.example.json', json(values(host, true)) + '\n');
const modules = Object.keys(hosts).map(host => `export const ${host}Defaults = ${json(values(host))};`);
const projectDefaults = Object.fromEntries(Object.entries(schema.projects.fields).map(([name, field]) => [name, field.default]));
modules.push(`export const gitlabProjectDefaults = ${json(projectDefaults)};`);
output('watcher-defaults.mjs', modules.join('\n\n') + '\n');
