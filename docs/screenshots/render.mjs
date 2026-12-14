import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const cssWidth = 1040;
const scale = 1.5;

const basic = ['#1e1f22', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#dcdfe4', '#5c6370', '#ef7a85', '#a9d98a', '#f0d08a', '#7ec0f7', '#d891ec', '#6fcfda', '#ffffff'];
const cube = [0, 95, 135, 175, 215, 255];
const hex = (r, g, b) => '#' + [r, g, b].map(value => value.toString(16).padStart(2, '0')).join('');

function xterm(index) {
  if (index < 16) {
    return basic[index];
  }
  if (index < 232) {
    const offset = index - 16;
    return hex(cube[Math.floor(offset / 36)], cube[Math.floor(offset / 6) % 6], cube[offset % 6]);
  }
  const level = 8 + (index - 232) * 10;
  return hex(level, level, level);
}

const escapeHtml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const resetStyle = { fg: null, bg: null, bold: false, dim: false, italic: false, inverse: false, underline: false };

const simpleCodes = {
  1: { bold: true },
  2: { dim: true },
  3: { italic: true },
  4: { underline: true },
  7: { inverse: true },
  22: { bold: false, dim: false },
  23: { italic: false },
  24: { underline: false },
  27: { inverse: false },
  39: { fg: null },
  49: { bg: null },
};

function applySgr(style, params) {
  const codes = params.length ? params : [0];
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    if (code === 0) {
      Object.assign(style, resetStyle);
    } else if (simpleCodes[code]) {
      Object.assign(style, simpleCodes[code]);
    } else if (code >= 30 && code <= 37) {
      style.fg = basic[code - 30];
    } else if (code >= 90 && code <= 97) {
      style.fg = basic[code - 82];
    } else if (code >= 40 && code <= 47) {
      style.bg = basic[code - 40];
    } else if (code >= 100 && code <= 107) {
      style.bg = basic[code - 92];
    } else if (code === 38 || code === 48) {
      const key = code === 38 ? 'fg' : 'bg';
      if (codes[i + 1] === 5) {
        style[key] = xterm(codes[i + 2]);
        i += 2;
      } else if (codes[i + 1] === 2) {
        style[key] = hex(codes[i + 2], codes[i + 3], codes[i + 4]);
        i += 4;
      }
    }
  }
}

function spanFor(style, text) {
  if (!text) {
    return '';
  }
  const fg = style.inverse ? style.bg ?? basic[0] : style.fg;
  const bg = style.inverse ? style.fg ?? basic[7] : style.bg;
  const css = [
    fg && `color:${fg}`,
    bg && `background:${bg}`,
    style.bold && 'font-weight:700',
    style.dim && 'opacity:0.6',
    style.italic && 'font-style:italic',
    style.underline && 'text-decoration:underline',
  ].filter(Boolean);
  return css.length ? `<span style="${css.join(';')}">${escapeHtml(text)}</span>` : escapeHtml(text);
}

export function ansiToHtml(ansi) {
  const style = { ...resetStyle };
  let html = '';
  let last = 0;
  for (const match of ansi.matchAll(/\x1b\[([0-9;:]*)m/g)) {
    html += spanFor(style, ansi.slice(last, match.index));
    applySgr(style, match[1].split(/[;:]/).filter(part => part !== '').map(Number));
    last = match.index + match[0].length;
  }
  return html + spanFor(style, ansi.slice(last));
}

function terminalPage({ title, ansi }) {
  const body = ansiToHtml(ansi.replace(/\x1b\[[0-9;?]*[A-Za-ln-z]/g, '').replace(/\s+$/, ''));
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  html, body { margin: 0; background: transparent; }
  body { padding: 20px; width: ${cssWidth - 40}px; box-sizing: content-box; }
  .window { border-radius: 10px; overflow: hidden; background: ${basic[0]}; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35); border: 1px solid #3a3b3f; }
  .bar { position: relative; height: 32px; background: #2b2d31; border-bottom: 1px solid #3a3b3f; display: flex; align-items: center; padding: 0 14px; }
  .dot { width: 12px; height: 12px; border-radius: 50%; background: #55575d; margin-right: 8px; }
  .title { position: absolute; left: 0; right: 0; text-align: center; color: #a9abb0; font: 13px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; pointer-events: none; }
  pre { margin: 0; padding: 16px 18px 18px; color: ${basic[7]}; font: 13.5px/1.45 Menlo, "SF Mono", Consolas, "DejaVu Sans Mono", monospace; white-space: pre; overflow: hidden; }
</style></head>
<body><div class="window"><div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><div class="title">${escapeHtml(title)}</div></div><pre>${body}</pre></div>
<script>document.title = 'height:' + Math.ceil(document.documentElement.getBoundingClientRect().height);</script>
</body></html>`;
}

const chromeFlags = ['--headless', '--disable-gpu', '--hide-scrollbars', `--force-device-scale-factor=${scale}`, '--default-background-color=00000000'];

function capture(html, pngPath) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-shot-'));
  const htmlPath = path.join(workDir, 'page.html');
  fs.writeFileSync(htmlPath, html);
  const url = `file://${htmlPath}`;
  const dom = execFileSync(chrome, [...chromeFlags, `--window-size=${cssWidth},3000`, '--dump-dom', url], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const height = Number(/<title>height:(\d+)<\/title>/.exec(dom)?.[1]);
  if (!height) {
    throw new Error(`could not measure ${pngPath}`);
  }
  execFileSync(chrome, [...chromeFlags, `--window-size=${cssWidth},${height}`, `--screenshot=${pngPath}`, url], { stdio: 'ignore' });
  fs.rmSync(workDir, { recursive: true, force: true });
  return height;
}

const shots = [
  { capture: 'claude-code-idle.ansi', file: 'claude-code-idle.png', title: 'claude — ~/acme-web' },
  { capture: 'claude-code-wake.ansi', file: 'claude-code-wake.png', title: 'claude — ~/acme-web' },
];

for (const shot of shots) {
  const ansi = fs.readFileSync(path.join(here, 'captures', shot.capture), 'utf8');
  const height = capture(terminalPage({ title: shot.title, ansi }), path.join(here, shot.file));
  process.stdout.write(`${shot.file} ${cssWidth * scale}x${Math.round(height * scale)}\n`);
}
