import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, closeSync, copyFileSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stringify } from 'yaml';
import { ConfigStore } from './config.ts';

const MAX_JOURNAL = 16 * 1024 * 1024;
const MAX_FRAME = 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const defaultTitle = 'Conversation';
class SessionError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) { super(message); this.statusCode = statusCode; }
}
function privateDir(path: string) {
  mkdirSync(path,{recursive:true,mode:0o700});
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new SessionError('Unsafe WebUI session directory.',500);
  return path;
}
function boundedRead(path: string) {
  const fd = openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_JOURNAL || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe session file');
    return { text:readFileSync(fd,'utf8'), mtime:stat.mtime.toISOString() };
  } finally { closeSync(fd); }
}
function streamText(content: any): string {
  if (typeof content === 'string') return content.slice(0,64000);
  if (!Array.isArray(content)) return '';
  return content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n').slice(0,64000);
}
type Row = { path:string; nativeId:string; id:string; origin:'web'|'terminal'; title:string; createdAt:string; updatedAt:string; cwd:string; messageCount:number; busy:boolean; readOnly?:boolean; model?:{provider:string,id:string} };
type Frame = Record<string, any>;
type Listener = (value:Frame) => void;
class Rpc {
  private child: ChildProcessWithoutNullStreams;
  private listeners = new Set<Listener>();
  private pending = new Map<string,(frame?:Frame)=>void>();
  private ready: Promise<void>;
  private stopped: Promise<void>;
  private closing = false;
  private exited = false;
  constructor(cwd:string, work:string, dirs: {agent:string,home:string}, env: NodeJS.ProcessEnv) {
    this.child = spawn('omp',['--mode','rpc','--no-tools','--no-extensions','--no-skills','--no-rules','--no-context-files','--no-lsp','--no-ui','--cwd',cwd,'--session-dir',work],{
      cwd, shell:false, env:{ ...env, HOME:dirs.home, USERPROFILE:dirs.home, PI_CONFIG_DIR:'.omp', PI_CODING_AGENT_DIR:dirs.agent },
      stdio:['pipe','pipe','pipe'], windowsHide:true,
    });
    this.child.stderr.resume();
    this.child.stdin.on('error',() => this.finish());
    this.child.on('error',() => this.finish());
    this.stopped = new Promise(resolve => this.child.once('close',() => {
      this.finish();
      try { rmSync(dirs.home,{recursive:true,force:true}); } catch { /* Private profile; cleanup may fail on process exit. */ }
      resolve();
    }));
    this.child.stdout.setEncoding('utf8');
    let buffer = '';
    this.child.stdout.on('data',(chunk:string) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        if (end > MAX_FRAME) { this.close(); return; }
        const line = buffer.slice(0,end); buffer = buffer.slice(end+1);
        let frame: Frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (!frame || typeof frame !== 'object') continue;
        if (frame.type === 'response') this.pending.get(frame.id)?.(frame);
        for (const fn of this.listeners) fn(frame);
      }
      if (buffer.length > MAX_FRAME) this.close();
    });
    this.ready = new Promise((resolve,reject) => {
      const timeout = setTimeout(() => finish(false),20_000);
      const receive: Listener = frame => { if (frame.type === 'ready' || frame.type === 'exit') finish(frame.type === 'ready'); };
      const finish = (ok:boolean) => { clearTimeout(timeout); this.listeners.delete(receive); if (ok) resolve(); else reject(new SessionError('OMP RPC did not start. Check the Web Chat model configuration.',503)); };
      this.listeners.add(receive);
    });
  }
  private finish() {
    if (this.exited) return;
    this.exited = true;
    for (const fn of this.pending.values()) fn();
    for (const fn of this.listeners) fn({type:'exit'});
  }
  whenReady() { return this.ready; }
  subscribe(fn:Listener) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  async send(type:string, fields:Frame = {}, id = randomUUID()): Promise<any> {
    await this.ready;
    if (this.exited) throw new SessionError('OMP RPC exited.',502);
    return new Promise((resolve,reject) => {
      const finish = (frame?:Frame) => {
        clearTimeout(timeout); this.pending.delete(id);
        if (frame?.success === true) resolve(frame.data);
        else reject(new SessionError('OMP rejected the requested session operation.',502));
      };
      const timeout = setTimeout(() => finish(),20_000);
      this.pending.set(id,finish);
      this.child.stdin.write(`${JSON.stringify({ ...fields,type,id })}\n`);
    });
  }
  close() {
    if (!this.closing) {
      this.closing = true;
      this.child.stdin.end();
      this.finish();
      const timer = setTimeout(() => { if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL'); },2500);
      timer.unref();
      void this.stopped.then(() => clearTimeout(timer));
    }
    return this.stopped;
  }
}

function safeProviderValue(value:any, depth=0):any {
  if (depth > 14 || (typeof value === 'string' && value.trimStart().startsWith('!'))) return undefined;
  if (Array.isArray(value)) return value.map(v => safeProviderValue(v,depth+1)).filter(v => v !== undefined);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).flatMap(([k,v])=>{
    if (['__proto__','constructor','prototype','headers','remoteCompaction'].includes(k)) return [];
    const safe = safeProviderValue(v,depth+1);
    return safe === undefined ? [] : [[k,safe]];
  }));
  return value;
}
const providerFields = ['api','baseUrl','auth','apiKey','authHeader','disableStrictTools','models','modelOverrides','compat'];
const envKeys = ['OPENAI_API_KEY','ANTHROPIC_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY','OPENROUTER_API_KEY','MISTRAL_API_KEY','XAI_API_KEY','GROQ_API_KEY','DEEPSEEK_API_KEY','CEREBRAS_API_KEY','HUGGINGFACE_HUB_TOKEN'];

