// Optional post-build SDK integration check. Run with a disposable HOME and an empty environment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, validateToolArguments } from '@earendil-works/pi-ai';
import * as host from '@jmfederico/pi-web/server-plugin-api';
import companion from '../dist/companion.js';
import plugin from '../dist/server-plugin.js';

const prompt = 'Check the synthetic export';
const draft = {name:'fixture', prompt, model:{mode:'default'}, thinking:{mode:'default'}, trigger:{type:'watch', intervalMs:60000, match:'equals', equals:true, source:{command:'/bin/echo', args:['{"value":true}']}}};
const create = {action:'create', notifyOrigin:true, draft};
async function until(get, check, ms=4000) {
  const end = Date.now()+ms;
  let value;
  do { value = await get(); if (check(value)) return value; await sleep(10); } while (Date.now()<end);
  assert.fail('Timed out: '+JSON.stringify(value));
}
function gate() {
  let release;
  const wait = new Promise(resolve=>{ release=resolve; });
  return {wait,release};
}
function userTexts(s) {
  return s.session.messages.filter(m=>m.role==='user').map(m=>typeof m.content==='string'?m.content:m.content.map(c=>c.text).join(''));
}
async function fixture(t) {
  const cwd = mkdtempSync(join(process.cwd(),'.origin-qa-'));
  const agentDir = join(cwd,'agent');
  const saved = join(cwd,'sessions');
  const lifetime = new AbortController();
  const sessions = new Map();
  const operations = [], reads = [], created = [], archives = [], errors = [];
  const controls = {archived:false};
  const project = {id:'p', name:'QA', path:cwd};
  const workspace = {id:'w', projectId:'p', label:'QA', path:cwd, isMain:true};
  let activation;
  t.after(async()=>{
    controls.readGate?.release();
    lifetime.abort();
    await activation?.dispose?.(lifetime.signal);
    for (const entry of sessions.values()) { entry.modelGate?.release(); entry.session.dispose(); entry.bus.clear(); }
    rmSync(cwd,{recursive:true,force:true});
  });
  const raw = (input, signal=lifetime.signal) => activation.peer.request({scope:{kind:'machine'},operation:'manage',signal,input:structuredClone(input)});
  async function open(path) {
    const manager = path ? SessionManager.open(path,saved) : SessionManager.create(cwd,saved);
    const bus = createEventBus();
    const entry = {bus,auth:true,streams:0};
    const settingsManager = SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false}});
    const runtime = await ModelRuntime.create({authPath:join(agentDir,'auth.json'),modelsPath:null,modelsStorePath:join(agentDir,'models'),allowModelNetwork:false,refreshOnCreate:false});
    const model = runtime.getModels('openai')[0];
    assert.ok(model);
    runtime.hasConfiguredAuth = () => entry.auth;
    runtime.checkAuth = async () => undefined;
    runtime.streamSimple = (m) => {
      entry.streams++;
      const stream = createAssistantMessageEventStream();
      const message = {role:'assistant', content:[{type:'text',text:'Synthetic reply'}], api:m.api,provider:m.provider,model:m.id,stopReason:'stop',timestamp:Date.now(),usage:{input:3,output:2,cacheRead:0,cacheWrite:0,totalTokens:5,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
      void (async()=>{ await entry.modelGate?.wait; stream.push({type:'done',reason:'stop',message}); stream.end(message); })();
      return stream;
    };
    const loader = new DefaultResourceLoader({cwd,agentDir,settingsManager,eventBus:bus,extensionFactories:[companion],noExtensions:true,noContextFiles:true,noSkills:true,noThemes:true,noPromptTemplates:true});
    await loader.reload();
    const {session} = await createAgentSession({cwd,agentDir,model,modelRuntime:runtime,resourceLoader:loader,settingsManager,sessionManager:manager,noTools:'builtin'});
    entry.session=session;
    entry.id=session.sessionId;
    assert.equal(entry.id,manager.getSessionId());
    sessions.set(entry.id,entry);
    bus.on('pi-web:companion-backend:discover', ({pluginId,accept})=>{
      if(pluginId==='automations') accept(()=>({machineId:'local',forScope:scope=>({request:(operation,input,opts)=>{
        assert.equal(scope.kind,'machine'); assert.equal(operation,'manage'); assert.equal(sessions.get(entry.id),entry);
        return raw(input,opts.signal);
      }})}));
    });
    await session.bindExtensions({onError:error=>errors.push({event:error.event,error:error.error})});
    assert.ok(session.getToolDefinition('automations'));
    entry.query = async (input)=>{
      const tool=session.getToolDefinition('automations');
      const ctx=session.extensionRunner.createToolContext('qa',lifetime.signal);
      const args=validateToolArguments(tool,{type:'toolCall',id:'qa',name:'automations',arguments:structuredClone(input)});
      return (await tool.execute('qa',args,lifetime.signal,undefined,ctx)).details;
    };
    return entry;
  }
  function evict(entry) {
    const path = entry.session.sessionFile;
    assert.ok(existsSync(path));
    entry.session.dispose(); entry.bus.clear(); sessions.delete(entry.id);
    controls.reopen = {path,id:entry.id};
  }
  const unused = ()=>{throw Error('unexpected capability call');};
  const checkTarget = target=>{assert.equal(target.projectId,'p'); assert.equal(target.workspaceId,'w');};
  const capabilities = {
    workspaces:{version:1,resolve:async target=>{checkTarget(target);return {project,workspace};}},
    catalog:{version:1,projects:{list:async()=>[project],get:unused},workspaces:{list:async()=>[workspace],get:unused},sessions:{list:async()=>[],get:unused}},
    'session-lifecycle':{version:1,get:async target=>{checkTarget(target);return {sessionId:target.sessionId,pinned:false,archived:controls.archived};},archive:async target=>archives.push(target),pin:unused,unpin:unused,delete:unused,restore:unused},
    'session-state':{version:1,read:async(target,ns,{signal})=>{
      checkTarget(target); assert.equal(ns,'automations'); reads.push(target.sessionId);
      await controls.readGate?.wait; signal.throwIfAborted();
      if(controls.readError) throw Error('Session not found');
      if(!sessions.has(target.sessionId)) {
        assert.equal(controls.reopen?.id,target.sessionId);
        const reopened = await open(controls.reopen.path);
        assert.equal(reopened.id,target.sessionId);
      }
      return {revision:''};
    },write:unused},
    'pi-sessions':{version:1,create:async target=>{checkTarget(target);const entry=await open(); created.push(entry.id);return {sessionId:entry.id};},run:unused},
    'pi-session-events':{version:1,connect:async target=>{
      checkTarget(target);
      const entry=sessions.get(target.sessionId);
      if(!entry) throw Error('Not hosted');
      const abort=new AbortController();
      return {signal:abort.signal, close:()=>abort.abort(),on:(channel,cb)=>entry.bus.on(channel,value=>{
        if(controls.dropReply && value.operation==='notice') {abort.abort();return;}
        cb(value);
      }),emit:(channel,value)=>{operations.push([entry.id,value.operation]);entry.bus.emit(channel,value);}};
    }},
  };
  const logger={info(){},warn(){},error(){},debug(){}};
  activation=await plugin.activate({apiVersion:5,pluginId:'automations',packageRoot:process.cwd(),dataDirectory:cwd,settings:{},signal:lifetime.signal,lifetimeSignal:lifetime.signal,logger,execFile:unused});
  const descriptors=Object.values(host).filter(x=>x?.pluginId==='pi-web.host');
  await activation.start({signal:lifetime.signal,capabilities:{resolve:requested=>{
    const descriptor=descriptors.find(x=>x.id===requested.id&&x.version===requested.version);
    return requested.parse(descriptor.parse(capabilities[requested.id]));
  }}});
  const origin=await open();
  const inspect=id=>raw({action:'inspect',automationId:id});
  const run=async id=>(await raw({action:'run',automationId:id,expectedRevision:1})).run;
  const terminal=id=>until(()=>inspect(id),v=>['completed','unknown','failed','cancelled'].includes(v.runs[0]?.status));
  const save=async (input=create)=>(await origin.query(input)).definition.id;
  return {origin,save,open,evict,sessions,operations,reads,created,archives,errors,controls,raw,inspect,run,terminal};
}

