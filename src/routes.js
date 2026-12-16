import fs from 'node:fs/promises';
import path from 'node:path';
import { serveAsset } from './assets.js';
import {
  applyTasksChange,
  normalizeTasksChange,
  readTasks,
  relativeTasksPath,
  updateTasks
} from './autoTasks.js';
import { createDisabledContextService } from './contextService.js';
import { DIRECTORY_CONTEXT_PATH, readDirectoryPremise, writeDirectoryPremise } from './directoryContext.js';
import { documentRevision } from './documentEdits.js';
import { createDocument, deleteDocument, renameDocument } from './documentFiles.js';
import { applyBlockEdits } from './editorMarkdown.js';
import { extensionDir } from './extensionCommand.js';
import { httpError, readJsonBody, sendBuffer, sendJson, startNdjson } from './http.js';
import { appendCaptionEntry, normalizeCaptionEntry } from './liveCaptions.js';
import { assetUrlFor, isMarkdownPath, isTextDocumentPath, resolveDocumentLink } from './links.js';
import { renderMarkdown } from './markdown.js';
import { listMarkdownFiles } from './markdownFiles.js';
import { encodePairingCode } from './pairing.js';
import {
  assertSupportedPdfAiTarget,
  isPdfPath,
  listPdfFiles,
  pdfUrlFor,
  servePdf,
  servePdfJsAsset
} from './pdf/index.js';
import {
  buildReviewMarkdown,
  exportPathFor,
  findExistingReviewPath,
  normalizeRelativePath,
  readReview,
  reviewPathFor,
  writeReview
} from './reviewStore.js';
import { createSettings } from './settings.js';
import { serveStatic } from './staticFiles.js';
import { createTerminalLinks, NOT_LINKED_MESSAGE, unavailableMessage } from './terminalLinks.js';
import { createTranscriptScope, transcriptScopeMessage } from './transcriptFiles.js';

/**
 * Every route resolves the requested path against the review root first, so a
 * handler only ever sees a path that stays inside the directory being reviewed.
 */
const ROUTES = [
  { methods: ['GET'], pathname: '/api/files', handle: listFiles },
  { methods: ['GET'], pathname: '/api/file', handle: openFile },
  { methods: ['POST'], pathname: '/api/file', handle: saveFile },
  // ファイルそのものの出し入れ。中身の保存（`POST /api/file`）とは分けます。
  { methods: ['POST'], pathname: '/api/file/create', handle: createReviewFile },
  { methods: ['POST'], pathname: '/api/file/rename', handle: renameReviewFile },
  { methods: ['POST'], pathname: '/api/file/delete', handle: deleteReviewFile },
  { methods: ['GET', 'HEAD'], pathname: '/api/pdf', handle: openPdf },
  { methods: ['GET', 'HEAD'], pathname: '/api/asset', handle: openAsset },
  { methods: ['GET', 'HEAD'], pathname: '/vendor/pdfjs/pdf.mjs', handle: openPdfJsAsset },
  { methods: ['GET', 'HEAD'], pathname: '/vendor/pdfjs/pdf.worker.min.mjs', handle: openPdfJsAsset },
  { methods: ['POST'], pathname: '/api/review', handle: saveReview },
  { methods: ['POST'], pathname: '/api/context/directory', handle: saveDirectoryContext },
  // 保存した判断（Context）。上の `/api/context/directory` が「この文書をどう読むか」の
  // 前提なのに対し、こちらは「このプロジェクトで何が決まっているか」で、預け先も別です
  // （Context API。`src/contextService.js`）。
  { methods: ['GET'], pathname: '/api/saved-contexts', handle: listSavedContexts },
  { methods: ['POST'], pathname: '/api/saved-contexts/search', handle: searchSavedContexts },
  { methods: ['POST', 'PATCH', 'DELETE'], pathname: '/api/saved-context', handle: savedContext },
  { methods: ['GET'], pathname: '/api/export', handle: exportReview },
  { methods: ['GET'], pathname: '/api/ai/status', handle: aiStatus },
  { methods: ['GET'], pathname: '/api/settings', handle: readSettings },
  { methods: ['POST'], pathname: '/api/settings', handle: updateSettings },
  { methods: ['GET'], pathname: '/api/ai/conversations', handle: listAiConversations },
  { methods: ['POST', 'PATCH', 'DELETE'], pathname: '/api/ai/conversation', handle: aiConversation },
  { methods: ['POST'], pathname: '/api/ai/translate', feature: 'translation', handle: translateWithAi },
  { methods: ['POST'], pathname: '/api/ai/message', handle: sendAiMessage },
  { methods: ['POST'], pathname: '/api/ai/place-comments', handle: placeAiComments },
  { methods: ['GET'], pathname: '/api/ai/reference-files', handle: listAiReferenceFiles },
  { methods: ['GET'], pathname: '/api/ai/review-skills', handle: listAiReviewSkills },
  { methods: ['GET', 'POST', 'DELETE'], pathname: '/api/ai/review-skill', handle: aiReviewSkill },
  { methods: ['POST'], pathname: '/api/ai/brief', feature: 'manager', handle: composeAiDocumentBrief },
  { methods: ['POST'], pathname: '/api/ai/persona', handle: composeAiPersona },
  { methods: ['POST'], pathname: '/api/ai/review', handle: reviewWithAi },
  { methods: ['POST'], pathname: '/api/ai/revise', handle: reviseWithAi },
  { methods: ['GET'], pathname: '/api/ai/recap-window', handle: readRecapWindow },
  { methods: ['POST'], pathname: '/api/ai/recap', handle: recapWithAi },
  { methods: ['POST'], pathname: '/api/ai/recap-follow-up', handle: recapFollowUpWithAi },
  // タスクそのものは、設定に関わらず使えます。設定（`autoTasks`）が決めるのは、押していない
  // のにAIが読み直す見守りだけで、それは `changeAutoTasks` の `watch` で断ります。
  { methods: ['GET'], pathname: '/api/tasks', handle: readAutoTasks },
  { methods: ['POST'], pathname: '/api/tasks', handle: changeAutoTasks },
  // 資料を書いたターミナル（`src/terminalLinks.js`）。結び付きを読み、指示を渡し、外します。
  // 端末へ文字を打ち込む窓口なので、AIの窓口と同じく起動ごとのトークンと同一オリジンに限ります。
  { methods: ['GET', 'DELETE'], pathname: '/api/terminal', handle: terminalLink },
  { methods: ['POST'], pathname: '/api/terminal/send', handle: sendToTerminal },
  { methods: ['POST'], pathname: '/api/ai/tasks/extract', handle: extractTasksWithAi },
  { methods: ['POST'], pathname: '/api/ai/tasks/run', handle: runTaskWithAi },
  { methods: ['GET'], pathname: '/api/live-captions/token', handle: liveCaptionsTokenInfo },
  { methods: ['GET'], pathname: '/api/live-captions/pairing', handle: liveCaptionsPairing },
  { methods: ['GET'], pathname: '/api/live-captions/ping', handle: liveCaptionsPing },
  { methods: ['GET'], pathname: '/api/live-captions/targets', handle: liveCaptionsTargets },
  { methods: ['POST'], pathname: '/api/live-captions/append', handle: appendLiveCaption }
];

