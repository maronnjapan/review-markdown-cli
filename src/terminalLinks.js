import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { httpError } from './http.js';

/**
 * 資料と、それを書いたターミナルを結び付けておく台帳です。
 *
 * ── 何のためにあるか ───────────────────────────────
 * 生成AI（Claude Code など）にターミナルで資料を書かせ、それをこの画面でレビューしていると、
 * 直してほしいことを伝えるためだけにターミナルへ戻ることになります。画面で読んでいる資料を
 * 書いたターミナルが分かれば、その場から指示を渡せます。
 *
 * ── どうやって結び付けるか ─────────────────────────────
 * 書いた側が名乗り出ます。AIのCLIのフック（Claude Code なら PostToolUse）から
 * `review-markdown terminal hook` を呼ぶと、書いたファイルと、そのAIが動いている
 * tmux のペインをここへ記録します。フックの無いAIや手で結びたいときは、そのペインで
 * `review-markdown terminal link <file>` を走らせても同じです。
 *
 * 画面の側から「どのターミナルが書いたか」を推し量ることはしません。ファイルを書いた
 * プロセスを後から確かめる手段は無く、当て推量で別のターミナルへ指示を打ち込むほうが
 * 指示が届かないことより悪いからです。
 *
 * ── どうやって渡すか ───────────────────────────────
 * tmux の貼り付け（`paste-buffer -p`）で渡します。AIのCLIは端末から打たれた文字しか
 * 受け取らないので、動いている対話のセッションへ横から文字を入れる手段は、端末を
 * 抱えている側（tmux）に頼むほかありません。括弧付き貼り付け（bracketed paste）で
 * 入れるので、複数行の指示も途中の改行で送信されず、1つの入力として届きます。
 *
 * ── 置き場所 ─────────────────────────────────────
 * 端末側の保存先（AIの会話と同じ `defaultAiDataDir`）です。ペインの番号はこの端末の
 * この時点の事情なので、レビュー対象のディレクトリへは書きません。台帳は資料1つに
 * 1ファイルで、別々のAIが同時に別のファイルを書いても、互いの記録を消し合いません。
 */

/** 台帳を置くディレクトリ名（保存先の直下）。 */
export const TERMINAL_LINKS_DIR = 'terminal-links';

/** 1回に渡せる指示の長さ。貼り付けで端末を詰まらせないための上限です。 */
export const MAX_INSTRUCTION_LENGTH = 20000;

/**
 * フックから記録する資料の拡張子です。画面で開ける文書（`links.js` の
 * `MARKDOWN_EXTENSIONS` / `TEXT_EXTENSIONS` と PDF）に揃えます。AIはソースコードも
 * 大量に書くので、ここで絞らないと、画面では開かないファイルの記録が積もります。
 * （`links.js` を読み込まないのは、PDF の依存まで引き込み、フックの起動が重くなるからです。）
 */
const DOCUMENT_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdown', '.mkd',
  '.txt', '.text', '.log', '.csv', '.tsv',
  '.pdf'
]);

/**
 * ペインの前面にこれがいるときは、AIが終わってシェルへ戻っています。そこへ指示を
 * 打ち込むと、指示の文がシェルのコマンドとして走るので、送らずに断ります。
 */
const SHELL_COMMANDS = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'mksh', 'tcsh', 'csh', 'ash', 'nu', 'xonsh',
  'pwsh', 'powershell', 'login'
]);

const TMUX_TIMEOUT_MS = 3000;
/**
 * `display-message` の欄の区切り。タブは tmux が `_` に置き換えて出すので使えません。
 * ペインの番号・PID・コマンド名には現れない並びにしてあります。
 */
const FIELD_SEPARATOR = '|rm|';
/** 貼り付けてから Enter を押すまでの間。貼り付けの処理より先に Enter が届かないようにします。 */
const SUBMIT_DELAY_MS = 150;

/** フックや link が受け付ける資料かどうか。 */
export function isLinkableDocument(filePath) {
  return DOCUMENT_EXTENSIONS.has(path.extname(String(filePath || '')).toLowerCase());
}

/**
 * tmux の中で動いているなら、そのペインを指す情報を返します。
 *
 * `TMUX` は「ソケットのパス,サーバーのPID,セッション番号」です。ソケットを名指しして
 * おくと、`-L` で別のサーバーを立てている人でも、記録したペインへ正しく届きます。
 * @returns {{socket: string, pane: string} | null}
 */
export function tmuxTargetFromEnv(env = process.env) {
  const pane = String(env.TMUX_PANE || '');
  const tmux = String(env.TMUX || '');
  if (!/^%\d+$/.test(pane) || !tmux) return null;
  // ソケットのパスにカンマが入っていても壊れないよう、後ろの2つを切り落とします。
  const parts = tmux.split(',');
  const socket = parts.length >= 3 ? parts.slice(0, -2).join(',') : parts[0];
  if (!socket) return null;
  return { socket, pane };
}

