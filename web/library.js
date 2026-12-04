const RESOURCE_PAGES = {
  skills: { title: 'Skills', intro: 'Manage reusable skills stored under the agent skills directory.', noun: 'skill' },
  agents: { title: 'Agents', intro: 'Manage Markdown agent definitions available to OMP tasks.', noun: 'agent' },
  'hooks-pre': { title: 'Hooks', intro: 'Manage hooks that run before a tool call.', noun: 'hook' },
  'hooks-post': { title: 'Hooks', intro: 'Manage hooks that run after a tool call.', noun: 'hook' },
  extensions: { title: 'Extensions', intro: 'Manage local OMP extension modules.', noun: 'extension' },
  tools: { title: 'Tools', intro: 'Manage custom tool definitions.', noun: 'tool' },
};

const riskTone = risk => risk === 'high' ? 'danger' : risk === 'medium' ? 'warning' : 'success';

function bytes(value) {
  if (!Number.isFinite(value)) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function time(value, language) {
  return Number.isFinite(value) ? new Intl.DateTimeFormat(language(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '';
}

export async function renderPromptsPage(ctx) {
  const { commit, request, view, head, panel, btn, tag, e, label, flash, language } = ctx;
  const { prompts } = await request('prompts');
  const list = prompts.map((prompt, index) => `<button type="button" class="library-item" data-prompt-index="${index}">
      <span class="library-item-copy"><strong>${label(prompt.label)}</strong><small>${label(prompt.description)}</small></span>
      <span class="status-dot ${prompt.exists ? '' : 'muted-dot'}"></span>
    </button>`).join('');
  if (!(await commit(head('prompts', 'System prompts', 'Edit the global Markdown files OMP loads into every session.', btn('Refresh', 'refresh-prompts')) +
    panel('', `<div class="library-split"><div class="library-list" aria-label="${label('System prompts')}">${list}</div><div id="prompt-editor" class="library-editor"></div></div>`)))) return;

  let selected = 0;
  function draw() {
    const prompt = prompts[selected];
    view.querySelectorAll('[data-prompt-index]').forEach((item, index) => {
      item.setAttribute('aria-current', String(index === selected));
    });
    const editor = view.querySelector('#prompt-editor');
    editor.innerHTML = `<div class="library-toolbar">
        <div class="library-title"><strong>${label(prompt.label)}</strong>${tag(prompt.risk, riskTone(prompt.risk))}${prompt.exists ? '' : tag('Not created')}</div>
        <div class="actions">${btn('Save', 'save-prompt', 'primary')}</div>
      </div>
      <textarea id="prompt-content" class="library-code" rows="22" spellcheck="false" aria-label="${label(prompt.label)}">${e(prompt.content ?? '')}</textarea>
      <div class="library-foot"><code>${e(prompt.path)}</code><small>${prompt.exists ? bytes(prompt.size) : ''}</small></div>`;
    editor.querySelector('#save-prompt').addEventListener('click', async event => {
      const button = event.currentTarget;
      const content = editor.querySelector('#prompt-content').value;
      button.disabled = true;
      try {
        const updated = await request('prompts', { action: 'save', key: prompt.key, content, revision: prompt.revision });
        Object.assign(prompt, updated);
        draw();
        flash('Saved');
      } catch (error) { flash(error, true); }
      finally { button.disabled = false; }
    });
  }
  ctx.bind('[data-prompt-index]', (_event, index) => { selected = index; draw(); });
  ctx.reveal('#refresh-prompts', () => ctx.render());
  draw();
}

export async function renderResourcePage(ctx, kind) {
  const { commit, request, view, head, panel, btn, tag, input, textInput, overlay, confirm, e, label, flash } = ctx;
  const meta = RESOURCE_PAGES[kind];
  const result = await request(`resources?kind=${encodeURIComponent(kind)}`);
  const entries = result.entries ?? [];
  const createButton = btn('New', 'new-resource', 'primary', 'plus');
  const tabs = kind.startsWith('hooks-') ? `<div class="tabs">${['pre', 'post'].map(type =>
    `<a href="#hooks?type=${type}" ${kind === `hooks-${type}` ? 'aria-current="page"' : ''}>${label(type === 'pre' ? 'Before tool' : 'After tool')}</a>`).join('')}</div>` : '';
  if (!(await commit(head(kind.startsWith('hooks-') ? 'hooks' : kind, meta.title, meta.intro, createButton) + tabs +
    panel('', `<div class="library-split">
      <div class="library-list-wrap"><div class="library-search"><input type="search" id="resource-search" placeholder="${label('Filter files')}" aria-label="${label('Filter files')}"></div><div id="resource-items" class="library-list"></div></div>
      <div id="resource-editor" class="library-editor"><p class="empty">${label('Select a file to edit.')}</p></div>
    </div>`)))) return;

  let selected = null;
  function drawList() {
    const term = view.querySelector('#resource-search').value.trim().toLowerCase();
    const matches = entries.filter(entry => entry.name.toLowerCase().includes(term));
    const host = view.querySelector('#resource-items');
    host.innerHTML = matches.map((entry, index) => `<button type="button" class="library-item" data-resource-index="${entries.indexOf(entry)}">
        <span class="library-item-copy"><strong>${e(entry.name)}</strong><small>${e(entry.summary ?? '')}</small></span>
        <span class="library-item-meta">${bytes(entry.size)}</span>
      </button>`).join('') || `<p class="empty">${label('No files yet.')}</p>`;
    ctx.bind('[data-resource-index]', async (_event, index) => { await select(index); }, host);
    host.querySelectorAll('[data-resource-index]').forEach(item => item.setAttribute('aria-current', String(Number(item.dataset.resourceIndex) === selected)));
  }
  async function select(index) {
    selected = index;
    drawList();
    const entry = entries[index];
    const editor = view.querySelector('#resource-editor');
    editor.innerHTML = `<p class="route-progress" role="status">${label('Reading file…')}</p>`;
    try {
      const data = await request(`resource?kind=${encodeURIComponent(kind)}&name=${encodeURIComponent(entry.name)}`);
      editor.innerHTML = `<div class="library-toolbar">
          <div class="library-title"><strong>${e(entry.name)}</strong></div>
          <div class="actions">${btn('Delete', 'delete-resource', 'danger quiet')}${btn('Save', 'save-resource', 'primary')}</div>
        </div>
        <textarea id="resource-content" class="library-code" rows="22" spellcheck="false" aria-label="${e(entry.name)}">${e(data.content)}</textarea>
        <div class="library-foot"><code>${e(data.path)}</code><small>${bytes(data.size)} · ${e(time(data.modified, ctx.language))}</small></div>`;
      editor.querySelector('#save-resource').addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const updated = await request('resources', { action: 'save', kind, name: entry.name, content: editor.querySelector('#resource-content').value, revision: data.revision });
          Object.assign(entry, updated);
          selected = entries.indexOf(entry);
          await select(selected);
          flash('Saved');
        } catch (error) { flash(error, true); }
        finally { button.disabled = false; }
      });
      editor.querySelector('#delete-resource').addEventListener('click', () => {
        confirm('Delete file?', entry.name, async () => {
          await request('resources', { action: 'delete', kind, name: entry.name, revision: data.revision });
          entries.splice(entries.indexOf(entry), 1);
          selected = null;
          drawList();
          editor.innerHTML = `<p class="empty">${label('Select a file to edit.')}</p>`;
          flash('Deleted');
        }, 'Delete');
      });
    } catch (error) {
      editor.innerHTML = `<p class="notice" role="alert">${e(ctx.errorText(error))}</p>`;
    }
  }
  view.querySelector('#resource-search').addEventListener('input', drawList);
  ctx.reveal('#new-resource', () => {
    const isSkill = kind === 'skills';
    overlay(`New ${meta.noun}`, `<div class="form-grid">${input('Name', textInput('name', '', `required maxlength="80" placeholder="${isSkill ? 'my-skill' : `my-${meta.noun}.ts`}"`))}${input('Initial content', `<textarea name="content" rows="10" spellcheck="false">${e(isSkill ? '---\ndescription: \n---\n\n# New skill\n' : '')}</textarea>`)}</div>`, async form => {
      await request('resources', { action: 'create', kind, name: form.name, content: form.content });
      flash('Created');
      await ctx.render();
    }, 'Create');
  });
  drawList();
  if (entries.length) await select(0);
}