/**
 * Meet Captions Memo（Google Meetの字幕をローカルに記録するChrome拡張機能）が
 * 字幕の1行を送るのに使うヘッダー名です。`liveCaptionsToken` と合わせて、
 * この拡張機能以外からの書き込みを断ります。
 */
const LIVE_CAPTIONS_TOKEN_HEADER = 'x-review-markdown-live-captions-token';

export function createRequestHandler({
  rootDir,
  filter,
  aiService,
  aiToken,
  liveCaptionsToken,
  // 保存した判断の預け先（`src/contextService.js`）。設定していなければ、
  // 呼ぶと「使えません」と断るだけのものが入ります。
  contextService = createDisabledContextService(),
  projectAiContext = '',
  settings = createSettings(),
  // 自動タスクの実行係（`autoTaskRunner.js`）。無いときは、その機能のルートだけが動きません。
  autoTasks = null,
  // 文字起こしに使えるファイルの範囲（`transcriptFiles.js`）。字幕の追記と聞き直しは、
  // ここに当たるファイルだけで動きます。
  transcripts = createTranscriptScope(),
  // 資料と、それを書いたターミナルの台帳（`terminalLinks.js`）。
  terminalLinks = createTerminalLinks()
}) {
  return async function handleRequest(request, response) {
    const url = new URL(request.url, 'http://localhost');

    // 字幕まわりだけは拡張機能（別オリジンの chrome-extension://）から呼ばれるので、
    // ブラウザが送るプリフライトにはルート一覧を通さずここで直接答えます。
    // 1本ずつ書かずにまとめて見るのは、書き足したエンドポイントで付け忘れると、
    // ブラウザが要求そのものを送らず、原因の分からない失敗になるからです。
    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/live-captions/')) {
      applyLiveCaptionsCors(request, response);
      response.writeHead(204);
      return response.end();
    }

    const route = ROUTES.find((candidate) => (
      candidate.pathname === url.pathname && candidate.methods.includes(request.method)
    ));
    // 有効な機能は要求のたびに読み直します。画面から翻訳を切った直後の要求も、
    // 立ち上げ直したときと同じ扱いになります。
    const context = {
      rootDir,
      filter,
      aiService,
      aiToken,
      liveCaptionsToken,
      contextService,
      projectAiContext,
      settings,
      autoTasks,
      transcripts,
      terminalLinks,
      features: settings.features,
      request,
      response,
      url,
      headOnly: request.method === 'HEAD'
    };

    if (route) {
      if (route.feature && !context.features[route.feature]) throw featureDisabled(route.feature);
      return route.handle(context);
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      return serveStatic(url.pathname, response, context.headOnly);
    }
    throw httpError('Not found', 404);
  };
}

/**
 * 保存した判断の一覧と、Context APIが使えるかどうかです。
 *
 * 使えないことをエラーにしません。画面はこの答えを見て、「保存した判断」の欄を
 * 使えない状態で出します。欄ごと消すと、Contextを保存できることも、いま使えないことも、
 * 画面からは分かりません（仕様7.4）。
 */
async function listSavedContexts(context) {
  const { contextService, response } = context;
  authorizeAiRequest(context);
  const status = await contextService.status();
  if (!status.available) return sendJson(response, { status, contexts: [] });
  try {
    return sendJson(response, { status, contexts: await contextService.listContexts({ limit: 200 }) });
  } catch (error) {
    return sendJson(response, { status: { ...status, available: false, error: error.message }, contexts: [] });
  }
}

/** 画面の検索欄。AIを通さずに、保存した判断を引き直せる道です。 */
async function searchSavedContexts(context) {
  const { rootDir, filter, contextService, request, response } = context;
  authorizeAiRequest(context);
  const body = await readJsonBody(request);
  const query = String(body.query || '').trim();
  if (!query) throw httpError('検索したい語を入力してください', 400);
  // 開いている文書は、検索範囲（そのディレクトリ以下）になります。他のルートと同じ道で
  // 解決するので、レビュー対象の外を指すパスはここで断られます。
  const documentPath = body.path ? reviewTarget(rootDir, filter, body.path) : null;
  return sendJson(response, {
    results: await contextService.searchContext(query, { documentPath, limit: body.limit })
  });
}

/**
 * 保存・訂正・削除です（仕様6.2、6.3）。3つを1本にまとめているのは、どれも同じ1件を
 * 相手にする操作で、画面から見れば「残す・直す・消す」だからです。
 */
async function savedContext(context) {
  const { rootDir, filter, contextService, request, response } = context;
  authorizeAiRequest(context);
  const body = await readJsonBody(request);
  if (request.method === 'DELETE') {
    await contextService.deleteContext(String(body.contextId || ''));
    return sendJson(response, { deleted: true });
  }
  if (request.method === 'PATCH') {
    return sendJson(response, {
      context: await contextService.updateContext(String(body.contextId || ''), {
        content: body.content,
        scope: body.scope,
        scopePath: body.scopePath,
        kind: body.kind
      })
    });
  }
  // 保存の起点になったファイルは、レビュー対象の中のものだけを受け取ります。
  // Context APIはファイルを読みませんが、読めないものへのパスを残しても意味が無く、
  // 対象の外を指すパスを保存できると、そこに何があるかを外から書き込めることになります。
  const documentPath = body.path ? reviewTarget(rootDir, filter, body.path) : null;
  const saved = await contextService.saveContext(String(body.content || ''), {
    scope: body.scope,
    scopePath: body.scopePath,
    documentPath,
    kind: body.kind,
    sourceType: body.sourceType,
    sourcePath: body.sourcePath ? reviewTarget(rootDir, filter, body.sourcePath) : undefined
  });
  return sendJson(response, saved);
}

async function aiStatus({ aiService, aiToken, request, response }) {
  assertLocalAiRequest(request);
  response.setHeader('Cache-Control', 'no-store');
  return sendJson(response, { token: aiToken, ...await aiService.status() });
}

/**
 * 画面から変えられる設定と、その選択肢です。
 *
 * AIの起動もここで済ませます。Codexが持っているモデルは起動しないと分からないので、
 * 起動前に答えると、モデルの欄が空のまま「選べません」に見えます。
 */
async function readSettings(context) {
  authorizeAiRequest(context);
  return sendJson(context.response, await settingsPayload(context));
}

/**
 * 設定の変更です。モデルの指定は当ててから確定するので、そのAIが持っていないモデルを
 * 送られたときは 400 を返し、走っているモデルも設定も変わりません。
 */
async function updateSettings(context) {
  const { aiService, settings, request, response } = context;
  authorizeAiRequest(context);
  const body = await readJsonBody(request);
  let saved;
  try {
    saved = await settings.update(body, { apply: (models) => aiService.applyModels(models) });
  } catch (error) {
    throw httpError(error.message, 400);
  }
  return sendJson(response, { ...await settingsPayload(context), saved });
}

async function settingsPayload({ aiService, settings }) {
  return {
    settings: settings.values,
    features: settings.features,
    configPath: settings.configPath,
    ai: { ...await aiService.status(), ...await aiService.modelChoices?.() }
  };
}

async function listAiConversations(context) {
  const { rootDir, filter, aiService, request, response, url } = context;
  authorizeAiRequest(context);
  const relativeFile = reviewTarget(rootDir, filter, url.searchParams.get('path'));
  return sendJson(response, { conversations: await aiService.listConversations(relativeFile) });
}

