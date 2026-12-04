import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { Sessions } from '../server/sessions.ts';

const installed = spawnSync('omp',['--version'],{stdio:'ignore',timeout:5000}).status === 0;
test('native OMP RPC uses a local provider and persists the conversation', {skip:!installed,timeout:90_000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'pi-webui-native-'));
  const cwd = join(root,'project'), agent = join(root,'agent');
  await Promise.all([mkdir(cwd),mkdir(agent)]);
  const seen: string[][] = [];
  let nextTurn: (() => void)|undefined;
  const provider = createServer(async (req,res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const data = JSON.parse(Buffer.concat(bytes).toString('utf8'));
    seen.push(data.messages.filter((m: any) => m.role !== 'system').map((m:any)=>m.role));
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const chunk = (delta: object, finish_reason: string|null) => res.write(`data: ${JSON.stringify({id:'test',object:'chat.completion.chunk',created:1,model:data.model,choices:[{index:0,delta,finish_reason}]})}\n\n`);
    chunk({role:'assistant',content:'Local '},null);
    const finish = () => { chunk({content:'reply'},null); chunk({},'stop'); res.end('data: [DONE]\n\n'); };
    if (nextTurn) { const signal = nextTurn; nextTurn = undefined; signal(); }
    else setTimeout(finish,30);
  });
  await new Promise<void>(done=>provider.listen(0,'127.0.0.1',done));
  t.after(async () => {
    provider.closeAllConnections();
    await new Promise<void>((done,reject) => provider.close(error => error ? reject(error) : done()));
    await rm(root,{recursive:true,force:true});
  });
  const addr = provider.address();
  assert.ok(addr && typeof addr !== 'string');
  await writeFile(join(agent,'models.yml'),stringify({providers:{fixture:{api:'openai-completions',baseUrl:`http://127.0.0.1:${addr.port}/v1`,auth:'none',models:[{id:'demo',reasoning:false,compat:{supportsStore:false,supportsDeveloperRole:false}},{id:'other',reasoning:false}]}}}));
  await writeFile(join(agent,'config.yml'),stringify({modelRoles:{default:'fixture/demo'},startup:{checkUpdate:false,setupWizard:false},update:{auto:false},marketplace:{autoUpdate:false}}));
  const terminalHome = join(root,'terminal-home');
  const terminalDir = join(root,'native-terminal-journals');
  await mkdir(terminalHome);
  const print = promisify(execFile)('omp',['--print','--no-tools','--no-extensions','--no-skills','--no-rules','--no-context-files','--no-lsp','--no-title',
    '--cwd',cwd,'--session-dir',terminalDir,'--model','fixture/demo','Terminal fixture question'],{
    cwd, timeout:20_000, env:{HOME:terminalHome,USERPROFILE:terminalHome,PATH:process.env.PATH,PI_CODING_AGENT_DIR:agent,OMP_SKIP_SETUP:'1'},
  });
  print.child.stdin?.end();
  assert.match((await print).stdout,/Local reply/);
  const sessions = new Sessions(agent,cwd,terminalDir);
  const other = new Sessions(agent,cwd,terminalDir);
  t.after(() => { sessions.close(); other.close(); });
  const terminal = (await sessions.list()).sessions.find(row=>row.origin === 'terminal');
  assert.ok(terminal);
  assert.deepEqual((await sessions.detail(terminal.id)).messages.map(m=>m.text),['Terminal fixture question','Local reply']);
  await assert.rejects(sessions.action({type:'rename',id:terminal.id,title:'Not allowed'}),/read-only/);
  const terminalFork = await sessions.action({type:'fork',id:terminal.id});
  assert.equal(terminalFork.session?.origin,'web');
  assert.deepEqual((await sessions.detail(terminalFork.session!.id)).messages.map(m=>m.text),['Terminal fixture question','Local reply']);
  const catalog = await sessions.models();
  assert.ok(catalog.models.some((m:any)=>m.provider === 'fixture' && m.id === 'demo'));
  const {session} = await sessions.action({type:'create',title:'Fixture'});
  const turn = async (text:string,model:string) => {
    const frames: any[] = [];
    await sessions.stream({id:session.id,text,provider:'fixture',model},frame=>frames.push(frame));
    assert.equal(frames.at(-1).type,'done');
    assert.match(frames.filter(f=>f.type==='text').map(f=>f.text).join(''),/Local reply/);
  };
  await turn('First question','demo');
  await turn('Follow-up','other');
  const details = await sessions.detail(session.id);
  assert.equal(details.messages.length,4,JSON.stringify(details.messages.map(m=>m.role)));
  assert.ok(seen.some(roles=>roles.join(',') === 'user,assistant,user'),JSON.stringify(seen));
  const copy = await sessions.action({type:'fork',id:session.id,beforeMessageId:details.messages[2].id});
  assert.equal((await sessions.detail(copy.session!.id)).messages.length,2);
  const started = new Promise<void>(resolve => { nextTurn = resolve; });
  const frames: any[] = [];
  const stream = sessions.stream({id:session.id,text:'Stop this answer',provider:'fixture',model:'demo'},frame=>frames.push(frame));
  await started;
  try {
    await assert.rejects(() => sessions.stream({id:session.id,text:'Concurrent'},()=>{}), /busy/);
    await assert.rejects(() => other.action({type:'rename',id:session.id,title:'Second worker'}), /may own this session/);
  } finally {
    await sessions.action({type:'stop',id:session.id});
    await stream;
  }
  assert.equal(frames.at(-1).reason,'aborted');
  await sessions.action({type:'rename',id:copy.session!.id,title:'Renamed copy'});
  assert.equal((await sessions.detail(copy.session!.id)).session.title,'Renamed copy');
  await sessions.action({type:'hide',id:copy.session!.id});
  assert.ok(!(await sessions.list()).sessions.some(row => row.id === copy.session!.id));
  await assert.rejects(() => sessions.detail(copy.session!.id),/not found/);
  assert.deepEqual((await other.list(true)).sessions.map(row => row.id), [copy.session!.id]);
  await assert.rejects(() => sessions.action({type:'unhide',id:terminal.id}),/not found/);
  await other.action({type:'unhide',id:copy.session!.id});
  assert.deepEqual((await sessions.list(true)).sessions, []);
  const restored = await sessions.detail(copy.session!.id);
  assert.equal(restored.session.title, 'Renamed copy');
  assert.deepEqual(restored.messages.map(m => m.text), ['First question', 'Local reply']);
  const state = join(agent,'pi-webui');
  const workspace = (await readdir(state)).find(name => name.startsWith('workspace-'));
  assert.ok(workspace);
  assert.ok(!(await readdir(join(state,workspace))).some(name => name.startsWith('worker-')), 'worker profiles are removed on normal exit');
});