export async function renderKeybindingsPage(ctx) {
  const { commit, request, view, head, panel, btn, input, textInput, overlay, confirm, tag, e, label, flash } = ctx;
  const data = await request('keybindings');
  const rows = data.bindings.map((binding, index) => `<div class="keybinding-row" data-binding-index="${index}">
      <div class="keybinding-copy"><code>${e(binding.action)}</code>${binding.disabled ? tag('Disabled') : ''}</div>
      <div class="keybinding-chords">${binding.chords.length ? binding.chords.map(chord => `<kbd>${e(chord)}</kbd>`).join('') : `<span class="muted">${label('Disabled')}</span>`}</div>
      <div class="actions">${btn('Edit', `data-binding-edit="${index}"`, 'quiet')}${btn('Reset', `data-binding-remove="${index}"`, 'quiet danger')}</div>
    </div>`).join('');
  if (!(await commit(head('keybindings', 'Keybindings', 'Override keyboard shortcuts for the OMP terminal. Changes apply to new sessions.', btn('Add keybinding', 'add-keybinding', 'primary', 'plus')) +
    `<div class="notice"><span>${label('Configuration file')}</span><code>${e(data.path)}</code></div>` +
    panel('', `<p class="muted">${label('A binding can contain one chord or a comma-separated list. An empty list disables the action.')}</p><div class="keybinding-list">${rows || `<p class="empty">${label('No overrides yet.')}</p>`}</div>`)))) return;

  const editor = (binding) => {
    overlay(binding ? 'Edit keybinding' : 'Add keybinding', `<div class="form-grid">
        ${input('Action', textInput('action', binding?.action, `required maxlength="160"${binding ? ' readonly' : ''} placeholder="app.plan.toggle"`))}
        ${input('Chords', textInput('chords', binding?.chords.join(', '), 'maxlength="400" placeholder="Ctrl+Shift+P, Alt+P"'), 'Separate chords with commas.')}
      </div>`, async form => {
        const chords = form.chords.split(',').map(value => value.trim()).filter(Boolean);
        await request('keybindings', { op: 'set', action: form.action.trim(), chords, revision: data.revision });
        flash('Saved');
        await ctx.render();
      });
  };
  ctx.reveal('#add-keybinding', () => editor(null));
  ctx.bind('[data-binding-edit]', (_event, index) => editor(data.bindings[index]));
  ctx.bind('[data-binding-remove]', (_event, index) => {
    const binding = data.bindings[index];
    confirm('Reset keybinding?', binding.action, async () => {
      await request('keybindings', { op: 'remove', action: binding.action, revision: data.revision });
      flash('Reset');
      await ctx.render();
    }, 'Reset');
  });
}

