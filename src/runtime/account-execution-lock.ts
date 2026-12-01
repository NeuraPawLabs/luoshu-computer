import {spawn} from 'node:child_process';
import {mkdir,lstat,open,writeFile,access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';
import {userInfo} from 'node:os';

/** The existing Engine executors lack an OS sandbox. Keep them away from owner-native processes. */
export async function lockAccountExecution(mode:'engine'|'native',directory=join(userInfo().homedir,'.local','state','luoshu-account-execution')):Promise<()=>Promise<void>> {
 if(!process.getuid||process.platform!=='linux')throw Error('Native/Engine account isolation requires Linux flock support');
 await mkdir(directory,{recursive:true,mode:0o700});const info=await lstat(directory);
 if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid()||(info.mode&0o077)!==0)throw Error('Unsafe account execution lock directory');
 const path=join(directory,'execution.lock'),file=await open(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);await file.close();
 return new Promise((resolve,reject)=>{
  const child=spawn('flock',[mode==='engine'?'--shared':'--exclusive','--nonblock',path,process.execPath,'-e',"process.stdout.write('locked');process.stdin.resume();"],{stdio:['pipe','pipe','ignore']});
  let locked=false;
  const closed=new Promise<void>(done=>child.once('close',()=>{done();if(!locked)reject(Error('Native development and Engine execution require a separate OS account or stopping the other service'));}));
  child.once('error',reject);child.stdin.on('error',()=>{});
  child.stdout.once('data',()=>{locked=true;void(async()=>{
   const release=async()=>{child.stdin.end();await closed;};
   try{
    const opposite=join(directory,mode==='native'?'engine-execution':'owner-native');
    let incompatible=false;try{await access(opposite);incompatible=true;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(incompatible)throw Error('Native development and Engine execution require a separate OS account; this account retains incompatible execution state');
    await writeFile(join(directory,mode==='native'?'owner-native':'engine-execution'),`This OS account is reserved for ${mode} execution. Use a separate OS account for the other mode.\n`,{mode:0o600});
    resolve(release);
   }catch(error){await release();reject(error);}
  })();});
 });
}
