import {expect,test} from 'vitest';
import {renderAuditSystemdUnit} from '../../src/cli/audit-service.js';

test('root audit service is read-only except for its protected journal and socket',()=>{
 const unit=renderAuditSystemdUnit('apeming',1000,1000);
 expect(unit).toContain('User=root');
 expect(unit).toContain('ProtectSystem=strict');
 expect(unit).toContain('ProtectHome=read-only');
 expect(unit).toContain('ReadOnlyPaths=/sys/fs/cgroup /sys/kernel/btf');
 expect(unit).toContain('ReadWritePaths=/run/luoshu-computer');
 expect(unit).not.toContain('StateDirectory=');
 expect(unit).toContain('CapabilityBoundingSet=CAP_BPF CAP_PERFMON');
 expect(unit).toContain('--uid 1000 --gid 1000');
});
