import {expect,test} from 'vitest';
import {resolveComputerPaths} from '../../src/cli/paths.js';
import {renderSystemdUnit} from '../../src/cli/service.js';

test('systemd unit runs the one daemon without root privileges', () => {
  const unit = renderSystemdUnit(resolveComputerPaths('/home/alice'));
  expect(unit).toContain('ExecStart="/home/alice/.local/bin/luoshu-computer" daemon');
  expect(unit).toContain('Restart=on-failure');
  expect(unit).not.toContain('sudo');
});
