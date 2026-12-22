import {COMPUTER_VERSION} from '../cli/version.js';
import type {ChatTelemetry} from '../protocol/development-chat.js';

export class DevelopmentTelemetryPlugin {
  readonly startedAt=Date.now();
  snapshot(at=Date.now()):ChatTelemetry {
    return {
      plugin_id:'luoshu-development',plugin_version:COMPUTER_VERSION,
      capabilities:['turn_timing'],elapsed_ms:Math.max(0,at-this.startedAt),execution_ms:Math.max(0,at-this.startedAt),
    };
  }
}
