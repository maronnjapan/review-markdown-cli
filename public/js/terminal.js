/**
 * 「ターミナルへ指示」の画面です。
 *
 * 生成AIにターミナルで資料を書かせていると、レビューで気づいたことを伝えるために
 * ターミナルへ戻ることになります。この画面は、資料を書いたターミナル（tmux のペイン）へ、
 * 読んでいるその場から指示を渡します（`src/terminalLinks.js`）。
 *
 * ── 送れないときは、送れない理由と直し方を出します ─────────────────
 * 結ばれていない、ペインが閉じた、AIが終わってシェルに戻った。どれも押してから
 * 失敗させるより、開いた時点で分かるほうが直しやすいので、開くたびに状態を確かめます。
 * AIが終わったペインへ送らないのは、指示の文がシェルのコマンドとして走るからです。
 *
 * ── コメントは、文面ではなくファイルの場所で渡します ─────────────────
 * 「コメントへの対応を頼む」は、生成AI向けのレビューMarkdown（`.review.md`）を書き出し、
 * その場所を指示に添えます。コメントの束を端末へ貼り付けるより、AIが自分でファイルを
 * 読むほうが確かで、作業の途中で読み返せるからです。
 */
export function createTerminalController({ refs, state, api, toaster, flushComments = async () => true }) {
  let link = null;
  let busy = false;
  let loadedPath = null;

  bindEvents();

  /** 画面を開いたときと「状態を確かめる」。ペインの様子は毎回聞き直します。 */
  async function load() {
    const documentPath = state.currentPath;
    if (!documentPath) return;
    if (loadedPath !== documentPath) {
      // 別の資料へ移ったら、前の資料あての書きかけを持ち越しません。
      refs.terminalInput.value = '';
      refs.terminalAttachReview.checked = false;
      loadedPath = documentPath;
    }
    setStatus('loading', 'ターミナルの状態を確かめています…');
    try {
      const response = await api.readTerminal(documentPath);
      if (state.currentPath !== documentPath) return;
      link = response.link;
      render();
      setStatus(link && !link.ready ? 'error' : 'idle', link && !link.ready ? link.message : '');
    } catch (error) {
      link = null;
      render();
      setStatus('error', `ターミナルの状態を読み込めませんでした: ${error.message}`);
    }
  }

  function render() {
    const linked = Boolean(link);
    refs.terminalSetup.hidden = linked;
    refs.terminalForm.classList.toggle('hidden', !linked);
    refs.terminalTarget.hidden = !linked;
    const command = refs.terminalSetup.querySelector('#terminal-link-command');
    if (command && state.currentPath) command.textContent = `review-markdown terminal link ${quoteForShell(state.currentPath)}`;
    if (!linked) {
      refs.terminalState.textContent = '未接続';
      return;
    }
    refs.terminalState.textContent = link.ready ? '送れます' : '送れません';
    const agent = link.agent ? `${link.agent}（${link.command || '不明'}）` : (link.command || 'AI');
    refs.terminalTarget.textContent = `送り先: tmux ${link.location} の ${agent}`;
    refs.terminalSend.disabled = busy || !link.ready;
    refs.terminalTemplate.disabled = busy;
    refs.terminalUnlink.disabled = busy;
  }

  async function send() {
    if (!link || busy) return;
    const text = refs.terminalInput.value.trim();
    if (!text) {
      setStatus('error', 'ターミナルへ渡す指示を書いてください。');
      refs.terminalInput.focus();
      return;
    }
    const attachReview = refs.terminalAttachReview.checked;
    busy = true;
    render();
    setStatus('loading', 'ターミナルへ渡しています…');
    try {
      // 添えるのは保存済みのレビューです。書きかけのコメントも渡るよう、先に保存します。
      if (attachReview && !(await flushComments())) throw new Error('コメントを保存できませんでした');
      const response = await api.sendToTerminal({
        path: state.currentPath,
        text,
        attachReview,
        submit: refs.terminalSubmit.checked
      });
      link = response.link;
      refs.terminalInput.value = '';
      refs.terminalAttachReview.checked = false;
      const message = response.submitted
        ? 'ターミナルへ指示を渡しました。'
        : 'ターミナルの入力欄に貼りました。送信はターミナルで押してください。';
      setStatus('idle', message);
      toaster?.success?.(message);
    } catch (error) {
      setStatus('error', `ターミナルへ渡せませんでした: ${error.message}`);
      // ペインが閉じた・AIが終わったなど、状態が変わっているかもしれません。
      load();
    } finally {
      busy = false;
      render();
    }
  }

  /** コメントへの対応を頼む文面。資料はAIが動いている場所から見たパスで名指しします。 */
  function fillTemplate() {
    if (!link) return;
    refs.terminalInput.value = `${link.documentForAgent} についたレビューコメントのうち、未解決の指摘に対応して直してください。`
      + '判断がつかない指摘は、直さずに理由を教えてください。';
    refs.terminalAttachReview.checked = true;
    refs.terminalInput.focus();
  }

  async function unlink() {
    if (!link || busy) return;
    busy = true;
    render();
    try {
      await api.unlinkTerminal(state.currentPath);
      link = null;
      setStatus('idle', '結び付きを外しました。');
    } catch (error) {
      setStatus('error', `結び付きを外せませんでした: ${error.message}`);
    } finally {
      busy = false;
      render();
    }
  }

  function setStatus(kind, message) {
    refs.terminalStatus.textContent = message || '';
    refs.terminalStatus.dataset.state = kind;
  }

  function bindEvents() {
    refs.terminalForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      send();
    });
    refs.terminalTemplate?.addEventListener('click', fillTemplate);
    refs.terminalRefresh?.addEventListener('click', () => load());
    refs.terminalUnlink?.addEventListener('click', unlink);
    // Ctrl/⌘+Enter で渡せます。Enter だけでは改行です（複数行の指示を書くため）。
    refs.terminalInput?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        send();
      }
    });
  }

  return { load };
}

/** 案内に出すコマンド用。空白や記号を含むパスも、そのまま貼れるようにします。 */
function quoteForShell(value) {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