export async function renderMemoryPage(ctx) {
  const { commit, request, view, head, panel, input, select, tag, e, label, flash } = ctx;
  const catalog = await request('native-settings');
  const group = catalog.groups.find(item => item.id === 'memory');
  const entry = group?.entries.find(item => item.key === 'memory.backend');
  if (!entry) {
    await commit(head('memory', 'Memory', 'Choose how OMP stores and recalls memory.') + `<p class="notice">${label('The memory backend setting is not available in this OMP version.')}</p>`);
    return;
  }
  const current = entry.value ?? entry.defaultValue ?? 'off';
  if (!(await commit(head('memory', 'Memory', 'Choose how OMP stores and recalls memory.') +
    panel('Memory backend', `<div class="inline-fields">${input('Backend', select('memory-backend', entry.options.map(option => [option, option]), current, 'id="memory-backend"'))}${tag(entry.configured ? 'Configured' : 'OMP default')}</div><p class="muted">${label(entry.description)}</p>`)))) return;
  view.querySelector('[name=memory-backend]').addEventListener('change', async event => {
    const control = event.currentTarget;
    control.disabled = true;
    try {
      await request('native-settings', { revision: catalog.revision, key: 'memory.backend', action: 'set', value: control.value });
      flash('Saved');
      await ctx.render();
    } catch (error) { flash(error, true); control.disabled = false; }
  });
}
