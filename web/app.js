import { t, errorText, language, languageKey, pref, themeKey } from './i18n.js';
import { icon } from './icons.js';
import { renderChat } from './chat.js';
import { createNativeSettingsPanel } from './native-settings.js';
import { renderMcpSettings } from './mcp-settings.js';
import { renderPromptsPage, renderResourcePage, renderKeybindingsPage, renderMemoryPage } from './library.js';

const view = document.querySelector('#view');
const sidebar = document.querySelector('#sidebar');
const topbar = document.querySelector('#topbar');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
const pages = { dashboard:'Overview', chat:'Chat', sessions:'Sessions', workspaces:'Workspaces', providers:'Providers', models:'Models', roles:'Model roles', endpoints:'Endpoints', prompts:'System prompts', skills:'Skills', agents:'Agents', hooks:'Hooks', extensions:'Extensions', tools:'Tools', mcp:'MCP servers', plugins:'Plugins', memory:'Memory', keybindings:'Keybindings', backups:'Backups', settings:'Settings' };
const groups = { Workspace:['dashboard','chat','sessions','workspaces'], Configuration:['providers','models','roles','endpoints','prompts'], Resources:['skills','agents','hooks','extensions','tools','mcp'], System:['plugins','memory','keybindings','backups','settings'] };
const fragment = new URLSearchParams(location.hash.startsWith('#key=') ? location.hash.slice(1) : '');
if (/^[a-f0-9]{64}$/.test(fragment.get('key') ?? '')) {
  sessionStorage.setItem('pi-webui:key', fragment.get('key'));
  history.replaceState(null, '', '/');
}
const key = sessionStorage.getItem('pi-webui:key');
let renderId = 0;
let displayedRoute;
let toastTimer;
let toastExitTimer;
let pluginLog = '';
let scope = 'global';
let showHiddenSessions = false;
const chatState = { draft:'', model:'', active:null };

