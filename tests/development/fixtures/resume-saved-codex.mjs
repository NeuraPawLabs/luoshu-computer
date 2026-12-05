import assert from 'node:assert/strict';
import {execFile as execFileCallback} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {DevelopmentChat} from '../../../dist/lib/development/development-chat.js';
import {DevelopmentRootPolicy} from '../../../dist/lib/development/root-policy.js';

// Run after npm run build on Linux with Codex and systemd user services available.
const execFile=promisify(execFileCallback);
const repo=fileURLToPath(new URL('../../../',import.meta.url));
const fixture=await mkdtemp(join(repo,'.saved-codex-fixture-'));
const cwd=join(fixture,'project');
const codexHome=join(fixture,'codex');
const environment={PATH:process.env.PATH,HOME:fixture,CODEX_HOME:codexHome};
const requests=[];

const server=createServer(async (request,response)=>{
  if (request.url!=='/v1/responses') {
    response.writeHead(404).end();
    return;
  }
  let raw='';
  for await (const chunk of request) raw+=chunk;
  requests.push(JSON.parse(raw));
  const turn=requests.length;
  const text=turn===1?'Saved fixture response':'Continued fixture response';
  const item={id:`msg_fixture_${turn}`,type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
  const usage={input_tokens:10,input_tokens_details:{cached_tokens:0},output_tokens:3,output_tokens_details:{reasoning_tokens:0},total_tokens:13};
  const id=`resp_fixture_${turn}`;
  const events=[
    {type:'response.created',response:{id,status:'in_progress'}},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
    {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:text},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{id,status:'completed',output:[item],usage}},
  ];
  response.writeHead(200,{'Content-Type':'text/event-stream'});
  for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
});

let worker;
try {
  await Promise.all([mkdir(cwd),mkdir(codexHome)]);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  await writeFile(join(codexHome,'config.toml'),`model="gpt-5.4"
model_provider="fixture"
[model_providers.fixture]
name="Local fixture"
base_url="http://127.0.0.1:${server.address().port}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
`);
  const first='First historical fixture prompt';
  const terminal=execFile('codex',['exec','--json','--skip-git-repo-check','-C',cwd,first],{cwd,env:environment,timeout:25000});
  terminal.child.stdin.end();
  const {stdout}=await terminal;
  const started=stdout.trim().split('\n').map(line=>JSON.parse(line)).find(event=>event.type==='thread.started');
  assert.match(started.thread_id,/^[a-zA-Z0-9_-]+$/u);
  assert.equal(requests.length,1);

  worker=new DevelopmentChat({stateDir:join(fixture,'worker'),binding:randomUUID(),policy:new DevelopmentRootPolicy({roots:[cwd]}),
    loadEnvironment:async()=>environment});
  const catalog=await worker.handle({action:'chat_saved_catalog'});
  assert.equal(catalog.sessions[0]?.id,started.thread_id);
  const history=await worker.handle({action:'chat_saved_history',path:cwd,agent:'codex',native_session_id:started.thread_id});
  assert.ok(history.messages.some(message=>message.text==='Saved fixture response'));
  assert.equal(requests.length,1);
  const turn_id=randomUUID();
  const second='Second Worker fixture prompt';
  const admitted=await worker.handle({action:'chat_turn_start',turn_id,chat_id:randomUUID(),agent:'codex',path:cwd,
    native_session_id:started.thread_id,text:second});
  assert.equal(admitted.turn.native_session_id,started.thread_id);
  let outcome;
  for (let attempt=0;attempt<250;attempt++) {
    const {turn}=await worker.handle({action:'chat_turn_read',turn_id});
    outcome=turn;
    if (!['running','waiting'].includes(turn?.status)) break;
    await delay(100);
  }
  assert.equal(outcome?.status,'completed',JSON.stringify(outcome));
  assert.equal(outcome.native_session_id,started.thread_id);
  assert.equal(outcome.reply,'Continued fixture response');
  assert.equal(requests.length,2);
  assert.ok(JSON.stringify(requests[1].input).includes(first));
  assert.ok(JSON.stringify(requests[1].input).includes(second));
  assert.equal((await worker.handle({action:'chat_saved_catalog'})).sessions.length,0);
  console.log('Codex completed the resumed Worker turn with the original native session ID and earlier prompt.');
} catch (error) {
  console.error(error.message);
  if (error.stderr) console.error(error.stderr);
  if (error.stdout) console.error(error.stdout);
  process.exitCode=1;
} finally {
  try {await worker?.close();}
  finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(fixture,{recursive:true,force:true});
  }
}
