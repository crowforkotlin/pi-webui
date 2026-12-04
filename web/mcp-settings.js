export async function renderMcpSettings({commit, request, head, panel, btn, table, tag, disabled,
  input, textInput, select, overlay, confirm, reveal, bind, e, t, label, flash, render}) {
  const settings = await request('mcp');
  const title = 'MCP configuration';
  const intro = 'Manage the active OMP profile’s MCP file without connecting to servers.';
  if (settings.unavailable) {
    await commit(head('mcp', title, intro) + disabled('This page requires Oh My Pi.'));
    return;
  }

  const {path, revision, servers} = settings;
  const transportLabel = {http:'Streamable HTTP', sse:'Legacy SSE', stdio:'stdio', unknown:'Unknown'};
  const rows = servers.map(({name, transport, enabled, editable, url}, i) => [
    name === null ? tag('Hidden') : `<strong>${e(name)}</strong>`,
    label(transportLabel[transport] ?? 'Unknown'),
    url ? `<code>${e(url)}</code>` : '—',
    enabled === null ? tag('Unknown') : tag(enabled ? 'Enabled' : 'Disabled'),
    editable ? `<div class="actions">${btn('Edit', `data-mcp-edit="${i}"`, 'quiet')}${btn('Delete', `data-mcp-delete="${i}"`, 'danger quiet')}</div>` : tag('Read-only'),
  ]);
  if (!(await commit(head('mcp', title, intro, btn('Add MCP endpoint', 'add-mcp', 'primary', 'plus')) +
      `<div class="notice"><span>${label('Configuration file')}</span><code>${e(path)}</code></div>` +
      panel('', `<p class="muted">${label('Only endpoints that cannot use stored credentials can be changed here. Stdio and other entries are read-only.')}</p>` +
        table(['Name','Transport','Endpoint URL','Status','Action'], rows, 'No MCP servers configured.') +
        `<p class="muted">${label('Changes are saved to disk. The WebUI does not reload or contact MCP servers.')}</p>`)))) return;

  const submit = async body => {
    await request('mcp', {...body, revision});
    flash('Saved');
    await render();
  };
  const editor = entry => {
    const nameField = entry ? `<p><strong>${e(entry.name)}</strong></p>` :
      input('Name', textInput('name', '', 'required maxlength="100" autocomplete="off" spellcheck="false"'));
    overlay(entry ? 'Edit MCP endpoint' : 'Add MCP endpoint', nameField +
      input('Transport', select('transport', [['http',t('Streamable HTTP')],['sse',t('Legacy SSE')]], entry?.transport ?? 'http')) +
      input('Endpoint URL', textInput('url', entry?.url, 'type="url" required maxlength="2048" placeholder="https://example.com/mcp" autocomplete="off" spellcheck="false"'),
        'The URL must not contain credentials, query parameters, fragments, or variables.'),
      form => submit({action:entry ? 'update' : 'add', name:entry?.name ?? form.name, transport:form.transport, url:form.url}));
  };
  reveal('#add-mcp', () => editor());
  bind('[data-mcp-edit]', ev => editor(servers[Number(ev.currentTarget.dataset.mcpEdit)]));
  bind('[data-mcp-delete]', ev => {
    const {name} = servers[Number(ev.currentTarget.dataset.mcpDelete)];
    confirm('Delete MCP endpoint?',
      'The endpoint will be removed. OMP keeps an inactive entry here so it does not fall back to a lower-priority server with the same name.',
      () => submit({action:'delete', name}), 'Delete');
  });
}