async function aiConversation(context) {
  const { rootDir, filter, aiService, request, response } = context;
  authorizeAiRequest(context);
  const body = await readJsonBody(request);
  if (request.method === 'DELETE') {
    await aiService.deleteConversation(body.id);
    return sendJson(response, { deleted: true });
  }
  if (request.method === 'PATCH') {
    // 直せるのは題名と、残すやり取りだけです。対象の文章はここでは受け取りません。
    // 会話が何について始まったかまで書き換えられると、記録として当てにならなくなります。
    return sendJson(response, {
      conversation: await aiService.updateConversation(body.id, { title: body.title, messages: body.messages })
    });
  }
  const relativeFile = reviewTarget(rootDir, filter, body.path);
  assertSupportedPdfAiTarget(relativeFile, body.target);
  return sendJson(response, {
    conversation: await aiService.createConversation({
      documentPath: relativeFile, target: body.target, context: body.context, skillIds: body.skillIds
    })
  });
}

/**
 * 生成しながら返すAIエンドポイント、6本ぶんの共通の手順です。
 *
 * どれも同じことをします。トークンを確かめ、本文を読み、対象ファイルを解決し、
 * NDJSONを開いて `started` → `delta`（何度でも）→ `result` の順に流します。
 * 違うのは「どのサービス呼び出しか」と「結果をどう包むか」の2つだけなので、
 * 各エンドポイントはその2つだけを書きます。
 *
 * @param {Function} options.run ({ aiService, documentPath, body, signal, onDelta, send }) を
 *   受け取り、結果を返します。`send` は途中経過を足したいときだけ使います（AIレビューの phase）。
 * @param {Function} options.toEvent 結果を `result` イベントの中身へ包みます。
 * @param {boolean} [options.needsDocument] 対象ファイルを要求するか。チャットだけが false です
 *   （どの文書の話かは会話idで決まるので、リクエストは path を持ちません）。
 */
async function streamAiRequest(context, { run, toEvent, needsDocument = true }) {
  const { rootDir, filter, aiService, request, response } = context;
  authorizeAiRequest(context);
  const body = await readJsonBody(request);
  // ここで弾けば、NDJSONを開く前に 400 を返せます。開いてしまうと 200 のまま
  // 中身がエラーになり、呼ぶ側は「使い方の誤り」と「AIの失敗」を区別できません。
  const documentPath = needsDocument ? reviewTarget(rootDir, filter, body.path) : null;
  if (documentPath) assertSupportedPdfAiTarget(documentPath, body.target);
  return streamAiResponse(request, response, async ({ send, signal }) => {
    send({ type: 'started' });
    const result = await run({
      aiService,
      documentPath,
      body,
      signal,
      send,
      onDelta: (delta) => send({ type: 'delta', delta })
    });
    send({ type: 'result', ...toEvent(result) });
  });
}

function translateWithAi(context) {
  return streamAiRequest(context, {
    run: ({ aiService, documentPath, body, signal, onDelta }) => (
      aiService.translate(documentPath, body.target, { signal, onDelta })
    ),
    toEvent: (translation) => ({ translation })
  });
}

/** Proposes where the reviewer's notes belong. Saving stays with /api/review. */
function placeAiComments(context) {
  return streamAiRequest(context, {
    run: ({ aiService, documentPath, body, signal, onDelta }) => (
      aiService.placeComments(documentPath, body.notes, { signal, onDelta })
    ),
    toEvent: (placement) => placement
  });
}

/**
 * レビュアーの走り書きから、資料の管理者に目的・ストーリー・期待値を組み立てさせます。
 * 埋まらなかった項目への問いも一緒に返します。保存は /api/review です。
 */
function composeAiDocumentBrief(context) {
  return streamAiRequest(context, {
    run: ({ aiService, documentPath, body, signal, onDelta }) => (
      aiService.composeDocumentBrief(documentPath, body.input, { signal, onDelta })
    ),
    toEvent: (draft) => draft
  });
}

/** レビュアーの走り書きを読み手ペルソナへ組み直します。保存は /api/review です。 */
function composeAiPersona(context) {
  return streamAiRequest(context, {
    run: ({ aiService, documentPath, body, signal, onDelta }) => (
      aiService.composePersona(documentPath, body.input, { signal, onDelta })
    ),
    toEvent: (persona) => ({ persona })
  });
}

/** Reviews one document with the chosen skills. Saving stays with /api/review. */
function reviewWithAi(context) {
  return streamAiRequest(context, {
    run: ({ aiService, documentPath, body, signal, onDelta, send }) => (
      aiService.reviewDocument(documentPath, { skillIds: body.skillIds ?? body.skillId }, {
        signal,
        onDelta,
        // レビューは2周するので、いまどちらを読んでいるかを待っている画面へ流します。
        onPhase: (phase) => send({ type: 'phase', phase })
      })
    ),
    toEvent: (review) => review
  });
}

/**
 * 本文の修正案。ここでも本文は1文字も変わりません。返すのは候補で、レビュアーが
 * 承認したものだけが、編集モードと同じ `/api/file` を通ってファイルへ入ります。
 */
function reviseWithAi(context) {
  return streamAiRequest(context, {
    run: ({ aiService, documentPath, body, signal, onDelta }) => (
      aiService.proposeEdits(documentPath, body.instruction, { signal, onDelta })
    ),
    toEvent: (proposal) => proposal
  });
}

/**
 * 直近の文字起こしの、言われたことと次にすること。読ませるのは切り出した窓だけです。
 * どこまでが「直近」かは `/api/ai/recap-window` が先に答えます。
 */
function recapWithAi(context) {
  return streamAiRequest(context, {
    run: ({ aiService, documentPath, body, signal, onDelta }) => {
      assertTranscriptFile(context, documentPath);
      return aiService.recapCaptions(documentPath, body, { signal, onDelta });
    },
    toEvent: (recap) => ({ recap })
  });
}

/**
 * 聞き直した範囲について、続けて聞きます。
 *
 * 範囲を受け取らないのが要点です。どこを読むかは直前の聞き直しで決まっていて、
 * それを覚えているのはサーバー側（`aiService.recapSessions`）です。ここで決め方を
 * 受け取れるようにすると、画面に出ている要約と、続きの答えの根拠が食い違います。
 */
function recapFollowUpWithAi(context) {
  return streamAiRequest(context, {
    run: ({ aiService, documentPath, body, signal, onDelta }) => {
      assertTranscriptFile(context, documentPath);
      return aiService.askRecapFollowUp(documentPath, body, { signal, onDelta });
    },
    toEvent: (followUp) => ({ followUp })
  });
}

/**
 * 聞き直せるのは文字起こし用のファイルだけです。
 *
 * 字幕を書き込めるファイルを絞った以上、読むほうも同じ線で絞ります。片方だけ絞ると、
 * 「書き込めないのに、聞き直しのタブだけは出るファイル」ができます。
 */
function assertTranscriptFile({ transcripts }, documentPath) {
  if (!transcripts.matches(documentPath)) throw httpError(transcriptScopeMessage(transcripts, documentPath), 400);
}

/**
 * いま「直近」がどこからどこまでになるか。AIを起動しないので、押す前に引けます。
 * 実行と同じ切り出しを通るので、ここで見せた範囲がそのまま読ませる範囲です。
 */
