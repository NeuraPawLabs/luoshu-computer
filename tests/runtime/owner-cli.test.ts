import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {mkdtemp,rm,access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir,userInfo} from 'node:os';
import {expect,test} from 'vitest';
import {OwnerAccess} from '../../src/development/owner-access.js';
const exec=promisify(execFile);
const run=(...args:string[])=>exec(process.execPath,['--import','tsx','src/runtime/worker-main.ts',...args]);

test('native CLI pairs, revokes and unbinds locally without Engine configuration',async()=>{
 const root=await mkdtemp(join(tmpdir(),'native-cli-'));try{
  const result=JSON.parse((await run('native-pair','--state',root,'--issuer','https://accounts.test','--subject','owner')).stdout);
  const access=new OwnerAccess(root);const paired=access.pair(result.proof);access.close();
  await run('native-revoke','--state',root,'--credential-id',paired.credential_id);
  const revoked=new OwnerAccess(root);expect(()=>revoked.authenticate(paired.credential)).toThrow(/Unauthorized/);revoked.close();
  await run('native-unbind','--state',root);const unbound=new OwnerAccess(root);expect(unbound.binding()).toBeUndefined();unbound.close();
 }finally{await rm(root,{recursive:true,force:true});}
});

test('native-run starts a loopback owner listener with no Engine connection',async()=>{
 const root=await mkdtemp(join(tmpdir(),'native-cli-run-'));
 const marker=join(userInfo().homedir,'.local','state','luoshu-account-execution','owner-native');const markerExisted=await access(marker).then(()=>true,()=>false);
 const child=spawn(process.execPath,['--import','tsx','src/runtime/worker-main.ts','native-run','--state',root,'--root',root,'--port','0'],{stdio:['ignore','pipe','pipe']});
 try{
  const result=await new Promise<any>((resolve,reject)=>{let output='';child.stdout.on('data',data=>{output+=data;const line=output.split('\n')[0];if(line)try{resolve(JSON.parse(line));}catch{}});child.once('exit',()=>reject(Error('native listener exited')));child.stderr.on('data',data=>reject(Error(String(data))));});
  expect(result.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
  expect((await fetch(result.url+'/native/v1/commands',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"action":"roots"}'})).status).toBe(401);
 }finally{child.kill('SIGTERM');await new Promise<void>(resolve=>child.once('exit',()=>resolve()));if(!markerExisted)await rm(marker,{force:true});await rm(root,{recursive:true,force:true});}
});


test('the installed Computer CLI binds the Engine device locally and emits only a public descriptor',async()=>{
 const root=await mkdtemp(join(tmpdir(),'native-cli-bind-'));
 const deviceId=randomUUID(),issuer='https://console.example.test',origin='https://dev.example.test';
 const bind=(id:string)=>exec(process.execPath,['--import','tsx','src/main.ts','native-bind',
  '--state',root,'--issuer',issuer,'--subject','device-owner','--device-id',id,'--endpoint',origin]);
 try {
  const descriptor=JSON.parse((await bind(deviceId)).stdout);
  expect(descriptor).toEqual({issuer,origin,device_id:deviceId,binding_id:expect.any(String)});
  expect(JSON.parse((await bind(deviceId)).stdout)).toEqual(descriptor);
  await expect(bind(randomUUID())).rejects.toMatchObject({stderr:expect.stringContaining('explicitly unbind')});
 } finally { await rm(root,{recursive:true,force:true}); }
});
