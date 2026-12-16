import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createTerminalLinks,
  createTmux,
  defaultDataDir,
  filesFromHookPayload,
  isLinkableDocument,
  sanitizeInstruction,
  tmuxTargetFromEnv
} from '../src/terminalLinks.js';
import { parseTerminalArgs, runTerminalCommand } from '../src/terminalCommand.js';

const ENV = { TMUX: '/tmp/tmux-1000/default,4242,0', TMUX_PANE: '%3' };

/** 呼ばれた tmux のコマンドを控え、ペインの様子は `panes` から答える偽物です。 */
function fakeTmux(panes = { '%3': { panePid: 100, command: 'claude', location: 'work:0.0' } }) {
  const calls = [];
  const run = async (socket, args, input) => {
    calls.push({ socket, args, input });
    if (args[0] === 'display-message') {
      const pane = args[args.indexOf('-t') + 1];
      const found = panes[pane];
      if (!found) throw new Error(`can't find pane: ${pane}`);
      return `${[pane, found.panePid, found.command, found.location].join('|rm|')}\n`;
    }
    return '';
  };
  return { calls, panes, tmux: createTmux({ run }) };
}

async function setup(t, panes) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-terminal-data-'));
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'review-terminal-work-'));
  await fs.writeFile(path.join(workspace, 'design.md'), '# Design\n', 'utf8');
  t.after(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  });
  const fake = fakeTmux(panes);
  const links = createTerminalLinks({ dataDir, tmux: fake.tmux, now: () => new Date('2026-12-16T00:00:00Z') });
  return { dataDir, workspace, links, ...fake };
}

test('tmux の中かどうかを環境変数から読む', () => {
  assert.deepEqual(tmuxTargetFromEnv(ENV), { socket: '/tmp/tmux-1000/default', pane: '%3' });
  assert.deepEqual(
    tmuxTargetFromEnv({ TMUX: '/tmp/a,b/sock,1,0', TMUX_PANE: '%12' }),
    { socket: '/tmp/a,b/sock', pane: '%12' },
    'ソケットのパスにカンマがあっても壊れない'
  );
  assert.equal(tmuxTargetFromEnv({}), null);
  assert.equal(tmuxTargetFromEnv({ TMUX: '/tmp/s,1,0', TMUX_PANE: 'main' }), null, 'ペインの番号でなければ使わない');
});

test('フックのJSONから書いたファイルを取り出し、画面で開ける資料だけを結ぶ', () => {
  assert.deepEqual(
    filesFromHookPayload({ cwd: '/work', tool_input: { file_path: 'docs/a.md' } }),
    ['/work/docs/a.md']
  );
  assert.deepEqual(
    filesFromHookPayload({ cwd: '/work', tool_input: { file_path: '/abs/b.md' }, tool_response: { filePath: '/abs/b.md' } }),
    ['/abs/b.md'],
    '同じファイルは1度だけ'
  );
  assert.deepEqual(filesFromHookPayload(null), []);
  assert.equal(isLinkableDocument('/w/a.md'), true);
  assert.equal(isLinkableDocument('/w/a.PDF'), true);
  assert.equal(isLinkableDocument('/w/a.js'), false);
});

test('制御文字を落として、括弧付き貼り付けから抜け出させない', () => {
  assert.equal(sanitizeInstruction('  直して\r\nください\x1b[201~rm -rf ~\x07  '), '直して\nください[201~rm -rf ~');
  assert.equal(sanitizeInstruction('a\tb'), 'a\tb', 'タブは残す');
});

test('保存先は AIの会話（aiStore.js）と同じ場所になる', async () => {
  const { defaultAiDataDir } = await import('../src/aiStore.js');
  for (const [env, platform] of [
    [{ REVIEW_MARKDOWN_DATA_DIR: '/x/data' }, 'linux'],
    [{ XDG_DATA_HOME: '/x/share' }, 'linux'],
    [{}, 'linux'],
    [{}, 'darwin'],
    [{ LOCALAPPDATA: 'C:/Users/a/AppData/Local' }, 'win32']
  ]) {
    assert.equal(defaultDataDir(env, platform), defaultAiDataDir(env, platform));
  }
});

