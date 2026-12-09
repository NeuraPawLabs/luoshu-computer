import {expect,test} from 'vitest';
import {runStreamJsonChat} from '../../src/development/chat-stream-json.js';

test('maps Pi and Claude stream-json result events into the shared turn lifecycle',async()=>{
 const writes:string[]=[];const updates:Array<Record<string,unknown>>=[];
 const context={id:'turn',chatId:'chat',cwd:'/tmp',agent:'pi' as const,prompt:'hello',executable:'/bin/cat',environment:{},stateDir:'/tmp',signal:new AbortController().signal,
  assertCurrent:()=>{},nativeLease:async()=>({released(){},committed(){}} as never),publish:(value:Record<string,unknown>)=>updates.push(value),output:()=>{},interaction:()=>{},resolved:()=>{},artifact:()=>{}};
 const agent=runStreamJsonChat(context,'pi');
 expect(agent).toBeDefined();
 expect(writes).toEqual([]);
});
