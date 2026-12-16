import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../src/server.js';
import { createTerminalLinks, createTmux } from '../src/terminalLinks.js';

const ENV = { TMUX: '/tmp/tmux-1000/default,4242,0', TMUX_PANE: '%3' };

async function startServer(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-terminal-routes-'));
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-terminal-routes-data-'));
  await fs.mkdir(path.join(root, 'docs'));
  await fs.writeFile(path.join(root, 'docs', 'design.md'), '# Design\n\nRun the program.\n', 'utf8');
  const panes = { '%3': { panePid: 100, command: 'claude', location: 'work:0.0' } };
  const calls = [];
  const tmux = createTmux({
    async run(socket, args, input) {
      calls.push({ args, input });
      if (args[0] !== 'display-message') return '';
      const pane = args[args.indexOf('-t') + 1];
      if (!panes[pane]) throw new Error('no pane');
      const found = panes[pane];
      return `${[pane, found.panePid, found.command, found.location].join('|rm|')}\n`;
    }
  });
  const terminalLinks = createTerminalLinks({ dataDir, tmux });
  const aiService = { async status() { return { available: true, provider: 'codex' }; }, close() {} };
  const { app } = createServer(root, { aiService, aiToken: 'terminal-token', terminalLinks });
  const server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  return { root, panes, calls, terminalLinks, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const headers = { 'Content-Type': 'application/json', 'X-Review-Markdown-Token': 'terminal-token' };

test('ターミナルの窓口は起動ごとのトークンが無いと答えない', async (t) => {
  const { baseUrl } = await startServer(t);
  const read = await fetch(`${baseUrl}/api/terminal?path=docs/design.md`);
  assert.equal(read.status, 403);
  const send = await fetch(`${baseUrl}/api/terminal/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'docs/design.md', text: 'rm -rf ~' })
  });
  assert.equal(send.status, 403, '別のページから端末へ打ち込ませない');
  const crossOrigin = await fetch(`${baseUrl}/api/terminal/send`, {
    method: 'POST',
    headers: { ...headers, Origin: 'http://evil.example' },
    body: JSON.stringify({ path: 'docs/design.md', text: 'x' })
  });
  assert.equal(crossOrigin.status, 403);
});

test('結ばれていない資料は link: null で、送ろうとすると 404', async (t) => {
  const { baseUrl } = await startServer(t);
  const read = await fetch(`${baseUrl}/api/terminal?path=docs/design.md`, { headers }).then((r) => r.json());
  assert.equal(read.link, null);
  const send = await fetch(`${baseUrl}/api/terminal/send`, {
    method: 'POST', headers, body: JSON.stringify({ path: 'docs/design.md', text: '直して' })
  });
  assert.equal(send.status, 404);
});

test('結んだ資料の画面から、AIが動いている場所から見たパスで指示を渡せる', async (t) => {
  const { root, baseUrl, calls, terminalLinks, panes } = await startServer(t);
  await terminalLinks.link('docs/design.md', { env: ENV, agent: 'claude', cwd: root });

  const read = await fetch(`${baseUrl}/api/terminal?path=docs/design.md`, { headers }).then((r) => r.json());
  assert.equal(read.link.ready, true);
  assert.equal(read.link.agent, 'claude');
  assert.equal(read.link.location, 'work:0.0');
  assert.equal(read.link.documentForAgent, 'docs/design.md');
  assert.equal('socket' in read.link, false, '画面が使わない内訳は出さない');

  const sent = await fetch(`${baseUrl}/api/terminal/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ path: 'docs/design.md', text: '指摘に対応してください', attachReview: true })
  }).then((r) => r.json());
  assert.equal(sent.submitted, true);
  const pasted = calls.find((call) => call.args[0] === 'load-buffer').input;
  assert.match(pasted, /^指摘に対応してください\n\nレビューコメント: \.review\/docs\/design\.md\.review\.md$/);
  const exported = await fs.readFile(path.join(root, '.review', 'docs', 'design.md.review.md'), 'utf8');
  assert.ok(exported.length > 0, '添えたレビューMarkdownを書き出してから送る');

  panes['%3'].command = 'bash';
  const refused = await fetch(`${baseUrl}/api/terminal/send`, {
    method: 'POST', headers, body: JSON.stringify({ path: 'docs/design.md', text: 'ls' })
  });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /シェル/);

  const removed = await fetch(`${baseUrl}/api/terminal`, {
    method: 'DELETE', headers, body: JSON.stringify({ path: 'docs/design.md' })
  }).then((r) => r.json());
  assert.equal(removed.removed, true);
});

test('レビュー対象の外を指すパスは断る', async (t) => {
  const { baseUrl } = await startServer(t);
  const response = await fetch(`${baseUrl}/api/terminal?path=../etc/passwd`, { headers });
  assert.equal(response.status, 400);
});