test('real SDK origin proof while streaming; wrong bus, forged token and replay after invocation rejected; follow-up delivered once',async t=>{
  const f=await fixture(t);
  const other=await f.open();
  const {origin}=f;
  const scoped={...create,projectId:'p',workspaceId:'w'};
  await assert.rejects(f.raw({...scoped,originProof:{sessionId:other.id,token:'forged'}}),/proof failed/);
  let proof;
  const detach=origin.bus.on('pi-web-automations:reply:v1',v=>{if(v.operation==='prove') proof=v.token;});
  origin.modelGate=gate();
  const pending=origin.session.prompt('Existing interactive turn');
  await until(()=>origin.streams,v=>v===1);
  const id=await f.save(); detach();
  assert.ok(proof);
  for(const sessionId of [origin.id,other.id]) await assert.rejects(f.raw({...scoped,originProof:{sessionId,token:proof}}),/proof failed/);
  assert.equal((await f.inspect(id)).definition.trigger.originSessionId,origin.id);
  await f.run(id);
  const {runs:[run]}=await f.terminal(id);
  assert.equal(run.status,'completed'); assert.equal(run.reason,'notice_submitted'); assert.equal(run.sessionId,undefined);
  assert.deepEqual(origin.session.getFollowUpMessages(),[prompt]); assert.deepEqual(origin.session.getSteeringMessages(),[]);
  origin.modelGate.release(); await pending;
  assert.deepEqual(userTexts(origin),['Existing interactive turn',prompt]); assert.deepEqual(userTexts(other),[]);
  assert.deepEqual(f.created,[]); assert.deepEqual(f.errors,[]);
  await f.raw({action:'archive',archiveSessions:true,automationId:id,expectedRevision:1}); assert.deepEqual(f.archives,[]);
});