async function readRecapWindow(context) {
  const { rootDir, filter, aiService, response, url } = context;
  authorizeAiRequest(context);
  const documentPath = reviewTarget(rootDir, filter, url.searchParams.get('path'));
  if (!isMarkdownPath(documentPath)) throw httpError('文字起こしを読めるのはMarkdownだけです', 400);
  assertTranscriptFile(context, documentPath);
  return sendJson(response, {
    window: await aiService.recapWindow(documentPath, {
      scope: url.searchParams.get('scope'),
      minutes: url.searchParams.get('minutes')
    })
  });
}

/* ---------------------------------------------------------------- *
 * タスク
 *
 * 一覧の読み書きと、押されたときの読み直しは、設定に関わらず通します。設定
 * （`autoTasks`）が切るのは、押していないのにAIへ送る見守りだけです。
 * ---------------------------------------------------------------- */

/**
 * その文書のタスクと、見守りの状態です。AIは起動しません。
 *
 * 他のAI機能と同じトークンを求めます。読むだけの窓口ですが、裏でAIに書かせた結果を
 * 含むので、レビューファイルと同じ「誰でも読める」扱いにはしていません。
 */
async function readAutoTasks(context) {
  const { rootDir, filter, response, url } = context;
  authorizeAiRequest(context);
  const documentPath = tasksTarget(rootDir, filter, url.searchParams.get('path'));
  return sendJson(response, await tasksPayload(context, documentPath));
}

/**
 * 画面からの変更です。一覧まるごとではなく、変えたいこと（見守りの入り切り・状態・
 * 手で足す・消す）だけを受け取ります。裏で足されたタスクを、画面の保存で消さないためです。
 */
async function changeAutoTasks(context) {
  const { rootDir, filter, request, response } = context;
  authorizeAiRequest(context);
  const body = await readJsonBody(request);
  const documentPath = tasksTarget(rootDir, filter, body.path);
  let change;
  try {
    change = normalizeTasksChange(body, documentPath);
  } catch (error) {
    throw httpError(error.message, 400);
  }
  if (change.watch === true) assertWatchable(context, documentPath);
  await updateTasks(rootDir, documentPath, (current) => applyTasksChange(current, change));
  return sendJson(response, await tasksPayload(context, documentPath));
}

/**
 * 「AIに起こさせる」。変わっていなくてもいま読み直し、任せられたものを実行します。
 * 押したときだけ走ります。裏の見守りと同じ列に並ぶので、同じ増えた分から同じタスクが
 * 2度起こされることはありません。
 */
function extractTasksWithAi(context) {
  return streamAiRequest(context, {
    run: async ({ documentPath, signal, onDelta, send }) => {
      assertAutoTaskRunner(context);
      if (!isTextDocumentPath(documentPath)) throw new Error('タスクの対象にできるのはMarkdownとテキストだけです');
      const record = await context.autoTasks.runNow(documentPath, {
        signal,
        onDelta,
        // 抽出と実行は続けて走るので、いまどちらを待っているかを画面へ流します。
        onPhase: (phase) => send({ type: 'phase', phase })
      });
      return tasksPayloadFor(context, documentPath, record);
    },
    toEvent: (payload) => payload
  });
}

/** タスクを1つ実行します。結果は「確認待ち」として記録に入り、採るかどうかはレビュアーが決めます。 */
function runTaskWithAi(context) {
  return streamAiRequest(context, {
    run: async ({ documentPath, body, signal, onDelta }) => {
      assertAutoTaskRunner(context);
      const record = await context.autoTasks.runTask(documentPath, String(body.id || ''), { signal, onDelta });
      return tasksPayloadFor(context, documentPath, record);
    },
    toEvent: (payload) => payload
  });
}

async function tasksPayload(context, documentPath) {
  return tasksPayloadFor(context, documentPath, await readTasks(context.rootDir, documentPath));
}

async function tasksPayloadFor({ autoTasks, rootDir }, documentPath, record) {
  return {
    tasks: record,
    tasksFile: await relativeTasksPath(rootDir, documentPath),
    runner: autoTasks ? autoTasks.status(documentPath, record) : null
  };
}

/** タスクの対象。PDFは本文を読み直せないので受け付けません。 */
function tasksTarget(rootDir, filter, requestedPath) {
  const documentPath = reviewTarget(rootDir, filter, requestedPath);
  if (!isTextDocumentPath(documentPath)) throw httpError('タスクの対象にできるのはMarkdownとテキストだけです', 400);
  return documentPath;
}

function assertAutoTaskRunner({ autoTasks }) {
  if (!autoTasks) throw new Error('自動タスクの実行係がありません');
}

/**
 * 見守りを付けられる文書か。
 *
 * 見守りは、押していないのにAIへ送る唯一の道です。だから2つの線で絞ります。設定で
 * 有効にしてあることと、会議のあいだ伸び続けるファイル（文字起こし）であることです。
 * ほかの文書のタスクは、押したときだけ起こします。断る側にも同じ線を引くのは、画面で
 * 出していない操作が、APIを直接叩けば通ってしまう状態にしないためです。
 */
function assertWatchable({ features, transcripts }, documentPath) {
  if (!features.autoTasks) throw featureDisabled('autoTasks');
  if (!transcripts.matches(documentPath)) {
    throw httpError(`見守れるのは文字起こしに使うファイルだけです。ほかの文書は「AIに起こさせる」を押したときだけ読みます: ${documentPath}`, 400);
  }
}

function sendAiMessage(context) {
  return streamAiRequest(context, {
    needsDocument: false,
    run: ({ aiService, body, signal, onDelta }) => (
      aiService.sendMessage(body.conversationId, body.message, { signal, onDelta })
    ),
    toEvent: (result) => result
  });
}

/**
 * その文書に添えられるファイル。同階層以下だけを返します。
 *
 * `reviewTarget` を通さずに読むのは、参照ファイルに --include / --exclude を効かせて
 * いないからです。一覧から隠したファイルも前提としては渡せます（`referenceFiles.js`）。
 * レビュー対象ディレクトリの外へ出ないことは `normalizeRelativePath` が見ています。
 */
async function listAiReferenceFiles(context) {
  const { rootDir, aiService, response, url } = context;
  authorizeAiRequest(context);
  const relativeFile = normalizeRelativePath(rootDir, url.searchParams.get('path'));
  return sendJson(response, await aiService.listReferenceFiles(relativeFile));
}

/** 選べるレビュースキル。Codexを起動しないので、レビュー実行前でも一覧できます。 */
async function listAiReviewSkills(context) {
  const { aiService, response } = context;
  authorizeAiRequest(context);
  return sendJson(response, { skills: await aiService.listReviewSkills() });
}

/** 1つのスキルの中身。選ぶ前に何を見るスキルかを画面で読めるようにします。 */
async function aiReviewSkill(context) {
  const { aiService, request, response, url } = context;
  authorizeAiRequest(context);
  if (request.method === 'POST') {
    try { return sendJson(response, { skill: await aiService.saveReviewSkill(await readJsonBody(request)) }); }
    catch (error) { throw httpError(error.message, 400); }
  }
  if (request.method === 'DELETE') {
    const body = await readJsonBody(request);
    try { await aiService.deleteReviewSkill(body.id); }
    catch (error) { throw httpError(error.message, 400); }
    return sendJson(response, { deleted: true });
  }
  return sendJson(response, { skill: await aiService.readReviewSkill(url.searchParams.get('id')) });
}

