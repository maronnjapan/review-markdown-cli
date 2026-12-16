import path from 'node:path';
import { splitFlag, takeValue } from './argv.js';
import {
  createTerminalLinks,
  filesFromHookPayload,
  isLinkableDocument,
  tmuxTargetFromEnv,
  unavailableMessage
} from './terminalLinks.js';

/**
 * `review-markdown terminal` — 資料と、それを書いたターミナル（tmux のペイン）を結びます。
 *
 * 結んでおくと、レビュー画面の「ターミナル」から、そのターミナルで動いているAIへ
 * 指示を渡せます（`src/terminalLinks.js`）。
 */

/** Claude Code の設定へ足すフック。`setup claude` が出すものです。 */
export const CLAUDE_HOOK_SETTINGS = {
  hooks: {
    PostToolUse: [
      {
        matcher: 'Write|Edit|MultiEdit',
        hooks: [{ type: 'command', command: 'review-markdown terminal hook --agent claude' }]
      }
    ]
  }
};

export const TERMINAL_USAGE = `Usage: review-markdown terminal <command> [options]

資料と、それを書いたターミナル（tmux のペイン）を結びます。結んだ資料をレビュー画面で
開くと、「ターミナル」の画面から、そのターミナルで動いているAIへ指示を渡せます。

Commands:
  link <file...>    いまいる tmux のペインへ資料を結ぶ
  unlink <file...>  結び付きを外す
  status [file...]  結び付きと、いま送れるかどうかを出す（省略すると全部）
  hook              AIのCLIのフックから呼ぶ。標準入力のJSONから書いたファイルを読み、結ぶ
  setup claude      Claude Code に足すフックの設定を出す

Options:
      --agent <name>  結んだAIの名前（画面に出すだけ。例: claude, codex）
  -h, --help          このヘルプを表示する

送る経路は tmux です。AIを tmux の中で動かしてください。
  tmux new -s work
  claude                                   # このペインで資料を書かせる

Claude Code なら、フックで書いた資料を自動で結べます。
  review-markdown terminal setup claude    # .claude/settings.json へ足す設定が出ます

フックの無いAIは、AI自身か自分で link を走らせます（AIを動かしているペインで）。
  review-markdown terminal link docs/design.md`;

const COMMANDS = new Set(['link', 'unlink', 'status', 'hook', 'setup']);

/** 引数を読むだけです。ファイルにも tmux にも触りません。 */
export function parseTerminalArgs(argv = []) {
  const parsed = { command: undefined, files: [], agent: '', target: undefined, help: false };
  const positionals = [];

  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inlineValue] = splitFlag(argv[index]);
    if (flag === '--help' || flag === '-h') {
      parsed.help = true;
      return parsed;
    }
    if (flag === '--agent') {
      const { value, nextIndex } = takeValue(argv, index, flag, inlineValue);
      index = nextIndex;
      parsed.agent = value;
    } else if (flag.startsWith('-')) {
      throw new Error(`unknown option: ${flag}`);
    } else {
      positionals.push(argv[index]);
    }
  }

  const [command, ...rest] = positionals;
  if (!command) {
    parsed.help = true;
    return parsed;
  }
  if (!COMMANDS.has(command)) {
    throw new Error(`unknown terminal command: ${command}（使えるコマンド: ${[...COMMANDS].join(', ')}）`);
  }
  parsed.command = command;
  if (command === 'setup') {
    if (rest[0] !== 'claude' || rest.length > 1) throw new Error('setup に渡せるのは claude だけです');
    parsed.target = 'claude';
  } else if (command === 'hook') {
    if (rest.length) throw new Error(`unexpected argument: ${rest[0]}`);
  } else {
    if ((command === 'link' || command === 'unlink') && !rest.length) {
      throw new Error(`${command} には資料のパスを渡してください`);
    }
    parsed.files = rest;
  }
  return parsed;
}

/**
 * @param {object} parsed `parseTerminalArgs` の結果。
 * @param {object} [io]
 * @param {Function} [io.readStdin] 標準入力をすべて読む（`hook` だけが使います）。
 * @returns {Promise<{stdout: string[], stderr: string[], exitCode: number}>}
 */