test('real one-shot check rehosts evicted session from Pi JSONL under the same ID before notice',async t=>{
  const f=await fixture(t);
  await f.origin.session.prompt('Persisted history');
  const id=await f.save({...create,activate:true});
  f.evict(f.origin);
  const {runs:[run],definition}=await f.terminal(id);
  assert.equal(run.status,'completed'); assert.ok(definition.watchState.triggeredAt); assert.equal(definition.enabled,false);
  const reopened=f.sessions.get(f.origin.id);
  assert.notEqual(reopened,f.origin);
  await until(()=>reopened.streams,v=>v===1);
  assert.deepEqual(userTexts(reopened),['Persisted history',prompt]);
  assert.deepEqual(f.reads,[f.origin.id]); assert.deepEqual(f.operations,[[f.origin.id,'prove'],[f.origin.id,'notice']]);
  assert.deepEqual(f.created,[]); assert.deepEqual(f.errors,[]);
});

for (const [mode,expected] of [['archived',/Origin archived/],['readError',/Session not found/]]) test(`${mode} fails without fallback`,async t=>{
  const f=await fixture(t); const id=await f.save(); f.controls[mode]=true;
  await f.run(id); const {runs:[run]}=await f.terminal(id);
  assert.equal(run.status,'failed'); assert.match(run.error,expected);
  assert.deepEqual(f.operations,[[f.origin.id,'prove']]); assert.deepEqual(f.created,[]); assert.deepEqual(userTexts(f.origin),[]);
  if(mode==='archived') assert.deepEqual(f.reads,[]);
});

test('lost acknowledgement with actual submission is unknown, cannot run again',async t=>{
  const f=await fixture(t); const id=await f.save(); f.controls.dropReply=true;
  await f.run(id); const {runs:[run]}=await f.terminal(id);
  assert.equal(run.status,'unknown'); assert.deepEqual(userTexts(f.origin),[prompt]); assert.deepEqual(f.created,[]);
  await assert.rejects(f.run(id),/unconfirmed/);
});

test('cancel while state read held prevents any submission and settles cancelled',async t=>{
  const f=await fixture(t); const id=await f.save(); f.controls.readGate=gate();
  const run=await f.run(id); await until(()=>f.reads.length,v=>v===1);
  const result=await f.raw({action:'cancel',automationId:id,runId:run.id}); assert.equal(result.run.status,'cancelling');
  f.controls.readGate.release(); const {runs:[final]}=await f.terminal(id);
  assert.deepEqual(f.operations,[[f.origin.id,'prove']]); assert.deepEqual(userTexts(f.origin),[]); assert.deepEqual(f.created,[]);
  const retry=await f.run(id).then(()=> 'accepted',err=>err.message);
  t.diagnostic(JSON.stringify({status:final.status,reason:final.reason,error:final.error,retry}));
  assert.equal(final.status,'cancelled');
});

test('Pi admission rejected before a turn must not report completed or test the revision',async t=>{
  const f=await fixture(t); const id=await f.save(); f.origin.auth=false;
  await f.run(id); const {runs:[run],definition}=await f.terminal(id);
  await until(()=>f.errors,v=>v.some(e=>e.event==='send_user_message'));
  assert.deepEqual(userTexts(f.origin),[]); assert.equal(f.origin.streams,0);
  t.diagnostic(JSON.stringify({status:run.status,reason:run.reason,testedRevision:definition.testedRevision,errors:f.errors,streams:f.origin.streams}));
  assert.notEqual(run.status,'completed'); assert.equal(definition.testedRevision,undefined);
});

test('archive completes after lifecycle snapshot but before state read opens saved origin: no turn in archive',async t=>{
  const f=await fixture(t); await f.origin.session.prompt('Before archive'); const id=await f.save(); f.evict(f.origin);
  f.controls.readGate=gate(); await f.run(id); await until(()=>f.reads.length,v=>v===1);
  f.controls.archived=true; f.controls.readGate.release();
  const {runs:[run]}=await f.terminal(id); const reopened=f.sessions.get(f.origin.id);
  if(run.status==='completed') await until(()=>reopened.streams,v=>v===1);
  t.diagnostic(JSON.stringify({status:run.status,reason:run.reason,archived:f.controls.archived,userMessages:userTexts(reopened)}));
  assert.deepEqual(userTexts(reopened),['Before archive']);
});

test('ordinary watch still creates separate session, records model, settlement, usage, and no origin notice',async t=>{
  const f=await fixture(t); const id=await f.save({action:'create',draft,activate:true});
  const {runs:[run]}=await f.terminal(id);
  assert.equal(run.status,'completed'); assert.equal(f.created.length,1); assert.equal(run.sessionId,f.created[0]); assert.notEqual(run.sessionId,f.origin.id);
  assert.equal(run.actualModel.provider,'openai'); assert.equal(run.usage.tokens.total,5);
  assert.deepEqual(f.operations,[[run.sessionId,'prepare'],[run.sessionId,'run']]); assert.deepEqual(f.reads,[]);
  assert.deepEqual(userTexts(f.origin),[]); assert.deepEqual(userTexts(f.sessions.get(run.sessionId)),[prompt]); assert.deepEqual(f.errors,[]);
});
