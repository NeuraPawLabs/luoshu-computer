import {expect,test} from 'vitest';
import {codexTelemetry} from '../../src/development/chat-codex.js';
import {openCodeTelemetry,providerTelemetry} from '../../src/development/chat-native.js';
import {DevelopmentTelemetryPlugin} from '../../src/development/telemetry-plugin.js';

test('uses exact provider input usage and never treats total tokens as context input',()=>{
 expect(providerTelemetry({usage:{input_tokens:120,output_tokens:30,input_tokens_details:{cached_tokens:12}}})).toEqual({context:{used_tokens:120,window_tokens:null,cached_input_tokens:12,source:'provider',at:expect.any(Number)}});
 expect(providerTelemetry({message:{usage:{input:55,output:8,cacheRead:4}}})).toEqual({context:{used_tokens:55,window_tokens:null,cached_input_tokens:4,source:'provider',at:expect.any(Number)}});
 expect(providerTelemetry({usage:{total_tokens:150,output_tokens:30}})).toBeUndefined();
});

test('reads OpenCode message token usage from its message info',()=>{
 expect(openCodeTelemetry({info:{tokens:{input:321,output:44,reasoning:8,cache:{read:77,write:0}}}})).toEqual({context:{used_tokens:321,window_tokens:null,cached_input_tokens:77,source:'provider',at:expect.any(Number)}});
});

test('uses Codex provider context occupancy, not billable input tokens',()=>{
 const breakdown={inputTokens:400,cachedInputTokens:50,outputTokens:100,reasoningOutputTokens:20,totalTokens:500};
 expect(codexTelemetry({last:breakdown,total:{...breakdown,inputTokens:700,totalTokens:800},modelContextWindow:128000})).toEqual({context:{used_tokens:500,window_tokens:128000,cached_input_tokens:50,source:'provider',at:expect.any(Number)}});
 expect(codexTelemetry({last:{...breakdown,inputTokens:1,totalTokens:1200},total:{...breakdown,inputTokens:701,totalTokens:2000},modelContextWindow:128000})).toMatchObject({context:{used_tokens:1200}});
});

test('does not invent context tokens when the provider did not report them',()=>{
 const telemetry=new DevelopmentTelemetryPlugin().snapshot(Date.now());
 expect(telemetry).not.toHaveProperty('context');
});
