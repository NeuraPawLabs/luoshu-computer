import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,test} from 'vitest';
import {lockAccountExecution} from '../../src/runtime/account-execution-lock.js';

test('native mode excludes Engine processes under the same OS account, including Engine starts after the native listener exits',async()=>{
 const root=await mkdtemp(join(tmpdir(),'native-account-lock-'));try{
  const engine=await lockAccountExecution('engine',root);
  await expect(lockAccountExecution('native',root)).rejects.toThrow(/separate OS account/);
  await engine();
  await expect(lockAccountExecution('native',root)).rejects.toThrow(/separate OS account/);
  const dedicated=join(root,'dedicated-native');
  const native=await lockAccountExecution('native',dedicated);
  await expect(lockAccountExecution('engine',dedicated)).rejects.toThrow(/separate OS account/);
  await native();await expect(lockAccountExecution('engine',dedicated)).rejects.toThrow(/separate OS account/);
 }finally{await rm(root,{recursive:true,force:true});}
});
