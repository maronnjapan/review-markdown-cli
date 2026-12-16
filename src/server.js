import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeAiContext } from './aiContext.js';
import { createAiService } from './aiService.js';
import { createAutoTaskRunner } from './autoTaskRunner.js';
import { createContextService } from './contextService.js';
import { sendError } from './http.js';
import { createPathFilter } from './pathFilter.js';
import { createRequestHandler } from './routes.js';
import { createSettings, settingsFromOptions } from './settings.js';
import { createTerminalLinks } from './terminalLinks.js';
import { createTranscriptScope } from './transcriptFiles.js';

export { listMarkdownFiles } from './markdownFiles.js';

/**
 * @param {string} targetDir directory being reviewed.
 * @param {object} [options]
 *
 * レビューの設定:
 * @param {string[]} [options.include] レビュー対象に含めるグロブ。
 * @param {string[]} [options.exclude] レビュー対象から外すグロブ。
 * @param {string} [options.aiContext] 全文書に効く読み取りコンテキスト。
 * @param {string} [options.aiProvider] どのAIで走らせるか（`codex` / `claude` / `langchain`）。
 * @param {string} [options.aiModelProvider] LangChainのプロバイダ名（`aiProvider` が `langchain` のときだけ）。
 * @param {object} [options.aiModels] 用途ごとのモデル指定（`config.js` の `aiModelsFromConfig`）。
 * @param {boolean} [options.manager] 資料の管理者を有効にする。既定は無効。
 * @param {boolean} [options.translation] 翻訳機能を有効にする。既定は無効。既定値であって、
 *   画面の設定から入り切りできます（`src/settings.js`）。
 * @param {boolean} [options.autoTasks] タスクの見守りを有効にする。既定は無効。翻訳と同じく既定値で、
 *   画面の設定から入り切りできます。`autoTasksInterval` / `autoTasksActions` /
 *   `autoTasksInstructions` / `autoTasksOwner` も同じく設定ファイルの値が起点です。
 * @param {string[]} [options.transcriptFiles] 文字起こしに使えるファイルのパターン。
 *   未指定なら既定（`transcriptFiles.js` の `DEFAULT_TRANSCRIPT_PATTERNS`）です。
 * @param {object} [options.settingsFile] 画面から変えた設定の保存先（`createSettingsFile`）。
 *   渡さないと、変更は今回の起動のあいだだけ効きます。
 * @param {string} [options.contextEndpoint] Context API のURL（設定ファイルの `contextEndpoint`）。
 *   設定していなければ、保存した判断は使わずに動きます（仕様7.4）。
 *
 * テストのための差し替え口:
 * @param {object} [options.contextService] ContextService そのもの。渡すと `contextEndpoint` は見ません。
 * @param {object} [options.aiService] AiService そのもの。渡すと下の3つは見ません。
 * @param {object} [options.aiStore] 会話と翻訳キャッシュの保存先。
 * @param {object} [options.aiClient] AIクライアント。渡すと `aiProvider` は見ません。
 * @param {string} [options.aiDataDir] 端末側の保存ディレクトリ。
 * @param {string} [options.aiToken] AIエンドポイントのトークン。既定は起動ごとの乱数。
 * @param {object} [options.autoTaskRunner] 自動タスクの実行係そのもの。渡すと組み立てません。
 * @param {Function} [options.log] 実行係がターミナルへ出す1行の渡し先。既定は console.log。
 * @param {object} [options.terminalLinks] 資料とターミナルの台帳（`createTerminalLinks`）。
 */
export function createServer(targetDir = '.', options = {}) {
  const rootDir = path.resolve(targetDir);
  const filter = createPathFilter(options);
  // 字幕を書き込めるファイルと、聞き直せるファイル。どちらも同じ範囲から決めます。
  const transcripts = createTranscriptScope(options.transcriptFiles);
  // 起動時の値を起点に、画面から変えられるぶんだけを持ちます。ルートは要求のたびに
  // ここを読むので、翻訳機能の入り切りは立ち上げ直さなくても次の要求から効きます。
  const settings = createSettings({
    values: settingsFromOptions(options),
    manager: options.manager === true,
    file: options.settingsFile || null
  });
  // 保存した判断の預け先。CLIから見えるのはHTTPの向こうだけで、索引が何かは知りません
  // （仕様3.2）。設定していなければ、何もできないServiceが入ります。
  const contextService = options.contextService || createContextService({
    rootDir,
    endpoint: options.contextEndpoint,
    token: options.contextToken
  });
  const aiService = options.aiService
    || createAiService(rootDir, { ...options, contextService, features: settings.features });
  const aiToken = options.aiToken || crypto.randomBytes(24).toString('base64url');
  // Meet Captions Memoなど、この画面と同一オリジンではない呼び出し元向けの別トークン。
  // aiTokenと分けているのは、AI機能のオリジン制限（同一オリジンのみ）をこの用途には
  // 適用できないためです（`src/routes.js` の `appendLiveCaption` を参照）。
  const liveCaptionsToken = options.liveCaptionsToken || crypto.randomBytes(24).toString('base64url');
  // What every document under this root is read under; a document adds its own.
  const projectAiContext = normalizeAiContext(options.aiContext, 'aiContext');
  // 自動タスクの実行係。見守りはサーバーが聞き始めてから動き、閉じたら止まります。
  // 有効かどうかは見守りのたびに設定を読み直すので、ここでは無効でも組み立てておきます。
  const autoTasks = options.autoTaskRunner || createAutoTaskRunner({
    rootDir,
    aiService,
    settings,
    transcripts,
    log: options.log || ((line) => console.log(line))
  });
  // 資料を書いたターミナルの台帳。AIの会話と同じ端末側の保存先に置きます。
  const terminalLinks = options.terminalLinks || createTerminalLinks(
    options.aiDataDir ? { dataDir: options.aiDataDir } : {}
  );
  const handleRequest = createRequestHandler({
    rootDir, filter, aiService, aiToken, liveCaptionsToken, projectAiContext, settings, autoTasks, transcripts,
    contextService, terminalLinks
  });

  const app = {
    listen(port, callback) {
      const server = http.createServer((request, response) => {
        handleRequest(request, response).catch((error) => sendError(response, error));
      });
      autoTasks.start();
      server.once('close', () => {
        autoTasks.stop();
        aiService.close?.();
      });
      return server.listen(port, '127.0.0.1', callback);
    }
  };
  return { app, rootDir, filter, aiService, settings, liveCaptionsToken, autoTasks, transcripts, contextService };
}

/**
 * Starts the app on the preferred port, moving upward until a port is free.
 * If the search reaches the end of the valid port range, let the OS choose an
 * available ephemeral port.
 */
export async function listenOnAvailablePort(app, preferredPort) {
  let port = preferredPort;

  while (true) {
    try {
      const server = await listen(app, port);
      return { server, port: server.address().port };
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || port === 0) throw error;
      port = port < 65535 ? port + 1 : 0;
    }
  }
}

function listen(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port);

    server.once('error', reject);
    server.once('listening', () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}
