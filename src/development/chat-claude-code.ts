import {runStreamJsonChat} from './chat-stream-json.js';
export const runClaudeCodeChat=(context:import('./chat-native.js').ChatAgentContext)=>runStreamJsonChat(context,'claude_code');