async function streamAiResponse(request, response, run) {
  const send = startNdjson(response);
  const controller = new AbortController();
  const abort = () => {
    if (!response.writableEnded) controller.abort();
  };
  request.once('aborted', abort);
  response.once('close', abort);
  try {
    await run({ send, signal: controller.signal });
  } catch (error) {
    send({ type: 'error', error: error.message || 'AI request failed' });
  } finally {
    request.removeListener('aborted', abort);
    response.end();
  }
}

function authorizeAiRequest({ request, response, aiToken }) {
  assertLocalAiRequest(request);
  if (request.headers['x-review-markdown-token'] !== aiToken) {
    throw httpError('Invalid AI request token', 403);
  }
  response.setHeader('Cache-Control', 'no-store');
}

function assertLocalAiRequest(request) {
  const host = request.headers.host;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    throw httpError('Invalid host', 403);
  }
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostUrl.hostname)) {
    throw httpError('AI endpoints are available on localhost only', 403);
  }
  const origin = request.headers.origin;
  if (origin) {
    let originUrl;
    try {
      originUrl = new URL(origin);
    } catch {
      throw httpError('Invalid origin', 403);
    }
    if (originUrl.host !== host) throw httpError('Cross-origin AI requests are not allowed', 403);
  }
}

/**
 * トークンを表示するだけの窓口です。この画面（同一オリジン）から呼べば、
 * Meet Captions Memoの設定へ貼り付けるトークンとエンドポイントを返します。
 * `assertLocalAiRequest` と同じ「localhost かつ同一オリジンのみ」を使うのは、
 * 別サイトに埋め込まれたページからこのトークンを読み取らせないためです。
 */
async function liveCaptionsTokenInfo({ request, response, liveCaptionsToken }) {
  assertLocalAiRequest(request);
  response.setHeader('Cache-Control', 'no-store');
  const serverUrl = `http://${request.headers.host}`;
  return sendJson(response, {
    token: liveCaptionsToken,
    header: LIVE_CAPTIONS_TOKEN_HEADER,
    endpoint: '/api/live-captions/append',
    serverUrl,
    // URLとトークンを1本にまとめたもの。貼り付ける先が1つになるので、片方だけ古い、
    // という食い違いが起きません（`src/pairing.js`）。
    pairingCode: encodePairingCode({ url: serverUrl, token: liveCaptionsToken }),
    // 拡張機能はフォルダを指定して読み込ませます。どこにあるかは入れ方で変わるので、
    // 画面から辿れるようにここで返します。
    extensionDir: extensionDir()
  });
}

/**
 * 拡張機能が、連携コードを自分で取りに来る窓口です。
 *
 * 連携コードは起動のたびに変わります。人が運ぶ限り、貼り直しを忘れた回だけ記録が
 * 残りません。しかも気づくのは会議が終わってからです。忘れようのない形にするには、
 * 人ではなく拡張機能に取りに来させるしかないので、トークン無しで答える窓口を1つ開けます。
 *
 * 開ける相手は絞ります。localhost宛てであることに加えて、Originが付いているなら
 * `chrome-extension://` だけを通します。ブラウザで開いた普通のページからは、この応答は
 * 読めません（CORSのヘッダーを返すのも拡張機能のオリジンだけです）。
 *
 * 同じ端末で動いている別のプログラムには読めますが、そのプログラムは同じファイルを
 * 直接書ける立場にいます。トークンが守っているのは「文字起こし用のファイルへの追記」
 * だけなので、ここで渡せる権限は、渡す相手が既に持っているものを超えません。
 * それでも渡したくないときは、拡張機能側の「自動で連携する」を切ってください。
 */
async function liveCaptionsPairing({ rootDir, transcripts, request, response, liveCaptionsToken }) {
  applyLiveCaptionsCors(request, response);
  assertLiveCaptionsHost(request);
  assertExtensionOrigin(request);
  response.setHeader('Cache-Control', 'no-store');
  const serverUrl = `http://${request.headers.host}`;
  return sendJson(response, {
    ok: true,
    serverUrl,
    // 拡張機能が使うのはトークンです。連携コードは、貼り付けで繋ぐ道を残すために添えます。
    token: liveCaptionsToken,
    pairingCode: encodePairingCode({ url: serverUrl, token: liveCaptionsToken }),
    // どこへ書き込むことになるのかは、繋いだ側の画面に出します。絶対パスは返しません
    // （トークンを渡す窓口なので、要らないものは置きません）。
    rootDir: path.basename(rootDir),
    transcriptFiles: [...transcripts.patterns]
  });
}

/**
 * 連携コードを渡す相手を拡張機能に絞ります。Originが無い要求（この画面自身や、
 * ブラウザ以外からの要求）は通します。ブラウザが付けたOriginがあるのに拡張機能の
 * ものでないなら、それはWebページからの読み取りなので断ります。
 */
function assertExtensionOrigin(request) {
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origin && !origin.startsWith('chrome-extension://')) {
    throw httpError('This endpoint is for the browser extension only', 403);
  }
}

/**
 * 拡張機能からの「繋がっていますか」です。
 *
 * 追記のエンドポイントを試し打ちすると、確かめるだけでファイルが1行増えます。確かめる
 * ためだけの窓口を分けておけば、設定を保存する前に、URLとトークンが合っているかと、
 * どのディレクトリへ書き込むことになるのかを見せられます。
 */
async function liveCaptionsPing({ rootDir, transcripts, request, response, liveCaptionsToken }) {
  assertLiveCaptionsRequest(request, response, liveCaptionsToken);
  // どこへ書けるのかは、書き込み先を決める前に要ります。繋がったかどうかと一緒に返します。
  return sendJson(response, {
    ok: true,
    rootDir: path.basename(rootDir),
    rootPath: rootDir,
    transcriptFiles: [...transcripts.patterns]
  });
}

/**
 * 書き込み先に選べるMarkdownファイルの一覧です。
 *
 * 拡張機能の設定でパスを手で打つと、打ち間違いは最初の発言まで分かりません（存在しない
 * パスは作られるので、間違えたことにも気づけません）。一覧を渡して選ばせれば、既にある
 * ファイルへ書き足すつもりの取り違えはここで無くなります。新しく作る道も残すので、
 * 一覧はあくまで候補です。
 */
async function liveCaptionsTargets(context) {
  const { rootDir, filter, transcripts, request, response, liveCaptionsToken } = context;
  assertLiveCaptionsRequest(request, response, liveCaptionsToken);
  // 候補に出すのは、字幕を書き込めるファイルだけです。書き込めないファイルを候補に並べると、
  // 選んだうえで会議が始まってから断られることになります。
  const files = (await listMarkdownFiles(rootDir, filter)).filter((file) => transcripts.matches(file));
  return sendJson(response, { rootDir: path.basename(rootDir), files, transcriptFiles: [...transcripts.patterns] });
}

/**
 * 字幕まわりの、拡張機能から呼ばれる窓口に共通の関門です。
 * CORSヘッダー・localhostであること・トークンの一致の3つを、同じ順で当てます。
 */
function assertLiveCaptionsRequest(request, response, liveCaptionsToken) {
  applyLiveCaptionsCors(request, response);
  assertLiveCaptionsHost(request);
  if (!liveCaptionsToken || request.headers[LIVE_CAPTIONS_TOKEN_HEADER] !== liveCaptionsToken) {
    throw httpError('Invalid live captions token', 403);
  }
  response.setHeader('Cache-Control', 'no-store');
}