export const e = value => String(value ?? '').replace(/[&<>"']/g, a => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[a]));
const label = key => e(t(key));
const btn = (text, id, style = '', glyph = '') => `<button type="button" class="button ${style}" ${id.startsWith('data-') ? id : `id="${e(id)}"`}>${glyph ? icon(glyph) : ''}${label(text)}</button>`;
const option = (value, text, current) => `<option value="${e(value)}" ${value === current ? 'selected' : ''}>${e(text)}</option>`;
const disabled = text => `<div class="notice">${label(text)}</div>`;
const empty = (text = 'No items yet') => `<div class="empty">${label(text)}</div>`;
const panel = (title, html, extra = '') => `<section class="panel ${extra}">${title ? `<h2>${label(title)}</h2>` : ''}${html}</section>`;
const head = (page, title, description, actions = '') => `<header class="page-head"><div><div class="eyebrow">${icon(page)}${label(pages[page])}</div><h1>${label(title)}</h1>${description ? `<p class="lede">${label(description)}</p>` : ''}</div><div class="actions">${actions}</div></header>`;
const formatDate = v => v && Number.isFinite(new Date(v).valueOf()) ? new Intl.DateTimeFormat(language(), {dateStyle:'medium', timeStyle:'short'}).format(new Date(v)) : t('Not reported');
const fmt = v => v == null ? t('Not reported') : typeof v === 'number' ? new Intl.NumberFormat(language()).format(v) : typeof v === 'boolean' ? t(v ? 'Enabled' : 'Disabled') : t(String(v));
const tag = (text, tone = '') => `<span class="tag ${tone}">${label(text)}</span>`;
const table = (headers, rows, message) => rows.length ? `<div class="table-wrap"><table><thead><tr>${headers.map(s => `<th scope="col">${label(s)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(s => `<td>${s}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : empty(message);
const input = (text, body, help = '') => `<label><span>${label(text)}</span>${body}${help ? `<small class="muted">${label(help)}</small>` : ''}</label>`;
const textInput = (name, value, extra = '') => `<input name="${e(name)}" value="${e(value)}" ${extra}>`;
const jsonInput = (name, data = {}) => `<textarea class="json-input" name="${e(name)}" rows="5" spellcheck="false">${e(JSON.stringify(data, null, 2))}</textarea>`;
const select = (name, opts, current, extra = '') => `<select name="${e(name)}" ${extra}>${opts.map(o => option(o[0], o[1], current)).join('')}</select>`;
const link = (text, href, glyph = '') => `<a class="button" href="${e(href)}">${glyph ? icon(glyph) : ''}${label(text)}</a>`;
const chatLink = id => `#chat${id ? `?id=${encodeURIComponent(id)}` : ''}`;
const reveal = (selector, handler, root = view) => root.querySelector(selector)?.addEventListener('click', handler);
const bind = (selector, handler, root = view) => root.querySelectorAll(selector).forEach((el, i) => el.addEventListener('click', ev => handler(ev, i)));
const change = (selector, handler, root = view) => root.querySelector(selector)?.addEventListener('change', handler);
const activeRoute = (path, id) => `<a href="#${path}" data-route="${path}"${path === id ? ' aria-current="page"' : ''}>${icon(path)}<span>${label(pages[path])}</span></a>`;

async function request(path, body, stream = false) {
  const res = await fetch(`/api/${path}`, { method:body === undefined ? 'GET' : 'POST',
    headers:{Authorization:`Bearer ${key ?? ''}`, ...(body === undefined ? {} : {'Content-Type':'application/json'})},
    ...(body === undefined ? {signal:AbortSignal.timeout(path === 'models' ? 45_000 : 20_000)} : {body:JSON.stringify(body)}) });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw Object.assign(new Error(payload.error ?? 'Could not complete the request.'), {status:res.status});
  }
  return stream ? res : res.json();
}
function flash(text, error = false) {
  clearTimeout(toastTimer);
  clearTimeout(toastExitTimer);
  const wasHidden = toast.hidden;
  toast.textContent = error ? errorText(text) : t(text);
  toast.dataset.type = error ? 'error' : 'success';
  toast.hidden = false;
  if (wasHidden) requestAnimationFrame(() => toast.classList.add('toast-show'));
  else toast.classList.add('toast-show');
  const hide = () => {
    toast.classList.remove('toast-show');
    toastExitTimer = setTimeout(() => { toast.hidden = true; }, 220);
  };
  toastTimer = setTimeout(hide, error ? 7500 : 3600);
}
function applyTheme() {
  const selected = pref(themeKey, ['light','dark']);
  document.documentElement.dataset.theme = selected === 'system' ? (systemTheme.matches ? 'dark' : 'light') : selected;
}
function shell(page) {
  const theme = pref(themeKey, ['light','dark']);
  document.documentElement.lang = language() === 'zh' ? 'zh-CN' : 'en';
  document.querySelector('#skip-link').textContent = t('Skip to content');
  document.querySelector('#skip-link').onclick = event => { event.preventDefault(); view.focus(); };
  document.title = `${t(pages[page])} · OMP WebUI`;
  sidebar.innerHTML = `<a href="#dashboard" class="brand"><span class="brand-mark">${icon('brand')}</span><span><strong>OMP WebUI</strong><small>${label('Local workspace')}</small></span></a><nav>${Object.entries(groups).map(([group, links]) => `<div class="nav-group"><span>${label(group)}</span>${links.map(link => activeRoute(link, page)).join('')}</div>`).join('')}</nav><div class="sidebar-footer"><span class="status-dot"></span>${label('Local workspace')}</div>`;
  topbar.innerHTML = `<div class="breadcrumbs"><button class="button icon-button menu-toggle" id="toggle" type="button" aria-controls="sidebar" aria-expanded="false" aria-label="${label('Toggle navigation')}">${icon('menu')}</button><span>OMP WebUI</span><span aria-hidden="true">/</span><strong>${label(pages[page])}</strong></div><div class="top-actions"><span id="route-spinner" class="route-spinner" hidden aria-hidden="true"></span><button id="theme" class="button icon-button quiet" type="button" aria-label="${label('Change theme')}: ${label(theme === 'dark' ? 'Dark' : theme === 'light' ? 'Light' : 'System')}" title="${label('Change theme')}">${icon(theme === 'dark' ? 'moon' : theme === 'light' ? 'sun' : 'monitor')}</button><button id="refresh" class="button icon-button quiet" type="button" aria-label="${label('Refresh')}" title="${label('Refresh')}">${icon('refresh')}</button></div>`;
  reveal('#toggle', ev => { const open = sidebar.classList.toggle('open'); ev.currentTarget.setAttribute('aria-expanded', String(open)); }, topbar);
  reveal('#theme', ev => {
    localStorage.setItem(themeKey, {system:'light', light:'dark', dark:'system'}[theme]);
    applyTheme();
    shell(page);
    topbar.querySelector('#theme').focus();
  }, topbar);
  reveal('#refresh', render, topbar);
}
function overlay(title, fields, onSubmit, submit = 'Save') {
  if (dialog.open) dialog.close();
  const active = document.activeElement;
  dialog.innerHTML = `<form><div class="dialog-body"><h2 id="dialog-title">${label(title)}</h2>${fields}<p class="notice" role="alert" hidden></p></div><div class="dialog-actions"><button type="button" class="button" data-cancel>${label('Cancel')}</button><button type="submit" class="button primary">${label(submit)}</button></div></form>`;
  const form = dialog.querySelector('form');
  const dismiss = () => dialog.close();
  dialog.addEventListener('close', () => active?.isConnected && active.focus(), {once:true});
  dialog.querySelector('[data-cancel]').onclick = dismiss;
  dialog.onclick = ev => { if (ev.target === dialog) dismiss(); };
  form.onsubmit = async ev => {
    ev.preventDefault();
    const submitBtn = form.querySelector('[type=submit]');
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    try { await onSubmit(Object.fromEntries(new FormData(form))); dismiss(); }
    catch (error) { const message = form.querySelector('[role=alert]'); message.textContent = errorText(error); message.hidden = false; }
    finally { submitBtn.disabled = false; }
  };
  dialog.showModal();
}
function confirm(title, description, action, submit = 'Confirm') {
  overlay(title, `<p>${label(description)}</p>`, action, submit);
}
function parseJSON(value) {
  let parsed;
  try { parsed = JSON.parse(value); } catch { /* handled below */ }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Advanced fields must be a JSON object.');
  return parsed;
}
async function mutate(path, body, message = 'Saved') {
  const result = await request(path, body);
  flash(message);
  return result;
}
const configRead = s => request(`config?scope=${encodeURIComponent(s)}`);

async function dashboard(commit) {
  const [state, conf] = await Promise.all([request('status'),configRead('global')]);
  const entries = [
    ['Providers', 'providers', conf.modelsError ? null : conf.providers.length],
    ['Models', 'models', conf.modelsError ? null : conf.providers.reduce((sum,p) => sum + p.models.length, 0)],
    ...(state.omp ? [['Model roles','roles'],['System prompts','prompts'],['MCP servers','mcp']] : []),
    ['Workspaces','workspaces'],['Skills','skills'],['Agents','agents'],['Hooks','hooks'],['Extensions','extensions'],['Tools','tools'],
    ...(state.omp ? [['Plugins','plugins'],['Memory','memory'],['Keybindings','keybindings']] : []),
    ['Settings','settings'],['Backups','backups'],
  ];
  if (!(await commit(head('dashboard','Your OMP workspace','Manage your local configuration and conversations.',state.omp ? link('New chat','#chat','plus') : '') +
    `<p class="workspace-path">${icon('folder')}<code>${e(state.cwd)}</code>${tag(state.omp ? 'OMP' : 'Pi')}</p>` +
    panel('Configuration', `<nav class="list overview-links" aria-label="${label('Configuration')}">${entries.map(([title,route,count]) => `<a class="row" href="#${route}"><span>${icon(route)}${label(title)}</span><span>${count === undefined || count === null ? '' : e(fmt(count))}${icon('arrow')}</span></a>`).join('')}</nav>`) +
    (state.omp ? panel('Recent conversations',`<div id="recent-overview" class="list"></div><div>${link('Open sessions','#sessions','arrow')}</div>`) : ''))) )return;
  const recent = view.querySelector('#recent-overview');
  if (!recent) return;
  try {
    const {sessions} = await request('sessions');
    if (recent.isConnected) recent.innerHTML = sessions.slice(0,5).map(s => `<a class="row" href="${e(chatLink(s.id))}"><span>${icon('chat')}${e(s.title || t('Conversation'))}</span><small class="muted">${e(formatDate(s.updatedAt))}</small></a>`).join('') || empty('No conversation history yet.');
  } catch (error) { if (recent.isConnected) recent.textContent = errorText(error); }
}

function providerEditor(conf, item) {
  const current = item?.data ?? {};
  const protocols = (conf.protocols ?? []).map(p => [p,p]);
  const fields = `<div class="form-grid">${input('Provider ID',textInput('id',item?.id, 'required maxlength="80"'))}${input('Protocol',select('api',[['',t('Inherited')],...protocols],current.api ?? ''))}${input('Base URL',textInput('baseUrl',current.baseUrl,'type="url" placeholder="https://gateway.example/v1"'))}${!item ? input('Initial model ID',textInput('model','','required maxlength="240"')) : ''}${input('Authentication',select('auth',[['',t('Keep current')],['none',t('No authentication')],['key',t('API key')]],''))}${input('Replace API key',textInput('apiKey','','type="password" autocomplete="new-password"'),'Leave the key blank to keep the stored value.')}</div>${item ? input('Advanced fields',jsonInput('advanced'), 'Only submitted fields are applied. A null value removes an optional field.') : ''}${input('Confirm endpoint or authentication changes','<input type="checkbox" name="confirm">','A different endpoint may receive saved credentials.')}`;
  overlay(item ? 'Edit provider' : 'Add provider',fields,async form => {
    const data = item ? parseJSON(form.advanced) : {};
    if (!item || form.api !== (current.api ?? '')) data.api = form.api || null;
    if (!item || form.baseUrl !== (current.baseUrl ?? '')) data.baseUrl = form.baseUrl || null;
    if (form.auth && conf.isOmp) data.auth = form.auth === 'none' ? 'none' : 'apiKey';
    if (form.auth === 'none' && !conf.isOmp) data.apiKey = 'dummy';
    if (form.apiKey && form.auth !== 'none') data.apiKey = form.apiKey;
    await mutate('config',{action:'provider-save',scope:'global',revision:conf.revision,id:form.id,previous:item?.id,data,model:form.model,confirmEndpointChange:form.confirm === 'on'});
    await render();
  });
}
function modelEditor(conf, provider, item, endpointOnly = false) {
  const current = item?.data ?? {};
  const options = conf.providers.map(p => [p.id,p.id]);
  const protocols = (conf.protocols ?? []).map(p => [p,p]);
  overlay(endpointOnly ? 'Edit endpoint' : item ? 'Edit model' : 'Add model', `<div class="form-grid">${item ? '' : input('Provider',select('provider',options,provider,'required'))}${endpointOnly ? '' : input('Model ID',textInput('id',item?.id,'required maxlength="240"'))}${endpointOnly ? '' : input('Display name',textInput('name',current.name,'maxlength="240"'))}${input('Protocol',select('api',[['',t('Inherited')],...protocols],current.api ?? ''))}${input('Override URL',textInput('baseUrl',current.baseUrl,'type="url"'))}${endpointOnly ? '' : input('Context window',textInput('contextWindow',current.contextWindow,'type="number" min="1"')) + input('Maximum output tokens',textInput('maxTokens',current.maxTokens,'type="number" min="1"')) + input('Image input',select('input',[['',t('Inherited')],['text','Text'],['image','Text + image']],current.input ? current.input.includes('image') ? 'image' : 'text' : '')) + input('Reasoning',select('reasoning',[['',t('Inherited')],['true',t('Enabled')],['false',t('Disabled')]],current.reasoning == null ? '' : String(current.reasoning)))}</div>${input('Advanced fields',jsonInput('advanced'), 'Only submitted fields are applied. A null value removes an optional field.')}${input('Confirm endpoint or authentication changes','<input type="checkbox" name="confirm">','A different endpoint may receive saved credentials.')}`, async form => {
    const data = parseJSON(form.advanced);
    for (const field of ['name','baseUrl','api','contextWindow','maxTokens','input','reasoning']) {
      if (!(field in form)) continue;
      const raw = form[field];
      const value = !raw ? null : ['contextWindow','maxTokens'].includes(field) ? Number(raw) : field === 'reasoning' ? raw === 'true' : field === 'input' ? ['text',...(raw === 'image' ? ['image'] : [])] : raw;
      if (JSON.stringify(value) !== JSON.stringify(current[field] ?? null)) data[field] = value;
    }
    await mutate('config',{action:'model-save',scope:'global',revision:conf.revision,provider:item ? provider : form.provider,id:form.id ?? item.id,previous:item?.id,data,confirmEndpointChange:form.confirm === 'on'});
    await render();
  });
}
async function configured(commit, page) {
  const [conf, status] = await Promise.all([configRead('global'),request('status')]);
  conf.isOmp = status.omp;
  const rows = conf.providers.flatMap(p => p.models.map(m => ({p,m})));
  const title = {providers:'Configured providers',models:'Configured models',endpoints:'Endpoint mappings'}[page];
  const intro = {providers:'Manage user-defined providers in OMP’s model configuration.',models:'Edit model definitions and choose the default for each supported scope.',endpoints:'OMP uses provider URLs and optional per-model overrides, not a separate endpoint registry.'}[page];
  const header = head(page,title,intro,conf.revision && !conf.modelsError ? (page === 'providers' ? btn('Add provider','add','primary','plus') : page === 'models' && conf.providers.length ? btn('Add model','add','primary','plus') : '') : '');
  const actions = (edit, del) => `<div class="actions">${btn(edit,'data-edit','quiet')}${del ? btn('Delete','data-delete','danger quiet') : ''}</div>`;
  let content = '';
  const providerDisabled = id => conf.disabledProviderIds?.includes(id);
  if (page === 'providers') content = table(['Provider','Protocol','Base URL','Authentication','Models',...(status.omp ? ['Global provider setting'] : []),'Action'],conf.providers.map((p,i) => [
    `<strong>${e(p.id)}</strong>`,e(fmt(p.data.api)),e(fmt(p.data.baseUrl)),p.data.auth === 'none' ? label('No authentication') : p.hasKey ? tag('Key saved') : label('Not reported'),p.models.length,
    ...(status.omp ? [e(fmt(providerDisabled(p.id) === undefined ? null : !providerDisabled(p.id)))] : []),
    `<div class="actions">${btn('Edit','data-edit','quiet')}${conf.disabledProviderIds ? btn(providerDisabled(p.id) ? 'Enable globally' : 'Disable globally',`data-toggle-provider="${i}"`,'quiet') : ''}${btn('Delete','data-delete','danger quiet')}</div>`]));
  if (page === 'endpoints') content = table(['Provider','Model','Protocol','Effective URL','Action'],conf.providers.flatMap(p => [
    [e(p.id),label('Provider URL'),e(fmt(p.data.api)),e(fmt(p.data.baseUrl)),btn('Edit endpoint',`data-provider-edit="${e(p.id)}"`,'quiet')],
    ...p.models.map(m => [e(p.id),e(m.id),e(fmt(m.data.api ?? p.data.api)),e(fmt(m.data.baseUrl ?? p.data.baseUrl)),btn(m.data.baseUrl ? 'Edit endpoint' : 'Add model override',`data-model-edit="${e(rows.findIndex(x => x.m === m))}"`,'quiet')])]),'No configured endpoint in this scope.');
  if (page === 'models') content = table(['Model','Provider','Context window','Maximum output tokens','Action'],rows.map(({p,m})=>[
    `<strong>${e(m.data.name ?? m.id)}</strong><small class="muted">${e(m.id)}</small>`,e(p.id),e(fmt(m.data.contextWindow)),e(fmt(m.data.maxTokens)),actions('Edit',true)]));
  const catalog = page === 'models' && status.omp ? panel('Native model catalog', '<div id="model-catalog"></div>') : '';
  const path = `<div class="notice"><span>${label('Configuration file')}</span><code>${e(conf.path)}</code></div>`;
  if (!(await commit(header + path + (conf.modelsError ? disabled(conf.modelsError) : panel('',content)) + catalog))) return;
  reveal('#add', () => page === 'providers' ? providerEditor(conf) : modelEditor(conf,conf.providers[0]?.id));
  bind('[data-edit]', (_,i) => page === 'providers' ? providerEditor(conf,conf.providers[i]) : modelEditor(conf,rows[i].p.id,rows[i].m));
  bind('[data-toggle-provider]', (_, i) => {
    const provider = conf.providers[i];
    const enabled = providerDisabled(provider.id);
    const action = enabled ? 'Enable globally' : 'Disable globally';
    confirm(action, 'Project settings and path-specific rules can still apply.', async () => {
      await mutate('config', {action:'provider-toggle', id:provider.id, enabled, revision:conf.revision, settingsRevision:conf.settingsRevision});
      await render();
    }, action);
  });
  bind('[data-provider-edit]', ev => providerEditor(conf,conf.providers.find(p => p.id === ev.currentTarget.dataset.providerEdit)));
  bind('[data-model-edit]', ev => { const row = rows[Number(ev.currentTarget.dataset.modelEdit)]; modelEditor(conf,row.p.id,row.m,true); });
  bind('[data-delete]', (_,i) => {
    const p = page === 'providers';
    confirm(p ? 'Delete provider?' : 'Delete model?',p ? 'This removes the provider and all its configured models from the selected scope.' : 'The model definition will be removed from the selected scope.',async () => {
      await mutate('config',{action:p ? 'provider-delete' : 'model-delete',scope:'global',revision:conf.revision,id:p ? conf.providers[i].id : rows[i].m.id,provider:p ? undefined : rows[i].p.id});
      await render();
    },'Delete');
  });
  const section = view.querySelector('#model-catalog');
  if (section) {
    section.innerHTML = btn('Load available models','load-catalog') + '<p role="status" class="muted" hidden></p>';
    reveal('#load-catalog', async ev => {
      const button = ev.currentTarget;
      button.disabled = true;
      const feedback = section.querySelector('[role=status]');
      feedback.textContent = t('Loading models…');
      feedback.hidden = false;
      try {
        const {models = []} = await request('models');
        if (!section.isConnected) return;
        section.innerHTML = table(['Provider','Model','Action'], models.map((m,i) => [
          e(m.provider), `<strong>${e(m.name ?? m.id)}</strong><small class="muted">${e(m.id)}</small>`,
          conf.settingsError ? '—' : btn('Set as default', `data-default="${i}"`, 'quiet'),
        ]), 'No models in the catalog.');
        bind('[data-default]', ev => {
          const model = models[Number(ev.currentTarget.dataset.default)];
          const selector = `${model.provider}/${model.id}`;
          confirm('Set as default',selector,async () => {
            await mutate('config',{action:'settings-save',scope:'global',revision:conf.settingsRevision,data:{modelRoles:{default:selector}}});
            await render();
          });
        }, section);
      } catch (error) {
        if (!section.isConnected) return;
        button.disabled = false;
        feedback.textContent = errorText(error);
      }
    }, section);
  }
}

const scopeOptions = [['global','Global'],['project','Project']];
let roleScope = 'global';
async function modelRoles(commit) {
  const selected = roleScope;
  const globalRead = configRead('global');
  const [status,conf,global] = await Promise.all([request('status'),selected === 'global' ? globalRead : configRead(selected),globalRead]);
  const title = head('roles','Model roles','Assign model selectors to OMP roles and choose their rotation order.',status.omp && !conf.settingsError ? btn('Add role','add-role','primary','plus') : '');
  if (!status.omp) { await commit(title + disabled('This page requires Oh My Pi.')); return; }
  const controls = `<div class="inline-fields">${input('Scope',select('role-scope',scopeOptions.map(([id,text]) => [id,t(text)]),selected))}<code>${e(conf.settingsPath)}</code></div>`;
  const entries = Object.entries(conf.settings.modelRoles ?? {}).sort(([a],[b]) => a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b));
  const cycle = conf.settings.cycleOrder ?? (selected === 'project' ? global.settings.cycleOrder : undefined) ?? ['smol','default','slow'];
  const roleHint = selected === 'project' ? disabled('Only assignments in the project file are shown. Other roles may be inherited.') : '';
  const rows = table(['Role','Model selector','Action'],entries.map(([role,selector],i) => [
    `<code>${e(role)}</code>`,e(selector),`<div class="actions">${btn('Edit',`data-role-edit="${i}"`,'quiet')}${btn('Delete',`data-role-delete="${i}"`,'quiet danger')}</div>`,
  ]), 'No roles configured in this file.');
  const rotation = `<form id="rotation-form" class="stack">${input('Role order',textInput('order',cycle.join(', '),'maxlength="2000"'),'Separate role names with commas.')}${conf.settings.cycleOrder ? tag('Configured') : tag('Inherited')}<div class="actions"><button class="button primary" type="submit">${label('Save order')}</button>${conf.settings.cycleOrder ? btn('Use inherited order','reset-order','quiet') : ''}</div></form>`;
  const presets = conf.modelPresets ?? [];
  const presetPanel = selected === 'global' ? panel('Model presets', `<p class="muted">${label('Save assignments from this file as an OMP preset. Run /modelpreset switch in OMP to apply it to the running session.')}</p>${table(['Name','Roles','Action'],presets.map(({name,roleCount},i) => [
    `<code>${e(name)}</code>`,e(fmt(roleCount)),btn('Delete',`data-preset-delete="${i}"`,'danger quiet'),
  ]),'No global model presets.')}${entries.length ? `<div>${btn('Save as preset','add-preset')}</div>` : ''}`) : '';
  if (!(await commit(title + controls + roleHint + (conf.settingsError ? disabled(conf.settingsError) : panel('',rows) + panel('Role rotation',rotation) + presetPanel))) )return;
  change('[name=role-scope]',ev => { roleScope = ev.currentTarget.value; render(); });
  const save = async data => {
    await mutate('config',{action:'settings-save',scope:selected,revision:conf.settingsRevision,data});
    await render();
  };
  const edit = (role, value) => {
    const modelOptions = global.providers.flatMap(p => p.models.map(m => `${p.id}/${m.id}`));
    overlay(role ? 'Edit role' : 'Add role',`<div class="stack">${input('Role',textInput('role',role,`required maxlength="80" pattern="[A-Za-z][A-Za-z0-9_\\-]*"${role ? ' readonly' : ''}`))}${input('Model selector',textInput('selector',value,'list="role-models" maxlength="2048" required'),'Use provider/model, or a selector supported by OMP.')}
      <datalist id="role-models">${modelOptions.map(id => `<option value="${e(id)}"></option>`).join('')}</datalist></div>`, async form => {
      const name = form.role.trim();
      if (!role && entries.some(([key]) => key === name)) throw new Error('This role already exists.');
      await save({modelRoles:{[name]:form.selector.trim()}});
    });
  };
  const updatePreset = async (action,name) => {
    await mutate('config',{action,name,scope:'global',revision:conf.settingsRevision});
    await render();
  };
  reveal('#add-preset',() => overlay('Save as preset', input('Name',textInput('name','','required maxlength="80" pattern="[A-Za-z][A-Za-z0-9_\\-]*"')), f => updatePreset('preset-create',f.name)));
  bind('[data-preset-delete]',(_,i) => confirm('Delete model preset?',presets[i].name,() => updatePreset('preset-delete',presets[i].name),'Delete'));
  reveal('#add-role',() => edit());
  bind('[data-role-edit]',(_,i) => edit(...entries[i]));
  bind('[data-role-delete]',(_,i) => {
    const role = entries[i][0];
    confirm('Delete role?',role,() => save({modelRoles:{[role]:null}, ...(conf.settings.cycleOrder?.includes(role) ? {cycleOrder:cycle.filter(name => name !== role)} : {})}),'Delete');
  });
  reveal('#reset-order',() => confirm('Use inherited order','Remove the role order from this file.',() => save({cycleOrder:null})));
  const form = view.querySelector('#rotation-form');
  if (form) form.onsubmit = async ev => {
    ev.preventDefault();
    try { await save({cycleOrder:[...new Set(form.elements.order.value.split(',').map(s => s.trim()).filter(Boolean))]}); }
    catch (error) { flash(error,true); }
  };
}

async function sessions(commit) {
  const hidden = showHiddenSessions;
  const requestedWorkspace = new URLSearchParams(location.hash.split('?')[1] ?? '').get('workspace') ?? '';
  const [data, workspaceData] = await Promise.all([
    request(hidden ? 'sessions?hidden=1' : 'sessions?all=1'),
    hidden ? Promise.resolve({ workspaces:[] }) : request('workspaces').catch(() => ({ workspaces:[] })),
  ]);
  const { sessions, unavailable } = data;
  const workspaceRows = workspaceData.workspaces ?? [];
  const workspace = workspaceRows.some(item => item.cwd === requestedWorkspace) ? requestedWorkspace : '';
  const visibilityButton = btn(hidden ? 'View visible sessions' : 'View hidden sessions','toggle-hidden');
  const workspaceField = hidden || !workspaceRows.length ? '' : input('Workspace', select('workspace', [['',t('All workspaces')], ...workspaceRows.map(item => [item.cwd, item.current ? `${t('Current workspace')} · ${item.cwd}` : item.cwd])], workspace));
  if (!(await commit(head('sessions','Session history','Find conversations across workspaces and continue them with OMP.',unavailable ? '' : visibilityButton + link('New chat','#chat','plus')) + (unavailable ? disabled('This page requires Oh My Pi.') : panel('',`<div class="form-grid">${input('Search',textInput('q','','placeholder="'+label('Search by title, model, or directory')+'"'))}${workspaceField}${hidden ? '' : input('Source',select('origin',[['',t('All origins')],['web',t('Browser')],['terminal',t('Terminal')]],''))}${input('Date',select('days',[['',t('All dates')],['7',t('Last 7 days')],['30',t('Last 30 days')]],''))}</div><div id="matches"></div>`))))) return;
  if (unavailable) return;
  reveal('#toggle-hidden', async () => {
    showHiddenSessions = !hidden;
    await render();
    view.querySelector('#toggle-hidden')?.focus();
  });
  function draw() {
    const term = view.querySelector('[name=q]').value.trim().toLowerCase();
    const selectedWorkspace = view.querySelector('[name=workspace]')?.value ?? workspace;
    const origin = view.querySelector('[name=origin]')?.value;
    const days = Number(view.querySelector('[name=days]').value);
    const matches = sessions.filter(s => (!selectedWorkspace || s.cwd === selectedWorkspace) && (!origin || s.origin === origin) && (!days || new Date(s.updatedAt).valueOf() >= Date.now() - days * 864e5) && `${s.title} ${s.cwd ?? ''} ${s.model?.provider ?? ''} ${s.model?.id ?? ''}`.toLowerCase().includes(term));
    view.querySelector('#matches').innerHTML = table(['Session','Source','Model','Messages','Created','Last activity','Action'],matches.map(s => {
      const title = `<strong>${e(s.title || t('Conversation'))}</strong>`;
      const name = hidden ? title : `<a href="${e(chatLink(s.id))}">${title}</a>`;
      const actions = hidden ? btn('Restore session','data-unhide','quiet') : s.readOnly ? link('Open read-only',chatLink(s.id)) : `<div class="actions">${btn('Rename','data-rename','quiet')}${btn('Hide from WebUI','data-hide','quiet danger')}</div>`;
      return [`${name}<small class="muted">${e(s.cwd ?? '')}</small>`,tag(s.origin === 'terminal' ? 'Terminal' : s.readOnly ? 'Other workspace' : 'Browser'),e(s.model ? `${s.model.provider}/${s.model.id}` : t('Not reported')),e(fmt(s.messageCount)),e(formatDate(s.createdAt)),e(formatDate(s.updatedAt)),actions];
    }),hidden ? 'No hidden conversations.' : 'No conversation history yet.');
    bind('[data-unhide]', async (_,i) => {
      try { await mutate('sessions',{type:'unhide',id:matches[i].id}); await render(); }
      catch (error) { flash(error,true); }
    });
    const editable = matches.filter(s => s.origin !== 'terminal' && !s.readOnly);
    bind('[data-rename]',(_,i) => {
      const s = editable[i];
      overlay('Rename session',input('Name',textInput('title',s.title,'required maxlength="120"')),async f => { await mutate('sessions',{type:'rename',id:s.id,title:f.title}); await render(); });
    });
    bind('[data-hide]',(_,i) => confirm('Hide this conversation?','The native journal remains on disk.',async () => { await mutate('sessions',{type:'hide',id:editable[i].id}); await render(); },'Hide from WebUI'));
  }
  view.querySelector('[name=q]').addEventListener('input',draw);
  change('[name=workspace]',draw); change('[name=origin]',draw); change('[name=days]',draw); draw();
}

async function workspaces(commit) {
  const result = await request('workspaces');
  if (result.unavailable) { await commit(head('workspaces','Workspaces','Known workspaces from OMP session history.',) + disabled('This page requires Oh My Pi.')); return; }
  const rows = (result.workspaces ?? []).map((workspace, index) => {
    const path = workspace.cwd;
    const name = path.split('/').filter(Boolean).at(-1) ?? path;
    return [`<strong>${e(name)}</strong><small class="muted">${e(path)}</small>`, workspace.current ? tag('Current workspace') : '', e(fmt(workspace.count)), workspace.updatedAt ? e(formatDate(workspace.updatedAt)) : t('Not reported'), `<a class="button quiet" href="#sessions?workspace=${encodeURIComponent(path)}">${label('View sessions')}</a>`];
  });
  if (!(await commit(head('workspaces','Workspaces','Open sessions recorded across OMP workspaces. Other workspaces are read-only here.',) + panel('', table(['Workspace','State','Sessions','Last activity','Action'], rows, 'No workspaces reported.'))))) return;
}

async function plugins(commit) {
  const result = await request('plugins');
  const items = result.npm ?? [];
  const marketplace = result.marketplace ?? [];
  if (!(await commit(head('plugins','Manage OMP plugins','Install and update trusted packages through the native OMP CLI.',result.unavailable ? '' : btn('Install plugin','install','primary','plus')) + (result.unavailable ? disabled('This page requires Oh My Pi.') : panel('',table(['Name','Version','Source','Status','Action'],items.map((p,i)=>[`<strong>${e(p.name)}</strong><small>${e(p.description ?? '')}</small>`,e(fmt(p.version)),e(fmt(p.source)),e(fmt(p.enabled)),`<div class="actions">${btn('Details',`data-plugin="${i}"`,'quiet')}${p.manageable ? btn(p.enabled ? 'Disable plugin' : 'Enable plugin',`data-toggle-plugin="${i}"`,'quiet') + btn('Update',`data-update="${i}"`,'quiet') + btn('Uninstall',`data-uninstall="${i}"`,'quiet danger') : ''}</div>`]),'No installed plugins reported.')) + (marketplace.length ? panel('Marketplace plugins',table(['Name','Version','Scope','Status'],marketplace.map(p=>[e(p.id),e(fmt(p.version)),e(fmt(p.scope)),e(fmt(p.enabled))]))) : '') + disabled('Reload your terminal session to apply plugin changes.') + (pluginLog ? panel('Operation log',`<pre>${e(pluginLog)}</pre>`) : '')))) )return;
  const execute = async body => {
    const result = await request('plugins',{ ...body, confirmed:true });
    pluginLog = typeof result.output === 'string' ? t(result.output) : '';
    if (result.ok === false) { await render(); throw new Error(result.error ?? 'Could not complete the request.'); }
    flash('Updated');
    await render();
  };
  const sourceField = input('Package or GitHub source',textInput('source','','required maxlength="300" placeholder="npm:package@1.0.0"'));
  reveal('#install', () => overlay('Install plugin',`<p>${label('Plugin operations may download and run third-party code. Continue only for sources you trust.')}</p>${sourceField}`,f => execute({action:'install',target:f.source}),'Install plugin'));
  bind('[data-plugin]',async ev => {
    const p = items[Number(ev.currentTarget.dataset.plugin)];
    try {
      const data = await request('plugins',{action:'config',target:p.name});
      const settings = data.settings ?? [];
      overlay('Plugin settings',table(['Name','Type','Status','Details','Action'],settings.map((s,i)=>[
        e(s.key),e(fmt(s.type)),label(s.configured ? 'Configured' : 'Not reported'),
        s.secret ? label('Hidden') : e(fmt(s.value)),s.editable ? btn('Edit',`data-setting-edit="${i}"`,'quiet') : '',
      ])),() => {},'Close');
      bind('[data-setting-edit]',ev => {
        const setting = settings[Number(ev.currentTarget.dataset.settingEdit)];
        const choices = [['true',t('Enabled')],['false',t('Disabled')]];
        const field = setting.type === 'boolean' ? select('value',choices,String(setting.value)) : textInput('value',setting.value,'type="number" step="any" required');
        overlay('Edit plugin setting',`<p>${e(p.name)} · <code>${e(setting.key)}</code></p><p class="muted">${label('This writes the global setting. A project override may take precedence.')}</p>${input('Value',field)}`,async f => {
          await request('plugins',{action:'config-set',target:p.name,key:setting.key,value:setting.type === 'boolean' ? f.value === 'true' : Number(f.value),confirmed:true});
          flash('Saved');
        });
      },dialog);
    } catch(error) { flash(error,true); }
  });
  bind('[data-toggle-plugin]', ev => {
    const p = items[Number(ev.currentTarget.dataset.togglePlugin)];
    const action = p.enabled ? 'disable' : 'enable';
    const title = p.enabled ? 'Disable plugin' : 'Enable plugin';
    confirm(title, 'The change applies when OMP next loads plugins.', () => execute({action,target:p.name}), title);
  });
  bind('[data-update]',ev => {
    const p = items[Number(ev.currentTarget.dataset.update)];
    confirm('Update','Plugin operations may download and run third-party code. Continue only for sources you trust.',() => execute({action:'update',target:p.name}),'Update');
  });
  bind('[data-uninstall]',ev => {
    const p = items[Number(ev.currentTarget.dataset.uninstall)];
    confirm('Uninstall',p.name,() => execute({action:'uninstall',target:p.name}),'Uninstall');
  });
}

async function backups(commit) {
  const { backups } = await request('backups');
  if (!(await commit(head('backups','Configuration snapshots','Local snapshots restore native files. Portable export omits credentials.',btn('Create snapshot','snapshot','primary','plus')) + panel('',`<div class="actions">${btn('Export portable JSON','export')}${btn('Import portable JSON','import')}<input type="file" id="import-file" accept=".json,application/json" hidden></div>` + table(['Scope','File kind','Date','Action'],backups.map(b=>[
    label(b.scope === 'project' ? 'Project' : 'Global'),label(b.kind === 'settings' ? 'Settings' : 'Models'),e(formatDate(b.createdAt)),`<div class="actions">${btn('Restore','data-restore','quiet')}${btn('Delete','data-remove','quiet danger')}</div>`]),'No local snapshots.')))) )return;
  reveal('#snapshot',() => overlay('Create snapshot',`<div class="form-grid">${input('Scope',select('scope',[['global',t('Global')],['project',t('Project')]],scope))}${input('File kind',select('kind',[['models',t('Models')],['settings',t('Settings')]],'models'))}</div>`,async f => {
    const conf = await configRead(f.scope);
    await mutate('config',{action:'backup-create',scope:f.scope,kind:f.kind,revision:f.kind === 'settings' ? conf.settingsRevision : conf.revision});
    await render();
  },'Create snapshot'));
  bind('[data-restore]',(_,i)=>confirm('Restore snapshot?','The current configuration will be backed up before replacement.',async () => {
    const b = backups[i];
    const conf = await configRead(b.scope);
    await mutate('config',{action:'backup-restore',scope:b.scope,backup:b.id,revision:b.kind === 'settings' ? conf.settingsRevision : conf.revision});
    await render();
  },'Restore'));
  bind('[data-remove]',(_,i)=>confirm('Delete snapshot?','This removes the selected local snapshot.',async () => { await mutate('config',{action:'backup-delete',backup:backups[i].id}); await render(); },'Delete'));
  reveal('#export', async () => {
    try {
      const data = await request('export');
      const href = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
      const a = document.createElement('a'); a.href = href; a.download = 'omp-webui-config.json'; a.click(); setTimeout(() => URL.revokeObjectURL(href), 3000);
    } catch (error) { flash(error,true); }
  });
  reveal('#import',() => view.querySelector('#import-file').click());
  change('#import-file',async ev => {
    const file = ev.currentTarget.files[0]; ev.currentTarget.value = '';
    if (!file) return;
    try {
      if (file.size > 7 * 1024 * 1024) throw new Error('Choose a valid WebUI export file.');
      const data = JSON.parse(await file.text());
      if (!data.scopes || data.version !== 1) throw new Error('Choose a valid WebUI export file.');
      const scopes = Object.keys(data.scopes).filter(k => k === 'global' || k === 'project');
      if (!scopes.length) throw new Error('Choose a valid WebUI export file.');
      overlay('Import configuration?',`<p>${label('Import merges the selected scope. Review the source before continuing.')}</p>${input('Scope',select('scope',scopes.map(s => [s,t(s === 'global' ? 'Global' : 'Project')]),scope))}${input('Confirm endpoint or authentication changes','<input type="checkbox" name="confirm">','A different endpoint may receive saved credentials.')}`,async f => {
        const conf = await configRead(f.scope);
        await mutate('config',{action:'import',scope:f.scope,revision:conf.revision,settingsRevision:conf.settingsRevision,data,confirmEndpointChange:f.confirm === 'on'});
        await render();
      },'Import portable JSON');
    } catch { flash(new Error('Choose a valid WebUI export file.'),true); }
  });
}
async function settings(commit) {
  const appearance = panel('Appearance',`<div class="form-grid">${input('Theme',select('theme',[['system',t('System')],['light',t('Light')],['dark',t('Dark')]],pref(themeKey,['light','dark'])))}${input('Language',select('language',[['system',t('System')],['en','English'],['zh','简体中文']],pref(languageKey,['en','zh'])))}</div>`);
  if (!(await commit(head('settings','WebUI preferences','Behavior and configuration for this local instance.',btn('Browser preferences','jump-preferences')) + `<div id="settings-native"></div><div class="split">${appearance}${panel('Service','<div id="settings-service"></div>')}</div>`))) return;
  reveal('#jump-preferences',() => view.querySelector('[name=theme]').focus());
  change('[name=theme]',ev => { localStorage.setItem(themeKey,ev.currentTarget.value); applyTheme(); shell('settings'); });
  change('[name=language]',ev => { localStorage.setItem(languageKey,ev.currentTarget.value); render(); });
  const host = view.querySelector('#settings-native');
  const service = view.querySelector('#settings-service');
  const portForm = state => `<form id="port-form" class="stack">${input('Preferred port',textInput('port',state.preferredPort,'type="number" min="1024" max="65535" required'),'Port changes apply after stopping and reopening the WebUI.')}<div class="row"><span>${label('Listening port')}</span><strong>${e(state.port)}</strong></div><p class="muted">${label('Service controls stay in the owning terminal: /pi-webui stop.')}</p><div class="actions"><button class="button" type="submit">${label('Save port')}</button></div></form>`;
  const load = async () => {
    const feedback = setTimeout(() => {
      if (service.isConnected) service.innerHTML = `<p class="section-feedback" role="status">${label('Reading local settings…')}</p>`;
    }, 180);
    try {
      const state = await request('status');
      clearTimeout(feedback);
      if (!service.isConnected) return;
      service.innerHTML = portForm(state);
      service.querySelector('#port-form').onsubmit = async ev => {
        ev.preventDefault();
        const form = ev.currentTarget, button = form.querySelector('button');
        button.disabled = true;
        try { await mutate('preferences',{port:Number(form.elements.port.value)}); }
        catch (error) { flash(error,true); }
        finally { button.disabled = false; }
      };
      if (state.omp) host.replaceChildren(createNativeSettingsPanel({request,t,errorText}));
      else await piSettings(host);
    } catch (error) {
      if (!service.isConnected) return;
      const target = service.querySelector('form') ? host : service;
      target.innerHTML = `<p role="alert" class="section-feedback">${e(errorText(error))}</p>${btn('Retry','retry-settings')}`;
      reveal('#retry-settings',load,target);
    } finally { clearTimeout(feedback); }
  };
  await load();
}

async function piSettings(host) {
  const selected = scope;
  const conf = await configRead(selected);
  if (!host.isConnected) return;
  host.innerHTML = panel('Pi settings', `<div class="inline-fields">${input('Scope',select('scope',scopeOptions.map(([id,text]) => [id,t(text)]),selected))}<code>${e(conf.settingsPath)}</code></div>${conf.settingsError ? disabled(conf.settingsError) : `<form id="native-form" class="stack">${input('Advanced fields',jsonInput('advanced',conf.settings),'Only submitted fields are applied. A null value removes an optional field.')}<div class="actions"><button class="button primary" type="submit">${label('Save')}</button></div></form>`}`);
  change('[name=scope]',ev => { scope = ev.currentTarget.value; render(); },host);
  const native = host.querySelector('#native-form');
  if (native) native.onsubmit = async ev => {
    ev.preventDefault();
    try {
      const data = parseJSON(new FormData(native).get('advanced'));
      await mutate('config',{action:'settings-save',scope:selected,revision:conf.settingsRevision,data});
      await render();
    } catch (error) { flash(error,true); }
  };
}

const routeTitles = {
  dashboard:'Your OMP workspace', sessions:'Session history', workspaces:'Workspaces', providers:'Configured providers', models:'Configured models',
  endpoints:'Endpoint mappings', roles:'Model roles', prompts:'System prompts', skills:'Skills', agents:'Agents', hooks:'Hooks',
  extensions:'Extensions', tools:'Tools', mcp:'MCP configuration', plugins:'Manage OMP plugins', memory:'Memory', keybindings:'Keybindings',
  backups:'Configuration snapshots', settings:'WebUI preferences',
};
async function render() {
  const serial = ++renderId;
  const [name,query = ''] = location.hash.slice(1).split('?');
  const current = Object.hasOwn(pages,name) ? name : 'dashboard';
  const route = `${current}?${query}`;
  sidebar.classList.remove('open');
  shell(current);
  function apply(html) {
    if (renderId !== serial) return false;
    view.innerHTML = html;
    view.setAttribute('aria-busy','false');
    displayedRoute = route;
    return true;
  }
  async function commit(html) {
    const animate = displayedRoute !== route && typeof document.startViewTransition === 'function'
      && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate) return apply(html);
    let applied = false;
    try {
      const transition = document.startViewTransition(() => { applied = apply(html); });
      transition.ready.catch(() => {});
      transition.finished.catch(() => {});
      await transition.updateCallbackDone;
      return applied && renderId === serial;
    } catch {
      return applied ? renderId === serial : apply(html);
    }
  }
  if (!key) { await commit(head(current,pages[current],'Open the private link shown by /pi-webui in the terminal.')); return; }
  const routeSpinner = topbar.querySelector('#route-spinner');
  if (routeSpinner) routeSpinner.hidden = false;
  let feedbackTimer;
  const canAnimate = typeof document.startViewTransition === 'function'
    && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (current !== 'chat' && current !== 'settings') {
    // The old page stays visible until the transition commit; replacing it with
    // a skeleton here would make old page → skeleton → new page read as two
    // transitions.
    if (displayedRoute !== route && (!canAnimate || displayedRoute === undefined)) {
      view.innerHTML = head(current,routeTitles[current],'') + '<p class="route-progress" role="status" hidden></p>';
    }
    view.setAttribute('aria-busy','true');
    const progress = view.querySelector('.route-progress');
    if (progress) feedbackTimer = setTimeout(() => {
      if (progress.isConnected && renderId === serial) {
        progress.textContent = t(current === 'plugins' ? 'Reading installed plugins…' : 'Reading local data…');
        progress.hidden = false;
      }
    }, 180);
  }
  try {
    const libraryContext = {view,commit,request,head,panel,btn,table,tag,disabled,input,textInput,select,overlay,confirm,reveal,bind,e,t,label,flash,render,language,errorText};
    if (current === 'chat') await renderChat({view,commit,params:new URLSearchParams(query),request,flash,chatLink,e,t,label,icon,state:chatState});
    else if (current === 'mcp') await renderMcpSettings({commit,request,head,panel,btn,table,tag,disabled,input,textInput,select,overlay,confirm,reveal,bind,e,t,label,flash,render});
    else if (current === 'prompts') await renderPromptsPage(libraryContext);
    else if (current === 'memory') await renderMemoryPage(libraryContext);
    else if (current === 'keybindings') await renderKeybindingsPage(libraryContext);
    else if (['skills','agents','hooks','extensions','tools'].includes(current)) {
      const type = new URLSearchParams(query).get('type');
      await renderResourcePage(libraryContext, current === 'hooks' ? (type === 'post' ? 'hooks-post' : 'hooks-pre') : current);
    }
    else if (['providers','models','endpoints'].includes(current)) await configured(commit,current);
    else await {dashboard,sessions,workspaces,plugins,backups,settings,roles:modelRoles}[current](commit);
  } catch(error) {
    if (await commit(head(current,routeTitles[current] ?? pages[current],errorText(error),btn('Retry','retry')))) reveal('#retry',render);
  } finally {
    clearTimeout(feedbackTimer);
    if (routeSpinner && renderId === serial) routeSpinner.hidden = true;
    if (renderId === serial) updateScrollFade();
  }
}
const scrollFade = document.querySelector('.scroll-fade');
const updateScrollFade = () => scrollFade?.classList.toggle('visible', window.scrollY > 6);
window.addEventListener('scroll', updateScrollFade, {passive:true});
window.addEventListener('resize', updateScrollFade);
applyTheme();
systemTheme.addEventListener('change', applyTheme);
window.addEventListener('languagechange', render);
window.addEventListener('hashchange', render);
window.addEventListener('keydown', ev => { if (ev.key === 'Escape' && sidebar.classList.contains('open')) { sidebar.classList.remove('open'); const b = topbar.querySelector('#toggle'); b.setAttribute('aria-expanded','false'); b.focus(); } });
render();
updateScrollFade();