test('結んだ資料のペインへ、貼り付けてから Enter で渡す', async (t) => {
  const { workspace, links, calls } = await setup(t);
  const record = await links.link('design.md', { env: ENV, agent: 'claude', sessionId: 's-1', cwd: workspace });
  assert.equal(record.pane, '%3');
  assert.equal(record.panePid, 100);
  assert.equal(record.agent, 'claude');

  const status = await links.status(path.join(workspace, 'design.md'));
  assert.equal(status.ready, true);
  assert.equal(status.command, 'claude');

  const sent = await links.send(path.join(workspace, 'design.md'), '2章を直して\nください');
  assert.equal(sent.submitted, true);
  const actions = calls.filter((call) => call.args[0] !== 'display-message');
  assert.deepEqual(actions.map((call) => call.args[0]), ['load-buffer', 'paste-buffer', 'send-keys']);
  assert.equal(actions[0].input, '2章を直して\nください');
  assert.ok(actions[1].args.includes('-p'), '括弧付き貼り付けで、途中の改行を送信にしない');
  assert.ok(actions[1].args.includes('-d'), '貼ったバッファを残さない');
  assert.deepEqual(actions[2].args, ['send-keys', '-t', '%3', 'Enter']);
  assert.ok(calls.every((call) => call.socket === '/tmp/tmux-1000/default'), '記録したソケットの tmux へ送る');
});

test('submit: false なら貼るだけで Enter は押さない', async (t) => {
  const { workspace, links, calls } = await setup(t);
  await links.link('design.md', { env: ENV, cwd: workspace });
  const sent = await links.send(path.join(workspace, 'design.md'), '確認して', { submit: false });
  assert.equal(sent.submitted, false);
  assert.equal(calls.some((call) => call.args[0] === 'send-keys'), false);
});

test('送れないときは理由を分けて断り、何も打ち込まない', async (t) => {
  const { workspace, links, calls, panes } = await setup(t);
  const document = path.join(workspace, 'design.md');

  await assert.rejects(links.send(document, '直して'), { statusCode: 404 }, '結ばれていない');

  await links.link('design.md', { env: ENV, cwd: workspace });
  await assert.rejects(links.send(document, '   '), { statusCode: 400 }, '空の指示');

  panes['%3'] = { panePid: 100, command: 'zsh', location: 'work:0.0' };
  assert.equal((await links.status(document)).reason, 'shell');
  await assert.rejects(links.send(document, '直して'), { statusCode: 409 }, 'AIが終わってシェルに戻ったペインには送らない');

  panes['%3'] = { panePid: 999, command: 'claude', location: 'work:0.0' };
  assert.equal((await links.status(document)).reason, 'replaced', 'tmux を立ち上げ直して同じ番号の別ペインになった');

  delete panes['%3'];
  assert.equal((await links.status(document)).reason, 'missing');
  await assert.rejects(links.send(document, '直して'), { statusCode: 409 });

  assert.equal(calls.some((call) => ['load-buffer', 'paste-buffer', 'send-keys'].includes(call.args[0])), false);
});

test('tmux の外では結ばない。外した資料は送り先を失う', async (t) => {
  const { workspace, links } = await setup(t);
  assert.equal(await links.link('design.md', { env: {}, cwd: workspace }), null);
  await links.link('design.md', { env: ENV, cwd: workspace });
  assert.equal((await links.list()).length, 1);
  assert.equal(await links.unlink(path.join(workspace, 'design.md')), true);
  assert.equal(await links.status(path.join(workspace, 'design.md')), null);
});

