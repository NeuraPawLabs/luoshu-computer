import {expect,test} from 'vitest';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DevelopmentAudit,auditedCommand} from '../../src/development/audit.js';

test('persists process and filesystem events from a trace',async()=>{
 const root=await mkdtemp(join(tmpdir(),'luoshu-audit-'));
 const audit=new DevelopmentAudit(root);
 const scope=audit.begin('chat-1','turn-1',{agent:'codex'});
 await writeFile(join(scope.trace_dir,'trace.123'),'123.456789 execve("/usr/bin/git", ["git", "status"], 0x0) = 0\n123.456900 openat(AT_FDCWD, "/tmp/project/file.ts", O_WRONLY|O_CREAT, 0666) = 3</tmp/project/file.ts>\n123.457000 write(3</tmp/project/file.ts>, "abc", 3) = 3\n123.458000 connect(3, {sa_family=AF_INET, sin_port=htons(443)}, 16) = 0\n+++ exited with 0 +++\n','utf8');
 await audit.finish(scope,'completed');
 const result=audit.read('chat-1');
 expect(result.more).toBe(false);
 expect(result.events.map(event=>event.kind)).toEqual(['turn_started','command_executed','file_opened','file_written','network','process_exited','turn_finished']);
 expect(result.events.find(event=>event.kind==='file_opened')).toMatchObject({path:'/tmp/project/file.ts',operation:'write'});
 expect(result.events.find(event=>event.kind==='file_written')).toMatchObject({bytes:3,path:'/tmp/project/file.ts'});
 audit.close();
});

test('wraps Linux Agent commands only when an audit scope is present',()=>{
 const plain=auditedCommand('/usr/bin/git',['status']);
 expect(plain).toEqual({executable:'/usr/bin/git',args:['status']});
});

test('recovers an unfinished trace after a Worker restart',async()=>{
 const root=await mkdtemp(join(tmpdir(),'luoshu-audit-recover-'));
 const first=new DevelopmentAudit(root),scope=first.begin('chat-2','turn-2');
 await writeFile(join(scope.trace_dir,'trace.7'),'123.4 execve("/bin/echo", ["echo", "ok"], 0x0) = 0\n','utf8');
 first.close();
 const second=new DevelopmentAudit(root);
 await second.recover();
 expect(second.read('chat-2').events.map(event=>event.kind)).toEqual(['turn_started','command_executed','turn_finished']);
 second.close();
});