/**
 * Meet Captions Memoの拡張機能から届いた字幕1行を、指定したMarkdownファイルへ追記します。
 *
 * 呼び出し元はこのアプリの画面ではなく `chrome-extension://` オリジンなので、
 * 他のAIエンドポイントが使う「同一オリジンのみ」は使えません。代わりに、
 * ホストがlocalhostであることと、起動のたびに変わるトークン（`liveCaptionsToken`）が
 * 一致することの2つで、この拡張機能以外からの書き込みを断ります。
 */
async function appendLiveCaption(context) {
  const { rootDir, transcripts, request, response, liveCaptionsToken } = context;
  assertLiveCaptionsRequest(request, response, liveCaptionsToken);
  const body = await readJsonBody(request);
  const relativeFile = normalizeRelativePath(rootDir, body.path);
  if (!isMarkdownPath(relativeFile)) throw httpError('Only Markdown files can receive live captions', 400);
  // 書き込み先を打ち間違えたまま繋ぐと、原稿の途中に発言が挟まっていきます。断る理由まで
  // 返すのは、拡張機能の側からは「繋がっているのに1行も増えない」としか見えないからです。
  if (!transcripts.matches(relativeFile)) throw httpError(transcriptScopeMessage(transcripts, relativeFile), 400);

  const entry = normalizeCaptionEntry(body);
  const result = await appendCaptionEntry(rootDir, relativeFile, entry);
  // 字幕が届いた文書は、自動タスクの見守りの対象になります（有効なときだけ読み直します）。
  context.autoTasks?.noteActivity(relativeFile);
  return sendJson(response, { ok: true, ...result });
}

function assertLiveCaptionsHost(request) {
  const host = request.headers.host;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    throw httpError('Invalid host', 403);
  }
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostUrl.hostname)) {
    throw httpError('This endpoint is available on localhost only', 403);
  }
}

/**
 * ブラウザは拡張機能からの要求もオリジンをチェックするので、CORSヘッダーを
 * 付けます。反射するのは `chrome-extension://` オリジンだけです
 * （それ以外のWebサイトから読み書きさせないための最低限の一致条件です。
 * 本当の防御は `liveCaptionsToken` の一致で、これはその補助です）。
 */
function applyLiveCaptionsCors(request, response) {
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || !origin.startsWith('chrome-extension://')) return;
  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Vary', 'Origin');
  response.setHeader('Access-Control-Allow-Headers', `content-type, ${LIVE_CAPTIONS_TOKEN_HEADER}`);
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

async function listFiles(context) {
  return sendJson(context.response, await filesPayload(context));
}

async function filesPayload({ rootDir, filter, features }) {
  const [markdownFiles, pdfFiles] = await Promise.all([
    listMarkdownFiles(rootDir, filter),
    listPdfFiles(rootDir, filter)
  ]);
  return {
    rootDir,
    files: [...markdownFiles, ...pdfFiles].sort((a, b) => a.localeCompare(b)),
    filters: { include: filter.include, exclude: filter.exclude },
    features
  };
}

/**
 * ファイルを作る・名前を変える・消す3つです。
 *
 * どれも変えたあとの一覧を返します。画面は一覧を出したまま操作するので、返さないと
 * 変わった直後の一覧をもう一度取りに来ることになり、その間だけ古い一覧が残ります。
 */
async function createReviewFile(context) {
  const body = await readJsonBody(context.request);
  const created = await createDocument(context.rootDir, context.filter, body.path);
  return sendJson(context.response, { ...created, ...await filesPayload(context) });
}

async function renameReviewFile(context) {
  const body = await readJsonBody(context.request);
  const renamed = await renameDocument(context.rootDir, context.filter, body.path, body.to);
  await moveAiRecords(context.aiService, renamed.from, renamed.path);
  return sendJson(context.response, { ...renamed, ...await filesPayload(context) });
}

async function deleteReviewFile(context) {
  const body = await readJsonBody(context.request);
  const deleted = await deleteDocument(context.rootDir, context.filter, body.path);
  return sendJson(context.response, { ...deleted, ...await filesPayload(context) });
}

/**
 * 端末側に残る会話と栞を、名前を変えた文書へ付いていかせます。AIを立ち上げていなくても
 * 記録は読めるので、頼むのに条件は要りません。
 *
 * ここで失敗しても断らないのは、名前の変更がもう済んでいるからです。断ると、変わったのに
 * 失敗したように見え、画面の一覧も古いまま残ります。付いていかなかった記録は前の名前に
 * 残るだけで、本文もレビューデータも移っています。
 */
async function moveAiRecords(aiService, fromPath, toPath) {
  try {
    await aiService.renameDocument?.(fromPath, toPath);
  } catch {
    // 端末側の保存先へ書けなかったときです。レビューそのものは動いています。
  }
}

async function openFile({ rootDir, filter, projectAiContext, features, transcripts, url, response }) {
  const relativeFile = reviewTarget(rootDir, filter, url.searchParams.get('path'));
  if (isPdfPath(relativeFile)) {
    const stats = await fs.stat(path.join(rootDir, relativeFile));
    if (!stats.isFile()) throw httpError(`PDF not found: ${relativeFile}`, 404);
    return sendJson(response, {
      path: relativeFile,
      documentType: 'pdf',
      pdfUrl: pdfUrlFor(relativeFile),
      textBody: false,
      review: visibleReview(await readReview(rootDir, relativeFile), features),
      projectAiContext,
      ...await directoryContextOf(rootDir),
      features,
      reviewFile: await relativeReviewPath(rootDir, relativeFile)
    });
  }
  if (!isTextDocumentPath(relativeFile)) throw httpError('Only text documents and PDF files can be reviewed', 400);
  const markdown = await fs.readFile(path.join(rootDir, relativeFile), 'utf8');
  const review = await readReview(rootDir, relativeFile);
  return sendJson(response, {
    path: relativeFile,
    documentType: isMarkdownPath(relativeFile) ? 'markdown' : 'text',
    markdown,
    textBody: isTextDocumentPath(relativeFile),
    // 文字起こしとして扱えるファイルか。画面はこれで「文字起こし」タブの出し方を決めます。
    transcript: transcripts.matches(relativeFile),
    transcriptFiles: [...transcripts.patterns],
    ...await renderDocumentView(markdown, relativeFile, filter),
    review: visibleReview(review, features),
    projectAiContext,
    ...await directoryContextOf(rootDir),
    features,
    reviewFile: await relativeReviewPath(rootDir, relativeFile)
  });
}

/**
 * 画面が「ディレクトリ全体」の欄へ出す前提と、その保存先です。
 *
 * 文書を開くたびに返すのは、この前提が別の文書を開いている間にも書き換わるからです。
 * 保存先まで返すのは、どのファイルに書いたのかを画面から辿れるようにするためで、
 * レビューファイルのパス（`reviewFile`）を返しているのと同じ理由です。
 */
async function directoryContextOf(rootDir) {
  const { aiContext, contextNotes } = await readDirectoryPremise(rootDir);
  return {
    directoryAiContext: aiContext,
    directoryContextNotes: contextNotes,
    directoryContextFile: DIRECTORY_CONTEXT_PATH
  };
}