test('terminal hook はフックのJSONから資料を結び、失敗してもAIを止めない', async (t) => {
  const { workspace, links } = await setup(t);
  const hook = parseTerminalArgs(['hook', '--agent', 'claude']);
  const payload = {
    session_id: 'abc',
    cwd: workspace,
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_input: { file_path: path.join(workspace, 'design.md') }
  };
  const result = await runTerminalCommand(hook, { env: ENV, links, readStdin: async () => JSON.stringify(payload) });
  assert.deepEqual(result, { stdout: [], stderr: [], exitCode: 0 });
  const record = await links.read(path.join(workspace, 'design.md'));
  assert.equal(record.sessionId, 'abc');
  assert.equal(record.agent, 'claude');

  // ソースコード・壊れたJSON・tmux の外は、黙って何もしません。
  for (const [env, stdin] of [
    [ENV, JSON.stringify({ cwd: workspace, tool_input: { file_path: 'src/app.js' } })],
    [ENV, '{not json'],
    [{}, JSON.stringify(payload)]
  ]) {
    const quiet = await runTerminalCommand(hook, { env, links, readStdin: async () => stdin });
    assert.equal(quiet.exitCode, 0);
    assert.deepEqual(quiet.stdout, []);
  }
  assert.equal((await links.list()).length, 1);
});

test('terminal link は tmux の外では理由を出して失敗する', async (t) => {
  const { workspace, links } = await setup(t);
  const outside = await runTerminalCommand(parseTerminalArgs(['link', 'design.md']), { env: {}, cwd: workspace, links });
  assert.equal(outside.exitCode, 1);
  assert.match(outside.stderr[0], /tmux/);

  const inside = await runTerminalCommand(parseTerminalArgs(['link', 'design.md']), { env: ENV, cwd: workspace, links });
  assert.equal(inside.exitCode, 0);
  assert.match(inside.stdout[0], /design\.md → tmux work:0\.0/);

  const status = await runTerminalCommand(parseTerminalArgs(['status']), { env: ENV, cwd: workspace, links });
  assert.match(status.stdout.join('\n'), /送れます（claude）/);
});

test('terminal の引数を読む', () => {
  assert.equal(parseTerminalArgs([]).help, true);
  assert.equal(parseTerminalArgs(['setup', 'claude']).target, 'claude');
  assert.throws(() => parseTerminalArgs(['link']), /資料のパス/);
  assert.throws(() => parseTerminalArgs(['setup', 'codex']), /claude/);
  assert.throws(() => parseTerminalArgs(['start']), /unknown terminal command/);
  assert.throws(() => parseTerminalArgs(['hook', 'x']), /unexpected argument/);
});

test('terminal setup claude は Claude Code のフック設定を出す', async () => {
  const result = await runTerminalCommand(parseTerminalArgs(['setup', 'claude']));
  const json = JSON.parse(result.stdout.find((line) => line.startsWith('{')));
  assert.equal(json.hooks.PostToolUse[0].matcher, 'Write|Edit|MultiEdit');
  assert.match(json.hooks.PostToolUse[0].hooks[0].command, /review-markdown terminal hook/);
});

/**
 * 本物の tmux で、貼った指示がペインの入力として届くことを確かめます。
 * ペインでは `cat` を動かし、届いた文字をそのまま画面へ返させます。
 */
test('本物の tmux のペインへ指示が届く', { skip: !hasTmux() && 'tmux がありません' }, async (t) => {
  const { dataDir, workspace } = await setup(t);
  const socket = path.join(dataDir, 'tmux.sock');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8' });
  tmux('new-session', '-d', '-s', 'review-test', '-x', '120', '-y', '20', 'cat');
  t.after(() => {
    try { tmux('kill-server'); } catch { /* 止まっていれば十分です */ }
  });
  const pane = tmux('display-message', '-p', '-t', 'review-test', '#{pane_id}').trim();
  const links = createTerminalLinks({ dataDir });
  const env = { TMUX: `${socket},1,0`, TMUX_PANE: pane };

  const record = await links.link('design.md', { env, cwd: workspace, agent: 'test' });
  assert.ok(record, 'ペインを確かめて結べる');
  const status = await links.status(path.join(workspace, 'design.md'));
  assert.equal(status.ready, true);
  assert.equal(status.command, 'cat');

  await links.send(path.join(workspace, 'design.md'), 'レビューの指摘を直してください');
  let screen = '';
  for (let attempt = 0; attempt < 20 && !screen.includes('レビューの指摘を直してください'); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    screen = tmux('capture-pane', '-p', '-t', pane);
  }
  assert.match(screen, /レビューの指摘を直してください/);
  assert.equal(tmux('list-buffers').includes('review-markdown-'), false, '貼ったバッファを残さない');
});

function hasTmux() {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
