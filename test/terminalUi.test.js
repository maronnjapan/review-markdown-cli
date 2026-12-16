import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { renderMarkdown } from '../src/markdown.js';

/**
 * 「ターミナルへ指示」の画面です（`public/js/terminal.js`）。
 *
 * 結ばれていないときは結び方を、送れないときは理由を出し、送れるときだけ指示を渡します。
 * 端末へ文字を打ち込む画面なので、送れない状態で押せてしまわないことも守ります。
 */

const projectDir = path.resolve(fileURLToPath(import.meta.url), '..', '..');

const READY_LINK = {
  transport: 'tmux',
  agent: 'claude',
  location: 'work:0.0',
  command: 'claude',
  ready: true,
  reason: '',
  message: '',
  linkedAt: '2026-12-16T00:00:00.000Z',
  documentForAgent: 'docs/note.md'
};

test('結ばれていない資料では、結び方を案内する', async (t) => {
  const { document } = await startApp(t, { '/api/terminal': () => ({ link: null }) });
  await openToolPage(document, 'terminal');
  await waitFor(() => document.querySelector('#terminal-state').textContent === '未接続');
  assert.equal(document.querySelector('#terminal-setup').hidden, false);
  assert.equal(document.querySelector('#terminal-form').classList.contains('hidden'), true, '送る欄は出さない');
  assert.match(document.querySelector('#terminal-link-command').textContent, /review-markdown terminal link docs\/note\.md/);
  assert.equal(document.querySelector('#tool-page-label').textContent, 'ターミナルへ指示');
});

test('結んだターミナルへ、書いた指示を渡す', async (t) => {
  const requests = [];
  const { document } = await startApp(t, {
    '/api/terminal': () => ({ link: READY_LINK }),
    '/api/terminal/send': (_input, options) => {
      requests.push({ body: JSON.parse(options.body), token: options.headers['X-Review-Markdown-Token'] });
      return { link: READY_LINK, sentAt: '2026-12-16T00:00:01.000Z', submitted: true };
    }
  });
  await openToolPage(document, 'terminal');
  await waitFor(() => document.querySelector('#terminal-state').textContent === '送れます');
  assert.match(document.querySelector('#terminal-target').textContent, /tmux work:0\.0/);

  // 「コメントへの対応を頼む」は、資料をAIから見たパスで名指しし、コメントを添えます。
  document.querySelector('#terminal-template').click();
  assert.match(document.querySelector('#terminal-input').value, /^docs\/note\.md についたレビューコメント/);
  assert.equal(document.querySelector('#terminal-attach-review').checked, true);

  document.querySelector('#terminal-form').dispatchEvent(new document.defaultView.Event('submit'));
  await waitFor(() => requests.length === 1);
  assert.equal(requests[0].token, 'ui-ai-token', '起動ごとのトークンを付けて送る');
  assert.equal(requests[0].body.path, 'docs/note.md');
  assert.equal(requests[0].body.attachReview, true);
  assert.equal(requests[0].body.submit, true);
  await waitFor(() => document.querySelector('#terminal-input').value === '');
  assert.match(document.querySelector('#terminal-status').textContent, /渡しました/);
});

test('AIが終わったターミナルへは、押せる状態にしない', async (t) => {
  const { document } = await startApp(t, {
    '/api/terminal': () => ({
      link: { ...READY_LINK, ready: false, reason: 'shell', command: 'zsh', message: 'ターミナルのAIが終了して、シェルに戻っています' }
    })
  });
  await openToolPage(document, 'terminal');
  await waitFor(() => document.querySelector('#terminal-state').textContent === '送れません');
  assert.equal(document.querySelector('#terminal-send').disabled, true);
  assert.match(document.querySelector('#terminal-status').textContent, /シェルに戻っています/);
});

async function startApp(t, responses = {}, { comments = [] } = {}) {
  const markdown = '# 設計メモ\n\n本文です。\n';
  const [html, editableHtml] = await Promise.all([
    renderMarkdown(markdown),
    renderMarkdown(markdown, { editableBlocks: true })
  ]);
  const indexHtml = await fs.readFile(path.join(projectDir, 'public', 'index.html'), 'utf8');
  const dom = new JSDOM(indexHtml, { url: 'http://localhost/#/review/docs%2Fnote.md', pretendToBeVisual: true });
  const { window } = dom;

  installDomGlobals(window);
  for (const dialog of window.document.querySelectorAll('dialog')) {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
  }

  const handlers = {
    '/api/files': () => ({ files: ['docs/note.md'] }),
    '/api/file': () => ({
      path: 'docs/note.md',
      markdown,
      html,
      editableHtml,
      review: { targetFile: 'docs/note.md', comments },
      features: { manager: false, translation: false },
      reviewFile: '.review/docs/note.md.review.json'
    }),
    '/api/ai/status': () => ({ token: 'ui-ai-token', available: true, provider: 'codex', label: 'Codex' }),
    '/api/ai/conversations': () => ({ conversations: [] }),
    '/api/ai/review-skills': () => ({ skills: [] }),
    '/api/ai/reference-files': () => ({ files: [], total: 0 }),
    '/api/saved-contexts': () => ({ status: { configured: false, available: false, endpoint: null }, contexts: [] }),
    '/api/review': () => ({ saved: true }),
    // null を渡した口は、既定のまま使うという指定です（コメント付きで開くときなど）。
    ...Object.fromEntries(Object.entries(responses).filter(([, handler]) => handler))
  };

  globalThis.fetch = async (input, options = {}) => {
    const requested = String(input).split('?')[0];
    const handler = handlers[requested];
    if (!handler) throw new Error(`Unexpected fetch: ${input}`);
    const result = await handler(input, options);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  t.after(() => window.close());
  await import(`${pathToFileURL(path.join(projectDir, 'public', 'app.js')).href}?ui-test=${Date.now()}-${Math.random()}`);
  await waitFor(() => window.document.querySelector('#markdown-content h1'));
  return { document: window.document, window };
}

/** `test/reviewUiDom.test.js` と同じ並びです。画面側が素で触るものだけを渡します。 */
function installDomGlobals(window) {
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.Node = window.Node;
  globalThis.NodeFilter = window.NodeFilter;
  globalThis.InputEvent = window.InputEvent;
  globalThis.Event = window.Event;
  globalThis.CSS = window.CSS;
}

async function openToolPage(document, key) {
  const link = document.querySelector(`.side-pane-tools [data-tool-link="${key}"]`);
  assert.ok(link, `${key} の画面へのリンクが出ている`);
  assert.equal(link.classList.contains('hidden'), false, `${key} の画面へのリンクが押せる`);
  link.click();
  await waitFor(() => !document.querySelector('#tool-view').classList.contains('hidden'));
  return link;
}

async function waitFor(predicate, timeout = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for DOM state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