export async function runTerminalCommand(parsed, {
  env = process.env,
  cwd = process.cwd(),
  links = createTerminalLinks(),
  readStdin = readAllStdin
} = {}) {
  if (parsed.help) return done([TERMINAL_USAGE]);
  if (parsed.command === 'setup') return setupClaude();
  if (parsed.command === 'hook') return runHook(parsed, { env, links, readStdin });
  if (parsed.command === 'link') return runLink(parsed, { env, cwd, links });
  if (parsed.command === 'unlink') return runUnlink(parsed, { cwd, links });
  return runStatus(parsed, { cwd, links });
}

function setupClaude() {
  return done([
    'Claude Code の設定（プロジェクトなら .claude/settings.json、自分全体なら ~/.claude/settings.json）へ',
    '次の hooks を足してください。すでに hooks があるときは、PostToolUse の配列へ1件足します。',
    '',
    JSON.stringify(CLAUDE_HOOK_SETTINGS, null, 2),
    '',
    'review-markdown をグローバルに入れていないときは、command を',
    '"npx review-markdown terminal hook --agent claude" に置き換えてください。',
    'Claude Code を tmux の中で動かしていれば、書かせた資料がそのターミナルへ結ばれます。'
  ]);
}

/**
 * フックからの呼び出しです。AIの作業を止めないよう、何があっても終了コード 0 で、
 * 何も出さずに終わります（tmux の外、資料ではないファイル、読めないJSON）。
 */
async function runHook(parsed, { env, links, readStdin }) {
  try {
    if (!tmuxTargetFromEnv(env)) return done([]);
    const payload = JSON.parse(await readStdin() || '{}');
    const files = filesFromHookPayload(payload).filter(isLinkableDocument);
    for (const file of files) {
      await links.link(file, {
        env,
        agent: parsed.agent,
        sessionId: typeof payload.session_id === 'string' ? payload.session_id : '',
        cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd()
      });
    }
  } catch {
    // フックの失敗でAIの作業を邪魔しません。
  }
  return done([]);
}

async function runLink(parsed, { env, cwd, links }) {
  if (!tmuxTargetFromEnv(env)) {
    return fail(['Error: tmux の中で走らせてください（TMUX_PANE がありません）。'
      + '指示は tmux を通して渡すので、AIを動かしている tmux のペインで link します。']);
  }
  const stdout = [];
  for (const file of parsed.files) {
    const record = await links.link(file, { env, agent: parsed.agent, cwd });
    if (!record) return fail([`Error: tmux のペインを確かめられませんでした: ${file}`]);
    stdout.push(`${record.document} → tmux ${record.location || record.pane}`);
  }
  return done(stdout);
}

async function runUnlink(parsed, { cwd, links }) {
  const stdout = [];
  for (const file of parsed.files) {
    const removed = await links.unlink(path.resolve(cwd, file));
    stdout.push(removed ? `外しました: ${file}` : `結ばれていません: ${file}`);
  }
  return done(stdout);
}

async function runStatus(parsed, { cwd, links }) {
  const records = parsed.files.length
    ? (await Promise.all(parsed.files.map((file) => links.read(path.resolve(cwd, file))))).filter(Boolean)
    : await links.list();
  if (!records.length) return done(['結ばれている資料はありません。']);
  const lines = [];
  for (const record of records) {
    const current = await links.status(record.document);
    if (!current) continue;
    const agent = current.agent ? `${current.agent} / ` : '';
    const state = current.ready ? `送れます（${current.command}）` : unavailableMessage(current.reason);
    lines.push(`${current.document}`, `  ${agent}tmux ${current.location || current.pane}: ${state}`);
  }
  return done(lines);
}

function done(stdout) {
  return { stdout, stderr: [], exitCode: 0 };
}

function fail(stderr) {
  return { stdout: [], stderr, exitCode: 1 };
}

function readAllStdin() {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', reject);
  });
}