/**
 * Claude Code などのフックが標準入力へ渡すJSONから、書いたファイルを取り出します。
 * 相対パスはフックの `cwd` から解決します。
 */
export function filesFromHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const response = payload.tool_response && typeof payload.tool_response === 'object' ? payload.tool_response : {};
  const base = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const candidates = [input.file_path, input.notebook_path, input.path, response.filePath]
    .filter((value) => typeof value === 'string' && value.trim());
  return [...new Set(candidates.map((value) => path.resolve(base, value)))];
}

/**
 * 端末へ渡してよい文字だけを残します。
 *
 * 制御文字を落とすのは、指示の中に括弧付き貼り付けの終わり（ESC [201~）が紛れると、
 * そこから後ろが「貼り付け」ではなく「打鍵」として扱われ、改行の1つ1つが送信になるからです。
 * コメントの文面のように、自分で打っていない文字が混ざることもあります。
 */
export function sanitizeInstruction(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    // 改行とタブ以外の C0 制御文字、DEL、C1 制御文字。
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .trim();
}

/** 資料のパスを比べられる形にします。シンボリックリンク（macOS の /tmp など）も辿ります。 */
export async function canonicalPath(filePath) {
  const absolute = path.resolve(String(filePath));
  try {
    return await fs.realpath(absolute);
  } catch {
    return absolute;
  }
}

/**
 * `tmux` コマンドを1回走らせます。`input` があれば標準入力へ流します。
 * @returns {Promise<string>} 標準出力。
 */
export function runTmuxCommand(socket, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('tmux', ['-S', socket, ...args], { timeout: TMUX_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(new Error(String(stderr || error.message).trim()), { code: error.code }));
        return;
      }
      resolve(String(stdout));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? undefined : input);
  });
}

/**
 * ペインの様子を聞くことと、ペインへ貼り付けることだけを持つ、tmux の窓口です。
 * テストでは `run` を差し替えます。
 */
export function createTmux({ run = runTmuxCommand } = {}) {
  return {
    /**
     * @returns {Promise<{panePid: number, command: string, location: string} | null>}
     *   ペインが無い（閉じた、tmux が止まった）ときは null。
     */
    async describe({ socket, pane }) {
      let output;
      try {
        output = await run(socket, [
          'display-message', '-p', '-t', pane,
          ['#{pane_id}', '#{pane_pid}', '#{pane_current_command}', '#{session_name}:#{window_index}.#{pane_index}']
            .join(FIELD_SEPARATOR)
        ]);
      } catch {
        return null;
      }
      const fields = output.replace(/\n$/, '').split(FIELD_SEPARATOR);
      const [paneId, panePid, command] = fields;
      // セッション名に区切りが紛れても、最後の欄へまとめれば前の3つは崩れません。
      const location = fields.slice(3).join(FIELD_SEPARATOR);
      // 番号の無いペインを `-t` で名指しすると、tmux は今いるペインで答えることがあります。
      if (paneId !== pane) return null;
      return { panePid: Number(panePid), command: command || '', location: location || '' };
    },

    async paste({ socket, pane }, text, { submit = true, wait = sleep } = {}) {
      const buffer = `review-markdown-${crypto.randomBytes(6).toString('hex')}`;
      await run(socket, ['load-buffer', '-b', buffer, '-'], text);
      // -p: 括弧付き貼り付け。-d: 貼ったバッファを消す（指示の控えを tmux に残さない）。
      await run(socket, ['paste-buffer', '-d', '-p', '-b', buffer, '-t', pane]);
      if (!submit) return;
      await wait(SUBMIT_DELAY_MS);
      await run(socket, ['send-keys', '-t', pane, 'Enter']);
    }
  };
}

/**
 * @param {object} [options]
 * @param {string} [options.dataDir] 端末側の保存先（`aiStore.js` の `defaultAiDataDir`）。
 * @param {object} [options.tmux] tmux の窓口（`createTmux`）。
 * @param {Function} [options.now] 記録する時刻。
 */
