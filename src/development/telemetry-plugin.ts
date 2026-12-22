import {COMPUTER_VERSION} from '../cli/version.js';
import type {ChatTelemetry} from '../protocol/development-chat.js';

const estimateTokens=(value:string)=>Math.max(1,Math.ceil([...value].length/4));

export class DevelopmentTelemetryPlugin {
  readonly startedAt=Date.now();
  constructor(private readonly windowTokens?:number) {}
  snapshot(input:string,output:string,at=Date.now()):ChatTelemetry {
    const telemetry:ChatTelemetry={
      plugin_id:'luoshu-development',plugin_version:COMPUTER_VERSION,
      capabilities:['turn_timing','context_usage'],elapsed_ms:Math.max(0,at-this.startedAt),execution_ms:Math.max(0,at-this.startedAt),
      context:{used_tokens:estimateTokens(`${input}\n${output}`),window_tokens:this.windowTokens??null,cached_input_tokens:null,source:'estimated',at},
    };
    return telemetry;
  }
}
