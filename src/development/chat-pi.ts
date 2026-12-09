import {runStreamJsonChat} from './chat-stream-json.js';
export const runPiChat=(context:import('./chat-native.js').ChatAgentContext)=>runStreamJsonChat(context,'pi');
