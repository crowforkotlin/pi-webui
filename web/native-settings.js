function element(tag, { text, className, ...attrs } = {}, ...children) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

export function createNativeSettingsPanel({ request, t = text => text, errorText = error => error?.message }) {
  const panel = element('section', { className:'panel native-settings', 'aria-label':t('Native OMP settings') });
  const refresh = element('button', { type:'button', className:'button', text:t('Reload catalog') });
  const search = element('input', { type:'search', placeholder:t('Search native settings'), autocomplete:'off' });
  const groupFilter = element('select', { name:'group' });
  const editableOnly = element('input', { type:'checkbox' });
  const status = element('p', { className:'notice', role:'status' });
  const list = element('div', { className:'native-settings-list' });
  const categories = element('div', { className:'native-settings-categories', role:'group', 'aria-label':t('Group') });
  const allOption = () => element('option', { value:'', text:t('All groups') });
  groupFilter.append(allOption());
  panel.append(
    element('div', { className:'row' }, element('h2', { text:t('Native OMP settings') }), refresh),
    element('p', { className:'muted', text:t('Edit global OMP overrides. Project settings and environment variables can still take precedence.') }),
    element('div', { className:'native-settings-toolbar' },
      element('label', {}, element('span', { text:t('Search native settings') }), search),
      element('label', { className:'native-settings-group-select' }, element('span', { text:t('Group') }), groupFilter),
      element('label', {}, editableOnly, element('span', { text:t('Editable settings only') }))),
    status, element('div', { className:'native-settings-body' }, categories, list),
  );

  let catalog;
  let pending = false;
  let stale = false;
  const openGroups = new Set();

  function announce(text, tone = '') {
    status.textContent = text;
    status.dataset.status = tone;
    status.hidden = !text;
  }

  function syncControls() {
    refresh.disabled = pending;
    for (const control of list.querySelectorAll('[data-native-edit]')) control.disabled = pending || stale;
  }

  function valueLabel(value) {
    return typeof value === 'boolean' ? t(value ? 'Enabled' : 'Disabled') : String(value);
  }

  function makeEditor(entry) {
    const value = entry.value ?? entry.defaultValue;
    const control = entry.type === 'number'
      ? element('input', { type:'number', step: entry.integer ? '1' : 'any', required:'', 'data-native-edit':'' })
      : element('select', { 'data-native-edit':'' });
    control.name = 'value';
    if (entry.type === 'number') {
      if (!entry.allowMinusOne) control.min = String(entry.min);
      control.max = String(entry.max);
    } else {
      const options = entry.type === 'boolean' ? [true, false] : entry.options;
      for (const option of options) control.append(element('option', { value:String(option), text:valueLabel(option) }));
    }
    control.value = String(value);
    const label = element('label', {}, element('span', { text:t('Global override') }), control);
    if (entry.type === 'number') {
      const range = `${entry.min}–${entry.max}${entry.integer ? ` (${t('whole numbers')})` : ''}`;
      label.append(element('small', { className:'muted', text:entry.allowMinusOne ? `${range}; -1 = ${t('provider default')}` : range }));
    }
    const save = element('button', { type:'submit', className:'button primary', text:t('Save'), 'data-native-edit':'' });
    const actions = element('div', { className:'actions' }, save);
    if (entry.configured) {
      const reset = element('button', { type:'button', className:'button', text:t('Reset'), 'data-native-edit':'' });
      reset.addEventListener('click', () => {
        if (!pending && !stale && window.confirm(`${t('Remove the global override?')} ${entry.key}`)) {
          void submit(entry, 'reset');
        }
      });
      actions.append(reset);
    }
    const form = element('form', { className:'row', 'aria-label':`${t('Edit native setting')}: ${entry.key}` }, label, actions);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const next = entry.type === 'boolean' ? control.value === 'true' : entry.type === 'number' ? control.valueAsNumber : control.value;
      if (entry.type === 'number' && !(entry.allowMinusOne && next === -1)
        && (!Number.isFinite(next) || next < entry.min || next > entry.max || (entry.integer && !Number.isSafeInteger(next)))) {
        announce(t('Invalid value for this native setting.'), 'error');
        return;
      }
      void submit(entry, 'set', next);
    });
    return form;
  }

  function makeRow(entry) {
    const configured = entry.configured ? t('Configured globally') : t('Not set globally');
    const copy = element('div', {className:'native-setting-copy'},
      element('div', {className:'native-setting-title'}, element('h3', {text:t(entry.label)}),
        element('span', {className:'tag', text:configured})),
      element('p', {className:'muted'}, element('code', {text:entry.key}), ` · ${t(entry.type)}`),
    );
    if (entry.description) copy.append(element('p', {text:t(entry.description)}));
    const row = element('article', {className:'native-setting', 'data-setting-key':entry.key},copy);
    if (entry.editable) {
      if (entry.defaultValue !== undefined) copy.append(element('small', { className:'muted', text:`${t('OMP default')}: ${valueLabel(entry.defaultValue)}` }));
      if (entry.configured && !Object.hasOwn(entry, 'value')) copy.append(element('small', { className:'muted', text:t('The stored value is not shown because it does not match the supported format.') }));
      row.append(makeEditor(entry));
    } else {
      const suffix = entry.options?.length ? ` · ${t('Options')}: ${entry.options.join(', ')}` : '';
      copy.append(element('small', { className:'muted', text:t('Read-only in the WebUI') + suffix }));
    }
    return row;
  }

  function render(focusKey) {
    list.replaceChildren();
    if (!catalog) return;
    for (const button of categories.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.value === groupFilter.value));
    const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    for (const group of catalog.groups) {
      if (groupFilter.value && groupFilter.value !== group.id) continue;
      const entries = group.entries.filter(entry => {
        if (editableOnly.checked && !entry.editable) return false;
        const haystack = [group.id, t(group.label), entry.key, entry.label, t(entry.label), entry.description,
          t(entry.description), ...(entry.options ?? [])].join(' ').toLowerCase();
        return terms.every(term => haystack.includes(term));
      });
      if (!entries.length) continue;
      const details = element('details', { className:'native-settings-group' },
        element('summary', {}, element('strong', { text:t(group.label) }), ` (${entries.length})`));
      const items = element('div');
      const fill = () => {
        if (!items.childElementCount) items.append(...entries.map(makeRow));
        syncControls();
      };
      details.append(items);
      details.open = !!(groupFilter.value || terms.length || openGroups.has(group.id) || entries.some(entry => entry.key === focusKey));
      details.addEventListener('toggle', () => {
        if (!details.isConnected) return;
        if (details.open) {
          if (!terms.length && !groupFilter.value) openGroups.add(group.id);
          fill();
        } else if (!terms.length && !groupFilter.value) openGroups.delete(group.id);
      });
      list.append(details);
      if (details.open) fill();
    }
    if (!list.childElementCount) list.append(element('p', { className:'empty', text:t('No matching native settings') }));
    syncControls();
    if (focusKey) {
      const row = [...list.querySelectorAll('[data-setting-key]')].find(node => node.dataset.settingKey === focusKey);
      row?.querySelector('[name="value"]')?.focus();
    }
  }

  async function refreshCatalog() {
    if (pending) return;
    pending = true;
    syncControls();
    const waiting = setTimeout(() => announce(t('Loading native settings…')), 180);
    try {
      catalog = await request('native-settings');
      if (!panel.isConnected) return;
      const selected = groupFilter.value;
      groupFilter.replaceChildren(allOption(), ...catalog.groups.map(group =>
        element('option', { value:group.id, text:t(group.label) })));
      if (catalog.groups.some(group => group.id === selected)) groupFilter.value = selected;
      categories.replaceChildren(...[...groupFilter.options].map(option => {
        const button = element('button', {type:'button', className:'quiet', value:option.value, text:option.text});
        button.addEventListener('click', () => { groupFilter.value = option.value; render(); });
        return button;
      }));
      stale = false;
      announce('');
    } catch (error) {
      stale = true;
      announce(errorText(error) ?? t('Could not load native settings.'), 'error');
    } finally {
      clearTimeout(waiting);
      pending = false;
      if (panel.isConnected) render();
    }
  }

  async function submit(entry, action, value) {
    if (pending || stale || !catalog) return;
    pending = true;
    syncControls();
    announce(t('Saving native setting…'));
    let saved = false;
    try {
      catalog = await request('native-settings', { revision:catalog.revision, key:entry.key, action, ...(action === 'set' && { value }) });
      saved = true;
      announce(`${t(action === 'set' ? 'Saved native setting' : 'Reset native setting')}: ${entry.key}`, 'success');
    } catch (error) {
      stale = error?.status === 409;
      announce(t(stale ? 'The setting could not be changed. Reload the catalog before trying again.'
        : error?.message ?? 'Could not change the native setting.'), 'error');
    } finally {
      pending = false;
      if (saved) render(entry.key);
      else syncControls();
    }
  }

  refresh.addEventListener('click', refreshCatalog);
  search.addEventListener('input', () => render());
  groupFilter.addEventListener('change', () => render());
  editableOnly.addEventListener('change', () => render());
  void refreshCatalog();
  return panel;
}