export class Sessions {
  private root: string;
  private journal: string;
  private sandbox: string;
  private workers = new Set<Rpc>();
  private active = new Map<string,Rpc | null>();
  private modelCatalog?: { key:string; value:{models:Array<{provider:string,id:string,name:string}>}; expires:number };
  private readonly config: ConfigStore;
  private closed = false;
  private agentDir: string;
  private cwd: string;
  private terminalDir?: string;
  constructor(agentDir: string, cwd: string, terminalDir?: string) {
    this.agentDir = agentDir;
    this.cwd = cwd;
    this.terminalDir = terminalDir ? resolve(terminalDir) : undefined;
    const base = privateDir(join(agentDir,'pi-webui'));
    this.root = privateDir(join(base,`workspace-${hash(cwd).slice(0,24)}`));
    this.journal = privateDir(join(this.root,'sessions'));
    this.sandbox = privateDir(join(this.root,'work'));
    this.config = new ConfigStore(agentDir,cwd,true);
  }
  private directories() {
    const terminal = join(this.agentDir,'sessions');
    const dirs = new Set(this.terminalDir ? [this.terminalDir] : []);
    try {
      if (lstatSync(terminal).isDirectory()) {
        dirs.add(terminal);
        for (const entry of readdirSync(terminal,{withFileTypes:true}).filter(d=>d.isDirectory()).slice(0,1024)) dirs.add(join(terminal,entry.name));
      }
    } catch { /* Active OMP session directory can still be available. */ }
    return [...dirs];
  }
  private marker(id:string, dir=this.journal) { return join(dir,`${id}.hidden`); }
  private isHidden(id:string, dir=this.journal) {
    try { return lstatSync(this.marker(id,dir)).isFile(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }
  private inspect(path:string, origin:Row['origin'], hidden = false, all = false, markerDir=this.journal) {
    const id = `${origin}-${hash(path).slice(0,32)}`;
    if (origin === 'web' && this.isHidden(id,markerDir) !== hidden) return;
    const {text,mtime} = boundedRead(path);
    const lines = text.split('\n');
    const first = JSON.parse(lines[0]);
    const titleSlot = first.type === 'title' && first.v === 1 ? first : undefined;
    const headerIndex = titleSlot ? 1 : 0;
    const header = titleSlot ? JSON.parse(lines[headerIndex]) : first;
    if (header.type !== 'session' || typeof header.id !== 'string' || typeof header.cwd !== 'string') return;
    if (!all && header.cwd !== (origin === 'web' ? this.sandbox : this.cwd)) return;
    const entries = lines.slice(headerIndex + 1).flatMap(line => { try { const v = JSON.parse(line.trim()); return v?.type ? [v] : []; } catch { return []; } });
    const lookup = new Map(entries.filter(m=>typeof m.id === 'string').map(m=>[m.id,m]));
    const last = entries.findLast(m=>typeof m.id === 'string');
    const chain: any[] = [];
    const visited = new Set();
    const leaf = last?.activeLeafId === undefined ? last?.id : last.activeLeafId;
    let at = leaf === null ? undefined : lookup.get(leaf) ?? entries.findLast(entry => typeof entry.id === 'string' && (entry.activeLeafId === undefined || entry.activeLeafId === entry.id));
    while (at && !visited.has(at.id)) { visited.add(at.id); chain.push(at); at = lookup.get(at.parentId); }
    chain.reverse();
    const modelEntry = chain.findLast(m=>m.type === 'model_change');
    const messages = chain.filter(m=>m.type === 'message' && ['user','assistant','toolResult'].includes(m.message?.role)).map(m=>{
      const message = m.message;
      const toolCalls = message.role === 'assistant' && Array.isArray(message.content)
        ? message.content.filter((c:Frame) => c?.type === 'toolCall' && typeof c.name === 'string').slice(0, 32)
          .map((c:Frame) => ({name:c.name.slice(0, 128)}))
        : undefined;
      return {id:m.id, role:message.role, text:streamText(message.content),
        name:typeof message.toolName === 'string' ? message.toolName.slice(0, 128) : undefined,
        toolCalls, timestamp:m.timestamp, raw:message};
    });
    const latestTitle = entries.findLast(m => m.type === 'title_change' && typeof m.title === 'string')?.title ?? titleSlot?.title ?? header.title;
    const row: Row = {path,nativeId:header.id,id,origin,cwd:header.cwd,title:(typeof latestTitle === 'string' && latestTitle.trim()) || messages.find(m=>m.role === 'user')?.text.slice(0,100) || defaultTitle,
      createdAt:typeof header.timestamp === 'string' ? header.timestamp : mtime,updatedAt:mtime,messageCount:messages.length,busy:this.active.has(id),
      model:modelEntry && typeof modelEntry.provider === 'string' && typeof modelEntry.modelId === 'string' ? {provider:modelEntry.provider,id:modelEntry.modelId} : undefined,
      readOnly:origin === 'terminal' || header.cwd !== this.sandbox};
    return {row,messages};
  }
  private scan(wanted?:string, hidden = false, all = false) {
    const result: NonNullable<ReturnType<Sessions['inspect']>>[] = [];
    const directories: Array<[string, Row['origin'], string]> = [[this.journal,'web',this.journal]];
    if (all) {
      try {
        const base = dirname(this.root);
        for (const entry of readdirSync(base,{withFileTypes:true})) {
          if (!entry.isDirectory() || !entry.name.startsWith('workspace-')) continue;
          const dir = join(base,entry.name,'sessions');
          if (dir !== this.journal) directories.push([dir,'web',dir]);
        }
      } catch { /* Older WebUI state may not have a workspace root. */ }
    }
    if (!hidden) for (const dir of this.directories()) directories.push([dir,'terminal',this.journal]);
    for (const [dir, origin, markerDir] of directories) {
      if (wanted && !wanted.startsWith(`${origin}-`)) continue;
      if (origin === 'web' && dir !== this.journal) {
        try {
          const stat = lstatSync(dir);
          if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) continue;
        } catch { continue; }
      }
      try {
        const entries = readdirSync(dir,{withFileTypes:true}).filter(d=>d.isFile() && d.name.endsWith('.jsonl')).sort((a,b)=>b.name.localeCompare(a.name)).slice(0,512);
        for (const entry of entries) {
          const path = join(dir,entry.name);
          if (wanted && wanted !== `${origin}-${hash(path).slice(0,32)}`) continue;
          try { const item = this.inspect(path,origin,hidden,all,markerDir); if (item) { result.push(item); if (wanted || result.length >= 500) return result; } } catch { /* Unsupported or incomplete journal. */ }
        }
      } catch { /* Missing native sessions directory. */ }
    }
    return result.sort((a,b)=>b.row.updatedAt.localeCompare(a.row.updatedAt));
  }
  private find(id:unknown, hidden = false) {
    if (typeof id !== 'string' || !/^(web|terminal)-[a-f0-9]{32}$/.test(id)) throw new SessionError('Invalid session ID.');
    const found = this.scan(id,hidden,true)[0];
    if (!found) throw new SessionError('Session not found.',404);
    return found;
  }
  private publicRow({path:_path,nativeId:_nativeId,...row}:Row) {
    return this.originCwd(row.origin,row.cwd) === this.cwd ? {...row,cwd:this.cwd} : row;
  }
  private originCwd(origin:Row['origin'], cwd:string) { return origin === 'web' && cwd === this.sandbox ? this.cwd : cwd; }
  async list(hidden = false, all = false) { return {sessions:this.scan(undefined,hidden,all).map(x=>this.publicRow(x.row))}; }
  async workspaces() {
    const sessions = this.scan(undefined,false,true);
    const rows = new Map<string,{cwd:string,count:number,updatedAt:string|null,current:boolean}>([[this.cwd,{cwd:this.cwd,count:0,updatedAt:null,current:true}]]);
    for (const {row} of sessions) {
      const cwd = this.originCwd(row.origin,row.cwd);
      const entry = rows.get(cwd) ?? {cwd,count:0,updatedAt:null,current:cwd === this.cwd};
      entry.count++;
      if (!entry.updatedAt || row.updatedAt > entry.updatedAt) entry.updatedAt = row.updatedAt;
      rows.set(cwd,entry);
    }
    return {current:this.cwd,workspaces:[...rows.values()].sort((a,b)=>(b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))};
  }
  async detail(id:string) {
    const {row,messages} = this.find(id);
    return {session:this.publicRow(row),messages:messages.map(({raw:_raw,...message})=>message)};
  }
  private create(title:unknown, source:NonNullable<ReturnType<Sessions['inspect']>>['messages'] = []) {
    const time = new Date().toISOString();
    const id = randomUUID();
    const file = join(this.journal,`${time.replaceAll(':','-')}_${id}.jsonl`);
    const header = {type:'session',version:3,id,timestamp:time,cwd:this.sandbox,...(title !== undefined ? {title:this.title(title),titleSource:'user'} : {})};
    let parentId:string|null = null;
    const entries = source.filter(m=>m.text && ['user','assistant'].includes(m.role)).map(m=>{
      const entryId = randomBytes(4).toString('hex');
      const message = m.role === 'user' ? {role:'user',content:[{type:'text',text:m.text}],timestamp:Date.now()} :
        {role:'assistant', content:[{type:'text',text:m.text}], api:m.raw.api, provider:m.raw.provider, model:m.raw.model,
          usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
          stopReason:'stop', timestamp:typeof m.raw.timestamp === 'number' ? m.raw.timestamp : Date.now()};
      const item = {type:'message',id:entryId,parentId,timestamp:typeof m.timestamp === 'string' ? m.timestamp : time,message};
      parentId = entryId;
      return item;
    });
    writeFileSync(file, [...[header,...entries].map(o=>JSON.stringify(o)),''].join('\n'), {flag:'wx',mode:0o600});
    return this.publicRow(this.inspect(file,'web')!.row);
  }
  private title(title:unknown) {
    if (typeof title !== 'string' || !title.trim() || title.length > 120 || /[\x00-\x1f\x7f]/.test(title)) throw new SessionError('Invalid session title.');
    return title.trim();
  }
  private start() {
    if (this.closed) throw new SessionError('The WebUI is stopping.',503);
    if (this.workers.size >= 4) throw new SessionError('Too many OMP workers are active.',429);
    // Share OMP's WebUI journal leases across workers, not profiles or credentials.
    // OMP uses this XDG root only once its `omp` directory exists.
    const state = privateDir(join(this.root,'native-state'));
    privateDir(join(state,'omp'));
    const env: NodeJS.ProcessEnv = {
      PATH:process.env.PATH, LANG:process.env.LANG, TMPDIR:process.env.TMPDIR,
      XDG_STATE_HOME:state, OMP_SKIP_SETUP:'1', PI_NO_TITLE:'1',
    };
    for (const key of envKeys) if (process.env[key]) env[key] = process.env[key];
    const home = mkdtempSync(join(this.root,'worker-'));
    try {
      const agent = privateDir(join(privateDir(join(home,'.omp')),'agent'));
      // A fresh profile otherwise rebuilds OMP's model catalog on every worker.
      // The cache holds no credentials; it only skips provider discovery.
      try {
        const cache = join(this.agentDir,'models.db');
        const stat = lstatSync(cache);
        if (stat.isFile() && (!process.getuid || stat.uid === process.getuid()) && stat.size <= 256 * 1024 * 1024) {
          copyFileSync(cache, join(agent,'models.db'));
        }
      } catch { /* A missing or unreadable cache is not fatal. */ }
      const source = this.config.workerConfig();
      const providers = Object.fromEntries(Object.entries(source.providers).flatMap(([id,value])=>{
        if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) return [];
        const p = value as Frame;
        if (p.auth === 'oauth' || (typeof p.apiKey === 'string' && p.apiKey.trimStart().startsWith('!'))) return [];
        const safe = safeProviderValue(Object.fromEntries(providerFields.filter(k=>Object.hasOwn(p,k)).map(k=>[k,p[k]])));
        if (typeof safe.apiKey === 'string' && safe.apiKey) {
          // Native OMP resolves a config string by an exact environment lookup before treating it as literal.
          const key = `PI_WEBUI_MODEL_KEY_${randomBytes(16).toString('hex')}`;
          env[key] = (Object.hasOwn(env,safe.apiKey) && env[safe.apiKey]) || safe.apiKey;
          safe.apiKey = key;
        }
        return [[id,safe]];
      }));
      const model = source.defaultModel;
      const settings = {
        ...(typeof model === 'string' && /^[^\s!]+$/.test(model) ? {modelRoles:{default:model}} : {}),
        ...(source.defaultThinkingLevel ? {defaultThinkingLevel:source.defaultThinkingLevel} : {}),
        disabledProviders:source.disabledProviders,
      };
      for (const [name,value] of [['models.yml',{providers}],['config.yml',settings]] as const) {
        writeFileSync(join(agent,name),stringify(value),{flag:'wx',mode:0o600});
      }
      const worker = new Rpc(this.sandbox,this.journal,{agent,home},env);
      this.workers.add(worker);
      return worker;
    } catch {
      try { rmSync(home,{recursive:true,force:true}); } catch { /* Private profile. */ }
      throw new SessionError('Could not load the Web Chat model configuration.',422);
    }
  }
  private async release(worker?:Rpc) {
    if (!worker) return;
    try { await worker.close(); } finally { this.workers.delete(worker); }
  }
  async models() {
    let key = '';
    try {
      const config = this.config.read('global');
      key = `${config.revision ?? ''}\0${config.settingsRevision ?? ''}`;
    } catch { /* A broken config is not a usable cache key. */ }
    if (this.modelCatalog && this.modelCatalog.key === key && this.modelCatalog.expires > Date.now()) return this.modelCatalog.value;
    const worker = this.start();
    try {
      const result = await worker.send('get_available_models');
      const value = {models:(Array.isArray(result?.models) ? result.models : []).filter((m:Frame)=>typeof m.provider === 'string' && typeof m.id === 'string').map((m:Frame)=>({provider:m.provider,id:m.id,name:typeof m.name === 'string' ? m.name : m.id}))};
      this.modelCatalog = {key,value,expires:Date.now()+60_000};
      return value;
    } finally { await this.release(worker); }
  }
  private async same(worker:Rpc, row:Row) {
    const lease = await worker.send('get_session_lease',{sessionIds:[row.nativeId]});
    if (lease?.held?.includes(row.nativeId) || lease?.unknown?.includes(row.nativeId)) {
      throw new SessionError('Another OMP process may own this session. Refresh the session list.',409);
    }
    const switched = await worker.send('switch_session',{sessionPath:row.path});
    if (switched?.cancelled) throw new SessionError('OMP could not open this session.',409);
    const state = await worker.send('get_state');
    if (state?.sessionFile !== row.path || state?.sessionId !== row.nativeId) throw new SessionError('OMP session ownership changed. Refresh the session list.',409);
  }
  async action(body:Frame) {
    if (body.type === 'create') return {session:this.create(body.title)};
    if (body.type === 'unhide') {
      const {row} = this.find(body.id,true);
      unlinkSync(this.marker(row.id));
      return {ok:true};
    }
    const {row,messages} = this.find(body.id);
    if (body.type === 'stop') {
      const worker = this.active.get(row.id);
      if (!this.active.has(row.id)) throw new SessionError('No generation is running.',409);
      if (worker) await worker.send('abort');
      else throw new SessionError('OMP is still preparing this turn.',409);
      return {ok:true};
    }
    if (this.active.has(row.id)) throw new SessionError('This session is busy.',409);
    if (body.type === 'fork') {
      const cutoff = body.beforeMessageId === undefined ? messages.length : messages.findIndex(m => m.id === body.beforeMessageId && m.role === 'user');
      if (cutoff < 0) throw new SessionError('Message not found.',404);
      return {session:this.create(body.title,messages.slice(0,cutoff))};
    }
    if (row.origin !== 'web') throw new SessionError('Terminal sessions are read-only in the WebUI.',409);
    if (row.readOnly) throw new SessionError('This session belongs to another workspace and is read-only here.',409);
    if (body.type === 'hide' || body.type === 'delete') {
      writeFileSync(this.marker(row.id),'hidden\n',{flag:'wx',mode:0o600});
      return {ok:true};
    }
    if (body.type === 'rename') {
      const name = this.title(body.title);
      this.active.set(row.id,null);
      let worker:Rpc|undefined;
      try { worker = this.start(); await this.same(worker,row); await worker.send('set_session_name',{name}); }
      finally { await this.release(worker); this.active.delete(row.id); }
      return {session:this.publicRow(this.find(row.id).row)};
    }
    throw new SessionError('Unknown session operation.');
  }
  async stream(body:Frame, emit:Listener) {
    const {row} = this.find(body.id);
    if (row.origin !== 'web' || row.readOnly || this.active.has(row.id)) throw new SessionError('This session is read-only or busy.',409);
    const value = body.text;
    if (typeof value !== 'string' || !value.trim() || value.length > 64000 || /^[\s﻿]*[!/]/.test(value) || value.includes('@') || value.includes('\0')) throw new SessionError('Send plain text without slash commands or file mentions.');
    if ((body.provider !== undefined || body.model !== undefined) && (![body.provider,body.model].every(v=>typeof v === 'string' && v.length > 0 && v.length <= 250 && !/[\x00-\x1f]/.test(v)))) throw new SessionError('Invalid model selection.');
    this.active.set(row.id,null);
    let worker:Rpc|undefined;
    try {
      worker = this.start();
      await this.same(worker,row);
      if (body.model !== undefined) await worker.send('set_model',{provider:body.provider,modelId:body.model});
      const id = randomUUID();
      let complete:(value:string)=>void = () => {};
      const finished = new Promise<string>(resolve => { complete=resolve; });
      const timer = setTimeout(()=>complete('error'),180_000);
      const unsub = worker.subscribe(frame => {
        if (frame.type === 'prompt_result' && frame.id === id) complete(frame.status);
        else if (frame.type === 'exit') complete('error');
        else if (frame.type === 'message_update') {
          const f = frame.assistantMessageEvent;
          if (f?.type === 'text_delta' && typeof f.delta === 'string') emit({type:'text',text:f.delta});
        } else if (frame.type === 'message_end' && frame.message?.role === 'assistant') {
          emit({type:'message',text:streamText(frame.message.content)});
        }
      });
      let reason: string;
      try {
        const accepted = await worker.send('prompt',{message:value},id);
        if (accepted?.agentInvoked === false) throw new SessionError('OMP did not start a model turn.',422);
        this.active.set(row.id,worker);
        reason = await finished;
        if (reason !== 'completed' && reason !== 'aborted') throw new SessionError('OMP could not complete the model turn.',502);
      } finally { clearTimeout(timer); unsub(); }
      await this.release(worker);
      worker = undefined;
      emit({type:'done',reason});
    } finally { await this.release(worker); this.active.delete(row.id); }
  }
  close() {
    this.closed = true;
    for (const worker of this.workers) worker.close();
    this.workers.clear(); this.active.clear();
  }
}
