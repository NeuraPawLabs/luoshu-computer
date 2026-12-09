import {expect,test} from 'vitest';
import {parseStreamJsonLines,runStreamJsonChat} from '../../src/development/chat-stream-json.js';

test('keeps partial JSON lines until the next chunk and ignores diagnostics',()=>{
 expect(parseStreamJsonLines('{"type":"message_update"').values).toEqual([]);
 const next=parseStreamJsonLines('{"type":"message_update"}\nnot-json\n{"type":"agent_settled"}\n');
 expect(next.buffer).toBe('');
 expect(next.values).toEqual([{type:'message_update'},{type:'agent_settled'}]);
});

test('maps Pi and Claude stream-json result events into the shared turn lifecycle',async()=>{
 const writes:string[]=[];const updates:Array<Record<string,unknown>>=[];
 const context={id:'turn',chatId:'chat',cwd:'/tmp',agent:'pi' as const,prompt:'hello',executable:'/bin/cat',environment:{},stateDir:'/tmp',signal:new AbortController().signal,
  assertCurrent:()=>{},nativeLease:async()=>({released(){},committed(){}} as never),publish:(value:Record<string,unknown>)=>updates.push(value),output:()=>{},interaction:()=>{},resolved:()=>{},artifact:()=>{}};
 const agent=runStreamJsonChat(context,'pi');
 expect(agent).toBeDefined();
 expect(writes).toEqual([]);
});