export function createTerminalLinks({ dataDir = defaultDataDir(), tmux = createTmux(), now = () => new Date() } = {}) {
  const directory = path.join(dataDir, TERMINAL_LINKS_DIR);

  function fileFor(documentPath) {
    const key = crypto.createHash('sha256').update(documentPath).digest('hex').slice(0, 32);
    return path.join(directory, `${key}.json`);
  }

  async function read(filePath) {
    const documentPath = await canonicalPath(filePath);
    try {
      const record = JSON.parse(await fs.readFile(fileFor(documentPath), 'utf8'));
      // 鍵の衝突や手で置かれたファイルで、別の資料の記録を返さないようにします。
      return record && record.document === documentPath ? record : null;
    } catch {
      return null;
    }
  }

  /**
   * いまいるターミナルへ資料を結びます。tmux の外では何もせず null を返します。
   * @param {string} filePath 資料のパス（相対なら `cwd` から）。
   */
  async function link(filePath, { env = process.env, agent = '', sessionId = '', cwd = process.cwd() } = {}) {
    const target = tmuxTargetFromEnv(env);
    if (!target) return null;
    const pane = await tmux.describe(target);
    if (!pane) return null;
    const documentPath = await canonicalPath(path.resolve(cwd, filePath));
    const record = {
      version: 1,
      document: documentPath,
      transport: 'tmux',
      socket: target.socket,
      pane: target.pane,
      panePid: pane.panePid,
      location: pane.location,
      agent: String(agent || '').slice(0, 40),
      sessionId: String(sessionId || '').slice(0, 200),
      cwd: path.resolve(cwd),
      linkedAt: now().toISOString()
    };
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    // 書きかけを読まれないよう、別名で書いてから置き換えます。
    const temporary = `${fileFor(documentPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, fileFor(documentPath));
    return record;
  }

  async function unlink(filePath) {
    const record = await read(filePath);
    if (!record) return false;
    await fs.rm(fileFor(record.document), { force: true });
    return true;
  }

  /** 記録したすべての結び付き。`status` サブコマンドの一覧に使います。 */
  async function list() {
    let names;
    try {
      names = await fs.readdir(directory);
    } catch {
      return [];
    }
    const records = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) => {
      try {
        return JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
      } catch {
        return null;
      }
    }));
    return records
      .filter((record) => record && typeof record.document === 'string')
      .sort((a, b) => String(b.linkedAt).localeCompare(String(a.linkedAt)));
  }

  /**
   * 記録と、いまそのペインへ送れるかどうか。記録が無ければ null です。
   *
   * 送れない理由は3つに分けます。画面がそれぞれ違う直し方を出せるようにするためです。
   * - `missing`：ペインが無い（閉じた、tmux が止まった）
   * - `replaced`：同じ番号の別のペインになった（tmux を立ち上げ直すと番号が振り直されます）
   * - `shell`：AIが終わって、シェルに戻っている
   */
  async function status(filePath) {
    const record = await read(filePath);
    if (!record) return null;
    return { ...record, ...await liveness(record) };
  }

  async function liveness(record) {
    const pane = await tmux.describe({ socket: record.socket, pane: record.pane });
    if (!pane) return { ready: false, reason: 'missing', command: '' };
    if (record.panePid && pane.panePid !== record.panePid) {
      return { ready: false, reason: 'replaced', command: pane.command, location: pane.location };
    }
    if (SHELL_COMMANDS.has(pane.command.replace(/^-/, '').toLowerCase())) {
      return { ready: false, reason: 'shell', command: pane.command, location: pane.location };
    }
    return { ready: true, reason: '', command: pane.command, location: pane.location };
  }

  /**
   * 資料を書いたターミナルへ指示を渡します。
   * @param {boolean} [options.submit] 貼り付けたあと Enter を押すか（既定: 押す）。
   */
  async function send(filePath, text, { submit = true } = {}) {
    const instruction = sanitizeInstruction(text);
    if (!instruction) throw httpError('ターミナルへ渡す指示を書いてください', 400);
    if (instruction.length > MAX_INSTRUCTION_LENGTH) {
      throw httpError(`指示が長すぎます（${MAX_INSTRUCTION_LENGTH}文字まで）`, 413);
    }
    const current = await status(filePath);
    if (!current) throw httpError(NOT_LINKED_MESSAGE, 404);
    if (!current.ready) throw httpError(unavailableMessage(current.reason), 409);
    try {
      await tmux.paste({ socket: current.socket, pane: current.pane }, instruction, { submit });
    } catch (error) {
      throw httpError(`ターミナルへ渡せませんでした: ${error.message}`, 502);
    }
    return { ...current, sentAt: now().toISOString(), submitted: submit !== false };
  }

  return { link, unlink, read, list, status, send };
}

export const NOT_LINKED_MESSAGE = 'この資料を書いたターミナルが記録されていません';

/** 送れない理由を、直し方まで含めた1文にします。 */
export function unavailableMessage(reason) {
  if (reason === 'missing') return '記録したターミナルのペインが見つかりません（閉じたか、tmux が止まっています）';
  if (reason === 'replaced') return '記録したペインは、もう別のペインになっています（tmux を立ち上げ直したようです）';
  if (reason === 'shell') return 'ターミナルのAIが終了して、シェルに戻っています。シェルへコマンドとして打ち込まないよう、送りません';
  return 'ターミナルへ送れません';
}

/**
 * `aiStore.js` の `defaultAiDataDir` と同じ場所です。あちらを読み込むと、フックの
 * 起動のたびに翻訳や PDF の依存まで読み込むことになるので、ここに同じ規則を置きます。
 * （同じ場所であることは `test/terminalLinks.test.js` で確かめています。）
 */
export function defaultDataDir(env = process.env, platform = process.platform) {
  if (env.REVIEW_MARKDOWN_DATA_DIR) return path.resolve(env.REVIEW_MARKDOWN_DATA_DIR);
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'review-markdown');
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'review-markdown');
  }
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'review-markdown');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
