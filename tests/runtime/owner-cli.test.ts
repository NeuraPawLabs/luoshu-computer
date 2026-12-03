import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,test} from 'vitest';
import {OwnerAccess} from '../../src/development/owner-access.js';

const exec=promisify(execFile);
const run=(...args:string[])=>exec(process.execPath,['--import','tsx','src/main.ts',...args]);

test('the Computer CLI can revoke a managed credential and clear its local binding',async()=>{
 const root=await mkdtemp(join(tmpdir(),'native-cli-'));
 const access=new OwnerAccess(root);
 try {
  const issuer='https://console.example.test',subject='owner',device=randomUUID(),iat=Date.now();
  const {binding_id}=access.bindDevelopment({issuer,subject},device);
  const {credential,credential_id}=access.redeemDevelopmentTicket({iss:issuer,sub:subject,aud:issuer,device_id:device,binding_id,iat,exp:iat+60_000,jti:randomUUID()});
  await run('native-revoke','--state',root,'--credential-id',credential_id);
  expect(()=>access.authenticate(credential)).toThrow(/Unauthorized/);
  await run('native-unbind','--state',root);
  expect(access.binding()).toBeUndefined();
 } finally {access.close();await rm(root,{recursive:true,force:true});}
});