/**
 * The one place a document's text is written. Edit mode sends the blocks the
 * reviewer typed in; an approved AI proposal sends the Markdown it proposed
 * (`src/documentEdits.js`). Either way the write is the reviewer's own.
 */
function openPdf({ rootDir, filter, request, response, url, headOnly }) {
  const relativeFile = reviewTarget(rootDir, filter, url.searchParams.get('path'));
  return servePdf(rootDir, relativeFile, request, response, headOnly);
}

function openPdfJsAsset({ response, url, headOnly }) {
  return servePdfJsAsset(url.pathname, response, headOnly);
}

async function saveFile({ rootDir, filter, projectAiContext, features, request, response }) {
  const body = await readJsonBody(request);
  assertManagerUpdateAllowed(body, features);
  const relativeFile = reviewTarget(rootDir, filter, body.path);
  if (!isMarkdownPath(relativeFile)) throw httpError('Only Markdown files can be edited', 400);

  const filePath = path.join(rootDir, relativeFile);
  const currentMarkdown = await fs.readFile(filePath, 'utf8');
  assertBaseRevision(body.baseRevision, currentMarkdown);
  const { markdown, appliedEdits } = applyBlockEdits(currentMarkdown, body.edits);
  const review = await writeReview(
    rootDir,
    relativeFile,
    await commentsFor(rootDir, relativeFile, body),
    reviewPremiseOf(body)
  );
  await fs.writeFile(filePath, markdown, 'utf8');

  return sendJson(response, {
    path: relativeFile,
    markdown,
    // 書き込んだあとの版。次の修正案を、この本文の上で適用してよいかの判断に使います。
    revision: documentRevision(markdown),
    textBody: isTextDocumentPath(relativeFile),
    ...await renderDocumentView(markdown, relativeFile, filter),
    appliedEdits,
    review: visibleReview(review, features),
    projectAiContext,
    ...await directoryContextOf(rootDir),
    features,
    reviewFile: await relativeReviewPath(rootDir, relativeFile)
  });
}

/**
 * 「この本文の上で作った編集です」という申告を確かめます。
 *
 * 要るのはAIの修正案です。候補が持つのはファイル内の位置なので、候補を作ってから
 * 承認するまでの間に本文が変わっていると、同じ位置がもう別の場所を指します。
 * 黙って当てると、レビュアーが見比べたのとは違う箇所が書き換わります。
 * 申告のない保存（編集モード）は、いま画面にあるブロックを送っているので素通しです。
 */
function assertBaseRevision(baseRevision, markdown) {
  if (typeof baseRevision !== 'string' || !baseRevision) return;
  if (documentRevision(markdown) === baseRevision) return;
  throw httpError('本文がこの修正案を作ったときから変わっています。修正案を作り直してください', 409);
}

function openAsset({ rootDir, filter, url, response, headOnly }) {
  const relativeFile = reviewTarget(rootDir, filter, url.searchParams.get('from'));
  return serveAsset(rootDir, relativeFile, url.searchParams.get('src'), response, headOnly);
}

async function saveReview({ rootDir, filter, features, request, response }) {
  const body = await readJsonBody(request);
  assertManagerUpdateAllowed(body, features);
  const relativeFile = reviewTarget(rootDir, filter, body.path);
  return sendJson(response, {
    review: visibleReview(await writeReview(
      rootDir,
      relativeFile,
      await commentsFor(rootDir, relativeFile, body),
      reviewPremiseOf(body)
    ), features),
    reviewFile: await relativeReviewPath(rootDir, relativeFile)
  });
}

/**
 * コマンドを実行したディレクトリ配下すべてに効く前提（読み取りコンテキストとメモ）を保存します。
 *
 * 文書ごとの前提（`/api/review`）と分けているのは、書き込む先が文書のレビューファイルでは
 * なく、対象ディレクトリに1つだけある `.review/context.json` だからです。どの文書を開いて
 * 書いても、行き先は同じ1か所です。
 *
 * 送ってこなかった項目は据え置きます。レビューファイルの保存（`reviewPremiseOf`）と同じで、
 * 「触っていない」と「消した」を、キーの有無で区別するためです。
 */
async function saveDirectoryContext({ rootDir, request, response }) {
  const body = await readJsonBody(request);
  if (body.aiContext !== undefined && typeof body.aiContext !== 'string') {
    throw httpError('aiContext は文字列で送ってください', 400);
  }
  if (body.contextNotes !== undefined && !Array.isArray(body.contextNotes)) {
    throw httpError('contextNotes は配列で送ってください', 400);
  }
  if (body.aiContext === undefined && body.contextNotes === undefined) {
    throw httpError('aiContext か contextNotes のどちらかを送ってください', 400);
  }
  // 長すぎる前提と多すぎるメモは切り詰めずに断ります（`aiContext.js` / `contextNotes.js`）。
  // 書いたものが黙って半分になると、何が前提として渡っているのかが画面から分からなくなります。
  let saved;
  try {
    saved = await writeDirectoryPremise(rootDir, {
      ...(body.aiContext === undefined ? {} : { aiContext: body.aiContext }),
      ...(body.contextNotes === undefined ? {} : { contextNotes: body.contextNotes })
    });
  } catch (error) {
    throw httpError(error.message, 400);
  }
  return sendJson(response, {
    directoryAiContext: saved.aiContext,
    directoryContextNotes: saved.contextNotes,
    directoryContextFile: DIRECTORY_CONTEXT_PATH
  });
}

async function exportReview({ rootDir, filter, features, url, response }) {
  const relativeFile = reviewTarget(rootDir, filter, url.searchParams.get('path'));
  const { markdown } = await writeReviewExport(rootDir, relativeFile, features);
  return sendBuffer(response, Buffer.from(markdown, 'utf8'), { 'Content-Type': 'text/markdown; charset=utf-8' }, false);
}

/**
 * 生成AI向けのレビューMarkdown（`.review/<target>.review.md`）を書き出します。
 * 画面の「出力」と、ターミナルへコメントを渡すとき（`sendToTerminal`）が同じものを書きます。
 */
async function writeReviewExport(rootDir, relativeFile, features) {
  const review = await readReview(rootDir, relativeFile);
  // 出力したレビューを渡す相手には、どの前提の上で読まれたレビューかまで届けます。
  // ディレクトリ全体の前提は別のファイルにあるので、ここで足してから組み立てます。
  // タスクも同じです。見守りを切っていても、記録に残っているものはそのまま書き出します。
  // 出力に載るかどうかが設定で変わると、渡した先で「無い」のか「載せていない」のかが
  // 分かりません。
  const directory = await readDirectoryPremise(rootDir);
  const markdown = buildReviewMarkdown({
    ...visibleReview(review, features),
    directoryAiContext: directory.aiContext,
    directoryContextNotes: directory.contextNotes,
    tasks: isTextDocumentPath(relativeFile) ? await readTasks(rootDir, relativeFile) : null
  });
  const outputPath = await exportPathForExistingReview(rootDir, relativeFile);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, markdown, 'utf8');
  return { markdown, outputPath };
}

/**
 * この資料を書いたターミナルとの結び付き（GET）と、その取り外し（DELETE）です。
 *
 * 結ばれていないことはエラーにしません。画面はこの答えを見て、結び方を出します。
 */
