import {mkdir,rename,writeFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {ComputerPaths} from './paths.js';

const exec=promisify(execFile);
const auditService='/etc/systemd/system/luoshu-computer-audit.service';
const collector='/usr/local/lib/luoshu-computer/audit-collector-daemon.js';
const runtime='/usr/local/lib/luoshu-computer/node';
const socket='/run/luoshu-computer/audit.sock';
const auditLog='/var/lib/luoshu-computer/audit';

export function renderAuditSystemdUnit(user:string,uid=process.getuid?.()??0,gid=process.getgid?.()??0):string {
 return `[Unit]\nDescription=Luoshu protected development audit collector\nAfter=local-fs.target\n\n[Service]\nType=simple\nUser=root\nGroup=${user}\nExecStart=${runtime} ${collector} ${socket} --uid ${uid} --gid ${gid}\nRestart=on-failure\nRestartSec=2s\nRuntimeDirectory=luoshu-computer\nRuntimeDirectoryMode=0770\nStateDirectory=luoshu-computer/audit\nProtectSystem=strict\nProtectHome=read-only\nPrivateTmp=true\nPrivateDevices=true\nNoNewPrivileges=true\nRestrictAddressFamilies=AF_UNIX\nReadOnlyPaths=/sys/fs/cgroup /sys/kernel/btf\nReadWritePaths=${auditLog} /run/luoshu-computer\nCapabilityBoundingSet=CAP_BPF CAP_PERFMON\nAmbientCapabilities=CAP_BPF CAP_PERFMON\n\n[Install]\nWantedBy=multi-user.target\n`;
}

export async function installRootAuditService(paths:ComputerPaths,user:string,runRoot:(command:string,args:string[])=>Promise<void>):Promise<void>{
 if(process.platform!=='linux')return;
 const source=join(paths.current,'app','dist','development','audit-collector-daemon.js');
 await runRoot('install',['-d','-o','root','-g','root','-m','0755','/usr/local/lib/luoshu-computer']);
 await runRoot('install',['-o','root','-g','root','-m','0755',join(paths.current,'runtime','node'),runtime]);
 await runRoot('install',['-o','root','-g','root','-m','0755',source,collector]);
 await runRoot('install',['-d','-o','root','-g',user,'-m','0770',auditLog]);
 const temporary=`${auditService}.new-${process.pid}`;
 const content=renderAuditSystemdUnit(user);
 await mkdir(join(paths.root,'audit-install'),{recursive:true,mode:0o700});
 const local=join(paths.root,'audit-install',basename(temporary));
 await writeFile(local,content,{mode:0o600});
 await runRoot('install',['-o','root','-g','root','-m','0644',local,auditService]);
 await rename(local,join(paths.root,'audit-install','installed')).catch(()=>undefined);
 await runRoot('systemctl',['daemon-reload']);
 await runRoot('systemctl',['enable','--now',basename(auditService)]);
}

export async function removeRootAuditService(runRoot:(command:string,args:string[])=>Promise<void>):Promise<void>{
 if(process.platform!=='linux')return;
 await runRoot('systemctl',['disable','--now',basename(auditService)]).catch(()=>undefined);
 await runRoot('rm',['-f',auditService,collector,runtime]);
 await runRoot('rmdir',['--ignore-fail-on-non-empty','/usr/local/lib/luoshu-computer']).catch(()=>undefined);
 await runRoot('systemctl',['daemon-reload']).catch(()=>undefined);
}

export const auditServicePaths={service:auditService,collector,socket,auditLog};
export async function rootAuditServiceInstalled():Promise<boolean>{
 try { await (await import('node:fs/promises')).access(auditService);return true; } catch { return false; }
}
