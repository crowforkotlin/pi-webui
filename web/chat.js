const escape = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const recognized = /^(js|javascript|ts|typescript|tsx|jsx|json|python|py|bash|sh|shell|zsh|rust|rs|go|java|kotlin|kt|c|cpp|c\+\+|csharp|cs|sql|yaml|yml|ruby|rb)$/i;
const tokenPattern = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|--[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b(?:class|def|let|const|var|function|return|import|export|from|if|else|switch|case|match|async|await|yield|for|while|new|try|catch|throw|select|where|join|true|false|null|None|False|True|struct|fn|pub|package)\b)|(\b\d+(?:\.\d+)?\b)/gi;
function highlight(code, lang) {
  if (!recognized.test(lang)) return escape(code);
  let out = '', cursor = 0;
  for (const match of code.matchAll(tokenPattern)) {
    const [str, quoted, keyword] = match;
    out += escape(code.slice(cursor, match.index));
    const css = keyword ? 'keyword' : !quoted ? 'number' : /^(?:\/\/|\/\*|#|--)/.test(str) ? 'comment' : 'string';
    out += `<span class="hljs-${css}">${escape(str)}</span>`;
    cursor = match.index + str.length;
  }
  return out + escape(code.slice(cursor));
}
const md = globalThis.markdownit?.({html:false, linkify:false, highlight});
if (md) {
  const rules = md.renderer.rules;
  rules.link_open = (tokens, idx, options, _env, self) => {
    const token = tokens[idx];
    let href;
    try { href = new URL(token.attrGet('href')); } catch { /* Relative links don't navigate within WebUI. */ }
    if (href && ['http:', 'https:'].includes(href.protocol) && !href.username && !href.password) {
      token.attrSet('href', href.href);
      token.attrSet('rel', 'noopener noreferrer');
      token.attrSet('referrerpolicy', 'no-referrer');
      token.attrSet('target', '_blank');
    } else token.attrs = token.attrs?.filter(([name]) => name !== 'href');
    return self.renderToken(tokens, idx, options);
  };
  rules.image = (tokens, idx) => escape(tokens[idx].content);
  rules.table_open = () => '<div class="chat-table" tabindex="0"><table>\n';
  rules.table_close = () => '</table></div>\n';
  const fence = rules.fence;
  rules.fence = (tokens, idx, options, env, self) => {
    const info = tokens[idx].info.trim().split(/\s+/, 1)[0];
    return `<div class="chat-code"><div><span>${info ? escape(info) : env.code}</span><button type="button" class="chat-action" data-copy-code>${env.copyCode}</button></div>${fence(tokens, idx, options, env, self)}</div>`;
  };
}

async function readEvents(response, accept) {
  if (!response.body) throw new TypeError('Missing stream');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      pending += value;
      let index;
      while ((index = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        if (line.trim()) accept(JSON.parse(line));
      }
    }
    if (pending.trim()) accept(JSON.parse(pending));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const modelKey = m => m?.id ? `${m.provider}\0${m.id}` : '';
const catalogCacheKey = 'pi-webui:model-catalog';
function readCatalogCache() {
  try {
    const saved = JSON.parse(localStorage.getItem(catalogCacheKey) ?? '');
    if (Array.isArray(saved?.models) && saved.models.every(model => typeof model?.provider === 'string' && typeof model.id === 'string')) return saved.models;
  } catch { /* A missing or malformed cache falls back to the server request. */ }
  return [];
}
function writeCatalogCache(models) {
  try { localStorage.setItem(catalogCacheKey, JSON.stringify({savedAt:Date.now(),models})); }
  catch { /* Storage may be unavailable; the in-memory catalog still works. */ }
}
const editIcon = '<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="m14.5 5.5 4 4M4 20l4.5-1 11-11a2.8 2.8 0 0 0-4-4l-11 11Z"/></svg>';

export async function renderChat({view, commit, params, request, flash, chatLink, e, t, label, icon, state}) {
  let id = params.get('id');
  let hash = location.hash;
  const drafts = state.drafts ??= new Map();
  let regenerate = state.regenerate?.id === id ? state.regenerate : null;
  state.regenerate = null;
  let session, messages = [];
  let detailStatus = id ? 'loading' : 'ready';
  const cachedModels = readCatalogCache();
  let catalogStatus = cachedModels.length ? 'ready' : 'loading', models = cachedModels;
  let detailRead = 0, catalogRead = 0, recentRead = 0;
  let operation = false, stopPending = false, busyPoll;
  let unsynced = null, displayed = null, paintedText, paintedTool, liveTimer;

  const action = (text, attrs, glyph = '', kind = '') => `<button type="button" class="chat-action ${kind}" ${attrs}>${glyph}${label(text)}</button>`;
  const iconAction = (text, attrs, glyph) => `<button type="button" class="chat-action chat-icon-action" aria-label="${label(text)}" title="${label(text)}" ${attrs}>${glyph}</button>`;
  if (!(await commit(`<section class="chat-page" aria-labelledby="chat-title">
    <header class="chat-header"><div class="chat-column">
      <h1 id="chat-title">${label('Native OMP conversation')}</h1>
      <div class="chat-header-actions">
        <details class="chat-recent"><summary class="chat-action">${label('Recent conversations')}</summary>
          <div class="chat-recent-menu"><div class="chat-recent-list" aria-live="polite"></div><a class="chat-action" href="#sessions">${label('Open sessions')}${icon('arrow')}</a></div>
        </details>
        ${action('New chat', 'id="new-chat"', icon('plus'), 'chat-new')}
      </div>
    </div></header>
    <div class="chat-body">
      <div id="messages" tabindex="0" role="region" aria-label="${label('Conversation')}"><div class="chat-column chat-transcript">
        <div class="chat-empty">
          <span class="chat-empty-icon">${icon('chat')}</span>
          <h2>${label('Start a conversation')}</h2><p>${label('Ask a question or continue a conversation.')}</p>
        </div>
        <div class="chat-detail-status" hidden><p role="status"></p>${action('Retry', 'data-retry-detail hidden', icon('refresh'))}</div>
        <div class="chat-saved"></div><div id="live"></div>
      </div></div>
      ${action('Jump to latest', 'data-jump hidden', '', 'chat-jump')}
    </div>
    <footer class="chat-footer"><div class="chat-column">
      <div class="chat-readonly" hidden><p>${label('Terminal history is read-only here. Fork it before sending a new message.')}</p>${action('Continue in a new session', 'id="fork"', icon('arrow'), 'chat-primary')}</div>
      <form id="composer" class="chat-composer">
        <label class="sr-only" for="prompt">${label('Message OMP…')}</label>
        <textarea id="prompt" name="prompt" maxlength="64000" rows="2" placeholder="${label('Message OMP…')}" aria-describedby="chat-keyboard" required></textarea>
        <div class="chat-composer-bar">
          <div class="chat-model-area">
            <label class="sr-only" for="chat-model">${label('Model')}</label>
            <button type="button" id="chat-model" class="chat-model-trigger" aria-haspopup="listbox" aria-expanded="false" aria-describedby="chat-model-status" aria-busy="true" disabled>
              <span class="chat-model-label">${label('Use session default')}</span>${icon('chevron')}
            </button>
            <div id="chat-model-menu" class="chat-model-menu" role="listbox" aria-label="${label('Model')}" hidden></div>
            <div class="chat-model-feedback"><small id="chat-model-status" role="status">${label('Loading models…')}</small>${action('Retry', 'data-retry-model hidden', icon('refresh'))}</div>
          </div>
          <button type="submit" id="send" class="chat-action chat-primary">${icon('send')}${label('Send')}</button>
          ${action('Stop', 'id="stop" hidden', icon('stop'), 'chat-stop')}
        </div>
      </form>
      <div class="chat-footnote"><small id="chat-keyboard">${label('Enter to send · Shift+Enter for a new line')}</small><small class="chat-turn-status" role="status" hidden></small><small>${label('Messages are sent to the selected model provider.')}</small></div>
    </div></footer>
  </section>`))) return;

  const root = view.querySelector('.chat-page');
  const query = selector => root.querySelector(selector);
  const current = () => root.isConnected && location.hash === hash;
  const transcript = query('#messages'), live = query('#live'), saved = query('.chat-saved');
  const textarea = query('#prompt'), form = query('#composer'), picker = query('#chat-model');
  const sendButton = query('#send'), stopButton = query('#stop'), jump = query('[data-jump]');
  const recent = query('.chat-recent'), recentList = query('.chat-recent-list');
  const detailFeedback = query('.chat-detail-status'), detailText = detailFeedback.querySelector('p');
  const retryDetail = query('[data-retry-detail]'), retryModel = query('[data-retry-model]');
  const turnStatus = query('.chat-turn-status');
  const ownTurn = () => state.active?.id === id ? state.active : null;
  const atBottom = () => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 72;
  const selectedModel = () => models.find(model => modelKey(model) === state.model) ?? null;
  const readDetail = sessionId => request('session?id=' + encodeURIComponent(sessionId));
  const markdownEnv = {code:label('Code'), copyCode:label('Copy code')};
  const markdown = text => md ? md.render(text, markdownEnv) : `<p class="chat-plain">${e(text)}</p>`;
  const toolResult = (text, name) => `<details class="chat-tool"><summary>${label('Tool result')}${name ? ` · ${e(name)}` : ''}</summary><pre>${e(text)}</pre></details>`;

  function updateJump() { jump.hidden = atBottom(); }
  function keepScroll(mutate) {
    const follow = atBottom();
    const position = transcript.scrollTop;
    mutate();
    transcript.scrollTop = follow ? transcript.scrollHeight : position;
    updateJump();
  }
  function updateContentState() {
    query('.chat-empty').hidden = detailStatus !== 'ready' || messages.length > 0 || Boolean(ownTurn() || unsynced);
    detailFeedback.hidden = detailStatus === 'ready';
    retryDetail.hidden = detailStatus !== 'error';
    detailText.textContent = detailStatus === 'error' ? t('Could not load this conversation.') : detailStatus === 'loading' ? t('Loading conversation…') : '';
  }
  function updateControls() {
    const active = ownTurn();
    const terminal = session?.origin === 'terminal';
    const readOnly = terminal || Boolean(session?.readOnly);
    const busy = Boolean(active || session?.busy);
    if (!busy) stopPending = false;
    const showStop = !readOnly && (active ? Boolean(id && active.phase === 'streaming') : Boolean(session?.busy));
    const otherTurn = Boolean(state.active && !active);
    const status = otherTurn ? 'A reply is running in another conversation.' : active ? 'Generating…' : session?.busy ? 'This session is busy.' : '';
    query('.chat-readonly').hidden = !readOnly;
    query('.chat-readonly p').textContent = t(terminal ? 'Terminal history is read-only here. Fork it before sending a new message.' : 'This session belongs to another workspace and is read-only here.');
    form.hidden = readOnly;
    sendButton.hidden = showStop;
    sendButton.disabled = Boolean(readOnly || state.active || busy || operation || detailStatus !== 'ready' || catalogStatus === 'unavailable');
    stopButton.hidden = !showStop;
    stopButton.disabled = Boolean(active?.stopping || stopPending);
    picker.disabled = catalogStatus !== 'ready' || busy;
    query('#fork').disabled = operation || Boolean(session?.busy);
    query('#new-chat').disabled = Boolean(active && !id);
    query('.chat-footnote').hidden = readOnly;
    turnStatus.hidden = !status;
    if (turnStatus.textContent !== t(status)) turnStatus.textContent = t(status);
    const latest = messages.findLastIndex(m => m.role === 'user' && m.id);
    for (const button of saved.querySelectorAll('[data-branch]')) {
      button.hidden = Number(button.dataset.index) !== latest || readOnly || busy;
      button.disabled = operation || Boolean(state.active);
    }
  }
  function defaultModelText() {
    const model = session?.model;
    return t('Use session default') + (model?.id ? ` · ${model.provider} / ${model.id}` : '');
  }
  function updatePicker() {
    const selected = selectedModel();
    picker.querySelector('.chat-model-label').textContent = selected ? `${selected.provider} / ${selected.name ?? selected.id}` : defaultModelText();
    picker.title = picker.querySelector('.chat-model-label').textContent;
    const menu = query('#chat-model-menu');
    const current = modelKey(selected);
    const option = (index, title, detail, selected) => `<button type="button" class="chat-model-option" role="option" data-model-index="${index}" aria-selected="${selected ? 'true' : 'false'}"><span class="chat-model-check">${selected ? icon('check') : ''}</span><span class="chat-model-option-copy"><strong>${e(title)}</strong><small>${e(detail)}</small></span></button>`;
    const defaultDetail = session?.model?.id ? `${session.model.provider} / ${session.model.id}` : '';
    menu.innerHTML = option('', label('Use session default'), defaultDetail, !selected) + models.map((model, index) => option(String(index), model.name ?? model.id, `${model.provider} / ${model.id}`, modelKey(model) === current)).join('');
    for (const item of menu.querySelectorAll('[data-model-index]')) item.addEventListener('click', () => {
      const index = item.dataset.modelIndex;
      state.model = index === '' ? '' : modelKey(models[Number(index)]);
      updatePicker();
      closeModelMenu(true);
    });
  }
  function closeModelMenu(focus = false) {
    const menu = query('#chat-model-menu');
    menu.hidden = true;
    picker.setAttribute('aria-expanded', 'false');
    if (focus) picker.focus();
  }
  function openModelMenu() {
    if (picker.disabled) return;
    const menu = query('#chat-model-menu');
    menu.hidden = false;
    picker.setAttribute('aria-expanded', 'true');
    const selected = menu.querySelector('[aria-selected="true"]') ?? menu.querySelector('[role="option"]');
    selected?.focus();
    if (selected) selected.scrollIntoView({block:'nearest'});
  }
  async function hydrateCatalog() {
    const serial = ++catalogRead;
    function status(value, message) {
      keepScroll(() => {
        catalogStatus = value;
        picker.setAttribute('aria-busy', String(value === 'loading'));
        query('#chat-model-status').textContent = t(message);
        retryModel.hidden = value !== 'error';
        updateControls();
      });
    }
    if (!models.length) status('loading', 'Loading models…');
    else {
      picker.setAttribute('aria-busy', 'true');
      query('#chat-model-status').textContent = '';
    }
    try {
      const result = await request('models');
      if (!current() || serial !== catalogRead) return;
      models = result.models ?? [];
      updatePicker();
      if (result.unavailable) status('unavailable', 'This page requires Oh My Pi.');
      else if (!models.length) status('empty', 'No models in the catalog.');
      else { writeCatalogCache(models); status('ready', ''); }
    } catch {
      if (current() && serial === catalogRead) {
        if (models.length) status('ready', '');
        else status('error', 'Could not load models.');
      }
    }
  }
  async function hydrateRecent(quiet = false) {
    const serial = ++recentRead;
    if (!quiet) recentList.textContent = t('Loading…');
    try {
      const data = await request('sessions');
      if (!current() || serial !== recentRead) return;
      const links = (data.sessions ?? []).slice(0, 8).map(s => `<a href="${e(chatLink(s.id))}"${id === s.id ? ' aria-current="page"' : ''}>${e(s.title || t('Conversation'))}</a>`).join('');
      recentList.innerHTML = links || `<p>${label(data.unavailable ? 'This page requires Oh My Pi.' : 'No conversation history yet.')}</p>`;
    } catch {
      if (current() && serial === recentRead) recentList.innerHTML = `<p>${label('Some data could not be loaded.')}</p>${action('Retry', 'data-retry-recent', icon('refresh'))}`;
    }
  }

  function article({role: rawRole, text = '', name, toolCalls = [], id: messageId}, index) {
    const role = rawRole === 'user' ? 'user' : ['tool', 'toolResult', 'tool_result'].includes(rawRole) ? 'tool' : 'assistant';
    const html = role === 'tool' ? toolResult(text, name) : role === 'user' ? `<p class="chat-plain">${e(text)}</p>` : markdown(text);
    const calls = toolCalls.map(tool => `<span>${label('Tool call')} · ${e(tool.name)}</span>`).join('');
    const branches = role === 'user' && messageId ? iconAction('Edit in a new session', `data-branch="edit" data-index="${index}" hidden`, editIcon) + iconAction('Regenerate in a new session', `data-branch="regenerate" data-index="${index}" hidden`, icon('refresh')) : '';
    return `<article class="chat-message ${role}">
      <div class="chat-message-head"><strong>${label(role === 'user' ? 'You' : role === 'tool' ? 'Tool result' : 'Assistant')}</strong>
        <div class="chat-message-actions">${index == null ? '' : iconAction('Copy', `data-copy="${index}"`, icon('clipboard')) + branches}</div>
      </div><div class="chat-markdown"><div class="chat-text">${html}</div>${calls ? `<div class="chat-calls">${calls}</div>` : ''}</div>
    </article>`;
  }
  function fillSaved(next) {
    // Keep unchanged articles (including open tool disclosures and focus) in place.
    const common = messages.findIndex((m, i) => {
      const n = next[i];
      return !n || m.id !== n.id || m.role !== n.role || m.text !== n.text || m.name !== n.name || JSON.stringify(m.toolCalls) !== JSON.stringify(n.toolCalls);
    });
    const start = common === -1 ? messages.length : common;
    while (saved.children.length > start) saved.lastElementChild.remove();
    saved.insertAdjacentHTML('beforeend', next.slice(start).map((m, i) => article(m, start + i)).join(''));
    messages = next;
  }
  function paintLive() {
    if (!current()) return;
    const active = ownTurn() ?? unsynced;
    if (displayed !== active) {
      displayed = active;
      paintedText = paintedTool = undefined;
      live.innerHTML = active ? article({role:'user', text:active.prompt}) + article({role:'assistant'}) : '';
      if (active) live.querySelector('.assistant .chat-markdown').insertAdjacentHTML('beforeend', '<div data-live-tool></div>');
    }
    if (!active) return;
    if (paintedText !== active.text) {
      paintedText = active.text;
      const body = live.querySelector('.assistant .chat-text');
      const next = document.createElement('template');
      next.innerHTML = markdown(active.text);
      // Keep completed Markdown blocks, including their focus and inner scroll position.
      let same = 0;
      while (next.content.firstChild && body.childNodes[same]?.isEqualNode(next.content.firstChild)) {
        next.content.firstChild.remove();
        same++;
      }
      while (body.childNodes.length > same) body.lastChild.remove();
      body.append(next.content);
    }
    if (paintedTool !== active.tool) {
      paintedTool = active.tool;
      live.querySelector('[data-live-tool]').innerHTML = active.tool ? toolResult(active.tool) : '';
    }
  }
  function updateTitle() {
    const title = session?.title;
    const heading = query('#chat-title');
    heading.textContent = !title ? t('Native OMP conversation') : title === 'Conversation' ? t(title) : title;
    heading.title = heading.textContent;
    updatePicker();
  }
  function applyDetail(detail, active = ownTurn()) {
    detailStatus = 'ready';
    session = detail.session;
    const rows = detail.messages ?? [];
    fillSaved(active ? rows.filter(m => active.baseIds.has(m.id)) : rows);
    updateTitle();
  }
  async function hydrateDetail() {
    clearTimeout(busyPoll);
    const serial = ++detailRead;
    if (!id) return;
    try {
      const detail = await readDetail(id);
      if (!current() || serial !== detailRead) return;
      keepScroll(() => {
        unsynced = null;
        applyDetail(detail);
        updateContentState();
        updateControls();
        paintLive();
      });
      if (regenerate) {
        const {model} = regenerate;
        regenerate = null;
        void submit(model);
      }
      if (session?.busy && !ownTurn()) busyPoll = setTimeout(() => current() && hydrateDetail(), 1200);
    } catch {
      if (!current() || serial !== detailRead) return;
      keepScroll(() => {
        detailStatus = 'error';
        updateContentState();
        updateControls();
      });
    }
  }
  function refreshDraft() {
    const draft = drafts.get(id) ?? '';
    if (textarea.value !== draft) textarea.value = draft;
  }
  state.repaint = (turn, outcome) => {
    if (!current()) return;
    if (turn && !outcome) {
      if (turn.id !== id || liveTimer) return;
      liveTimer = setTimeout(() => {
        liveTimer = undefined;
        if (current()) keepScroll(paintLive);
      }, 55);
      return;
    }
    const ownOutcome = outcome && turn.id === id;
    keepScroll(() => {
      if (ownOutcome) {
        if (outcome.detail || outcome.syncFailed) ++detailRead;
        if (outcome.detail) applyDetail(outcome.detail);
        if (outcome.syncFailed) {
          detailStatus = 'error';
          unsynced = turn;
        }
        refreshDraft();
      }
      updateContentState();
      updateControls();
      paintLive();
    });
    if (ownOutcome && outcome.error) flash(outcome.error, true);
    else if (ownOutcome && outcome.aborted) flash('Stopped');
    if (outcome?.detail && recent.open) void hydrateRecent(true);
  };

  async function submit(model) {
    const prompt = textarea.value.trim();
    if (!current() || !prompt || sendButton.disabled) return;
    const turn = {id, prompt, text:'', tool:'', baseIds:new Set(messages.map(m => m.id)), phase:'preparing'};
    state.active = turn;
    drafts.delete(id);
    refreshDraft();
    state.repaint();
    transcript.scrollTop = transcript.scrollHeight;
    updateJump();
    const outcome = {};
    try {
      if (!turn.id) {
        const created = await request('sessions', {type:'create'});
        if (current()) {
          const nextHash = chatLink(created.session.id);
          // Change the URL without unmounting the composer or the optimistic turn.
          history.pushState(null, '', nextHash);
          hash = nextHash;
          if (drafts.has(id)) {
            drafts.set(created.session.id, drafts.get(id));
            drafts.delete(id);
          }
          id = created.session.id;
          session = created.session;
          updateTitle();
        }
        turn.id = created.session.id;
      }
      turn.phase = 'streaming';
      state.repaint();
      let done = false;
      const response = await request('chat', {id:turn.id, text:prompt, ...(model ? {provider:model.provider, model:model.id} : {})}, true);
      await readEvents(response, event => {
        if (event.type === 'text') turn.text += event.text ?? '';
        if (event.type === 'message') turn.text = event.text ?? '';
        if (event.type === 'tool') turn.tool = event.text ?? '';
        if (event.type === 'error') throw new Error(event.error ?? 'Could not complete the request.');
        if (event.type === 'done') { done = true; outcome.aborted = event.reason === 'aborted'; }
        state.repaint?.(turn);
      });
      if (!done) throw new Error('The connection ended before OMP reported completion. Reopen the session to check its current state.');
    } catch (error) {
      if (!drafts.has(turn.id)) drafts.set(turn.id, prompt);
      outcome.error = error;
    } finally {
      turn.phase = 'saving';
      state.repaint?.();
      if (turn.id) {
        try { outcome.detail = await readDetail(turn.id); }
        catch { outcome.syncFailed = true; }
      }
      state.active = null;
      state.repaint?.(turn, outcome);
    }
  }
  async function stop() {
    const active = ownTurn();
    if (active) active.stopping = true;
    else stopPending = true;
    updateControls();
    try {
      await request('sessions', {type:'stop', id});
      if (current()) {
        flash('Stopped');
        if (!active) void hydrateDetail();
      }
    } catch (error) {
      if (active) active.stopping = false;
      else stopPending = false;
      state.repaint?.();
      if (current()) flash(error, true);
    }
  }
  async function branch(index, regenerate = false) {
    if (operation) return;
    const message = messages[index], model = selectedModel();
    operation = true;
    updateControls();
    try {
      const result = await request('sessions', {type:'fork', id, ...(message ? {beforeMessageId:message.id} : {})});
      if (!current()) return;
      if (message) drafts.set(result.session.id, message.text);
      if (regenerate) state.regenerate = {id:result.session.id, model};
      location.hash = chatLink(result.session.id);
    } catch (error) {
      if (current()) flash(error, true);
    } finally {
      operation = false;
      if (current()) updateControls();
    }
  }

  root.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button === jump) {
      transcript.scrollTop = transcript.scrollHeight;
      transcript.focus({preventScroll:true});
    }
    if (button.id === 'new-chat') {
      drafts.delete(null);
      if (id) location.hash = chatLink(null);
      else { refreshDraft(); textarea.focus(); }
    }
    if (button.id === 'stop') void stop();
    if (button.id === 'fork') void branch();
    if (button === retryDetail) void hydrateDetail();
    if (button === retryModel) void hydrateCatalog();
    if (button.hasAttribute('data-retry-recent')) void hydrateRecent();
    if (button.dataset.branch) void branch(Number(button.dataset.index), button.dataset.branch === 'regenerate');
    if (button.hasAttribute('data-copy') || button.hasAttribute('data-copy-code')) {
      const value = button.hasAttribute('data-copy') ? messages[Number(button.dataset.copy)]?.text : button.closest('.chat-code').querySelector('code').textContent;
      try { await navigator.clipboard.writeText(value ?? ''); if (current()) flash('Copied'); }
      catch (error) { if (current()) flash(error, true); }
    }
  });
  recent.addEventListener('toggle', () => { if (recent.open && current()) void hydrateRecent(Boolean(recentList.childNodes.length)); });
  root.addEventListener('pointerdown', event => { if (recent.open && !recent.contains(event.target)) recent.open = false; });
  recent.addEventListener('keydown', event => {
    if (event.key === 'Escape' && recent.open) { recent.open = false; recent.querySelector('summary').focus(); }
  });
  transcript.addEventListener('scroll', updateJump, {passive:true});
  textarea.addEventListener('input', () => { drafts.set(id, textarea.value); });
  textarea.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  picker.addEventListener('click', () => {
    if (!picker.disabled) query('#chat-model-menu').hidden ? openModelMenu() : closeModelMenu();
  });
  picker.addEventListener('keydown', event => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      openModelMenu();
    } else if (event.key === 'Escape') closeModelMenu();
  });
  query('#chat-model-menu').addEventListener('keydown', event => {
    const menu = event.currentTarget, options = [...menu.querySelectorAll('[role="option"]')];
    const at = options.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') { event.preventDefault(); options[Math.min(at + 1, options.length - 1)]?.focus(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); options[Math.max(at - 1, 0)]?.focus(); }
    else if (event.key === 'Home') { event.preventDefault(); options[0]?.focus(); }
    else if (event.key === 'End') { event.preventDefault(); options.at(-1)?.focus(); }
    else if (event.key === 'Escape') { event.preventDefault(); closeModelMenu(true); }
    else if (event.key === 'Tab') closeModelMenu();
  });
  root.addEventListener('pointerdown', event => { if (!event.target.closest('.chat-model-area')) closeModelMenu(); });
  root.addEventListener('focusout', event => { if (!root.querySelector('.chat-model-area')?.contains(event.relatedTarget)) closeModelMenu(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!sendButton.disabled && textarea.value.trim()) {
      textarea.focus({preventScroll:true});
      void submit(selectedModel());
    }
  });
  refreshDraft();
  state.repaint();
  if (models.length) updatePicker();
  void hydrateCatalog();
  if (id) void hydrateDetail();
}