async function terminalLink(context) {
  const { rootDir, filter, terminalLinks, request, response, url } = context;
  authorizeAiRequest(context);
  if (request.method === 'DELETE') {
    const body = await readJsonBody(request);
    const relativeFile = reviewTarget(rootDir, filter, body.path);
    const removed = await terminalLinks.unlink(path.join(rootDir, relativeFile));
    return sendJson(response, { removed, link: null });
  }
  const relativeFile = reviewTarget(rootDir, filter, url.searchParams.get('path'));
  const current = await terminalLinks.status(path.join(rootDir, relativeFile));
  return sendJson(response, { link: current ? publicTerminalLink(current, rootDir, relativeFile) : null });
}

/**
 * 資料を書いたターミナルへ指示を渡します。
 *
 * `attachReview` を付けると、生成AI向けのレビューMarkdownを書き出してから、その場所を
 * 指示の末尾へ添えます。コメントの文面を指示へ流し込まないのは、長いコメントの束を
 * 端末へ貼り付けるより、AIが自分でファイルを読むほうが確かで、続けて読み返せるからです。
 */
async function sendToTerminal(context) {
  const { rootDir, filter, features, terminalLinks, request, response } = context;
  authorizeAiRequest(context);
  const body = await readJsonBody(request);
  const relativeFile = reviewTarget(rootDir, filter, body.path);
  const documentPath = path.join(rootDir, relativeFile);
  // 書き出す前に、送れる相手かを確かめます。送れないのに `.review.md` だけ書き換わると、
  // 何が起きたのかが画面から分かりません。
  const current = await terminalLinks.status(documentPath);
  if (!current) throw httpError(NOT_LINKED_MESSAGE, 404);
  if (!current.ready) throw httpError(unavailableMessage(current.reason), 409);

  let text = String(body.text ?? '');
  if (body.attachReview === true) {
    const { outputPath } = await writeReviewExport(rootDir, relativeFile, features);
    text = `${text.trim()}\n\nレビューコメント: ${pathForAgent(current, outputPath)}`;
  }
  const sent = await terminalLinks.send(documentPath, text, { submit: body.submit !== false });
  return sendJson(response, {
    link: publicTerminalLink(sent, rootDir, relativeFile),
    sentAt: sent.sentAt,
    submitted: sent.submitted
  });
}

/**
 * 画面へ返す結び付き。ソケットの場所やペインのPIDのような、画面が使わない内訳は出しません。
 * 資料のパスは、AIが動いている場所から見た形で返します。指示の中で資料を名指しするとき、
 * AIがそのまま開ける形にするためです。
 */
function publicTerminalLink(link, rootDir, relativeFile) {
  return {
    transport: link.transport,
    agent: link.agent || '',
    location: link.location || link.pane,
    command: link.command || '',
    ready: Boolean(link.ready),
    reason: link.reason || '',
    message: link.ready ? '' : unavailableMessage(link.reason),
    linkedAt: link.linkedAt,
    documentForAgent: pathForAgent(link, path.join(rootDir, relativeFile))
  };
}

/** AIが動いているディレクトリの中なら相対パス、外なら絶対パス。 */
function pathForAgent(link, absolutePath) {
  const base = link.cwd ? path.resolve(link.cwd) : '';
  const target = path.resolve(absolutePath);
  if (!base) return target;
  const relative = path.relative(base, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return target;
  return relative.split(path.sep).join('/');
}

function reviewTarget(rootDir, filter, requestedPath) {
  const relativeFile = normalizeRelativePath(rootDir, requestedPath);
  if ((isMarkdownPath(relativeFile) || isPdfPath(relativeFile)) && !filter.matchesFile(relativeFile)) {
    throw httpError(`このファイルは include / exclude の設定によりレビュー対象から外れています: ${relativeFile}`, 404);
  }
  return relativeFile;
}

/**
 * A request that carries no comments keeps the ones already on file. The page
 * beacon on the way out sends the reading context alone, and an approved AI
 * proposal sends only the edit it was approved for; neither is a request to
 * clear the review.
 */
async function commentsFor(rootDir, relativeFile, body) {
  return Array.isArray(body.comments) ? body.comments : (await readReview(rootDir, relativeFile)).comments;
}

/**
 * A request that says nothing about the reading context, the document brief, the
 * context notes, the reviewer's memos, the reader persona or the attached files
 * keeps the saved ones: the page beacon on the way out carries comments only.
 * `persona: null` and `brief: null` are how the reviewer clears those, and an
 * empty `contextNotes`, `memos` or `referenceFiles` array is how they clear the
 * last note, memo or attached file.
 *
 * メモだけは前提ではありません（AIへは渡りません）。ここに並べているのは、
 * 保存の据え置き方がまったく同じだからです。1回の保存でレビューファイルへ入るものを
 * 2か所に分けて書くと、片方へ足し忘れたときに黙って消える項目ができます。
 */
function reviewPremiseOf(body) {
  return {
    ...(typeof body.aiContext === 'string' ? { aiContext: body.aiContext } : {}),
    ...(body.brief !== undefined ? { brief: body.brief } : {}),
    ...(Array.isArray(body.contextNotes) ? { contextNotes: body.contextNotes } : {}),
    ...(Array.isArray(body.memos) ? { memos: body.memos } : {}),
    ...(body.persona !== undefined ? { persona: body.persona } : {}),
    ...(Array.isArray(body.referenceFiles) ? { referenceFiles: body.referenceFiles } : {})
  };
}

/** Disabled features are unavailable through direct API calls as well as hidden in the browser. */
function featureDisabled(feature) {
  const where = {
    manager: '資料の管理者は無効です。設定または起動オプションで有効にしてください',
    translation: '翻訳機能は無効です。画面右上の「設定」、設定ファイル、または起動オプションで有効にしてください',
    autoTasks: 'タスクの見守りは無効です。画面右上の「設定」、設定ファイル、または起動オプションで有効にしてください'
  }[feature] || `${feature} は無効です`;
  return httpError(where, 404);
}

function assertManagerUpdateAllowed(body, features) {
  if (body.brief !== undefined && !features.manager) throw featureDisabled('manager');
}

/** Keep a saved brief on disk for a later re-enable, but do not expose or use it while disabled. */
function visibleReview(review, features) {
  return features.manager ? review : { ...review, brief: null };
}


/** 本文の見た目はひと通りです。編集モードは生のMarkdownを出すので、使うのは読む画面だけです。 */
async function renderDocumentView(markdown, relativeFile, filter) {
  return {
    html: await renderMarkdown(markdown, {
      resolveImageSrc: (source) => assetUrlFor(relativeFile, source),
      resolveLink: (href) => resolveDocumentLink(href, {
        relativeFile,
        isInScope: (target) => filter.matchesFile(target)
      })
    })
  };
}

async function relativeReviewPath(rootDir, relativeFile) {
  const reviewFilePath = await findExistingReviewPath(rootDir, relativeFile);
  return path.relative(rootDir, reviewFilePath).split(path.sep).join('/');
}

async function exportPathForExistingReview(rootDir, relativeFile) {
  const reviewFilePath = await findExistingReviewPath(rootDir, relativeFile);
  if (reviewFilePath === reviewPathFor(rootDir, relativeFile)) return exportPathFor(rootDir, relativeFile);
  return reviewFilePath.replace(/\.review\.json$/, '.review.md');
}
