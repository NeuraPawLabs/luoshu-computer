import {timingSafeEqual} from 'node:crypto';
import {Agent, createServer, request as send, type IncomingMessage, type ServerResponse} from 'node:http';
import {Readable, type Duplex} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {ModelProtocol} from '../protocol/model-catalog.js';
import {providerHeaders,type LocalModelRoute} from './model-providers.js';

const paths:Record<ModelProtocol,readonly string[]>={
 anthropic_messages:['messages','messages/count_tokens'],
 openai_chat_completions:['chat/completions'],
 openai_responses:['responses'],
};
const maxBody=16*1024*1024;
const forwardedHeaders=['accept','anthropic-version','anthropic-beta'] as const;
const responseHeaders=['content-type','retry-after','x-request-id','request-id'] as const;
const fail=(response:ServerResponse,status:number,message:string)=>{
 if(response.destroyed||response.writableEnded)return;
 if(response.headersSent){response.destroy();return;}
 response.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify({error:{message}}));
};
const requestPath=(request:IncomingMessage,protocol:ModelProtocol)=>
 request.method==='POST'&&paths[protocol].find(path=>request.url===`/v1/${path}`||request.url===`/v1/${path}?beta=true`);

function permittedHeaders(request:IncomingMessage){
 const headers:Record<string,string>={};
 for(const name of forwardedHeaders){const value=request.headers[name];if(typeof value==='string')headers[name]=value;}
 return headers;
}

export function modelGateway(route:LocalModelRoute,protocol:ModelProtocol,lifetime:AbortSignal){
 return createServer((request,response)=>{void (async()=>{
  if(request.method==='GET'&&request.url==='/v1/models'){
   response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({object:'list',data:[{id:route.upstream_model_id,object:'model',owned_by:'luoshu'}]}));
   return;
  }
  const path=requestPath(request,protocol);
  if(!path){fail(response,404,'Model operation is unavailable');return;}
  const controller=new AbortController();
  response.once('close',()=>controller.abort());
  const signal=AbortSignal.any([lifetime,controller.signal]);
  const chunks:Buffer[]=[];
  let size=0;
  for await(const chunk of request){
   size+=chunk.length;
   if(size>maxBody){fail(response,413,'Model request is too large');return;}
   chunks.push(chunk);
  }
  let body:unknown;
  try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{fail(response,400,'Invalid model request');return;}
  if(!body||typeof body!=='object'||Array.isArray(body)){fail(response,400,'Invalid model request');return;}
  const url=`${route.base_url}/${path}${request.url!.endsWith('?beta=true')?'?beta=true':''}`;
  const backend=await fetch(url,{method:'POST',redirect:'error',signal,
   headers:{...providerHeaders(protocol,route.api_key),...permittedHeaders(request),'content-type':'application/json'},
   body:JSON.stringify({...body,model:route.upstream_model_id})});
  for(const name of responseHeaders){const value=backend.headers.get(name);if(value)response.setHeader(name,value);}
  response.writeHead(backend.status).flushHeaders();
  if(backend.body)await pipeline(Readable.fromWeb(backend.body as import('node:stream/web').ReadableStream),response,{signal});
  else response.end();
 })().catch(()=>fail(response,502,'Model backend is unavailable'));});
}

export function modelClientProxy(protocol:ModelProtocol,token:string,connect:(signal:AbortSignal)=>Promise<Duplex>,lifetime:AbortSignal){
 return createServer((request,response)=>{void (async()=>{
  const supplied=request.headers['x-api-key']??request.headers.authorization?.replace(/^Bearer /u,'')??'';
  if(typeof supplied!=='string'||Buffer.byteLength(supplied)!==token.length||!timingSafeEqual(Buffer.from(supplied),Buffer.from(token))){
   fail(response,401,'Model session authorization required');return;
  }
  const controller=new AbortController();
  response.once('close',()=>controller.abort());
  const signal=AbortSignal.any([lifetime,controller.signal]);
  if(request.method==='GET'&&request.url==='/v1/models'){
   const socket=await connect(signal);
   const agent=new Agent({keepAlive:false});agent.createConnection=()=>socket;
   const target=send({path:request.url,method:'GET',agent,signal},incoming=>{
    for(const name of responseHeaders){const value=incoming.headers[name];if(value)response.setHeader(name,value);}
    response.writeHead(incoming.statusCode??502).flushHeaders();
    void pipeline(incoming,response).catch(()=>response.destroy());
   });
   target.once('error',()=>fail(response,502,'Temporary model connection is unavailable'));
   target.end();
   return;
  }
  if(!requestPath(request,protocol)){fail(response,404,'Model operation is unavailable');return;}
  const socket=await connect(signal);
  if(signal.aborted){socket.destroy();return;}
  const agent=new Agent({keepAlive:false});
  agent.createConnection=()=>socket;
  const target=send({path:request.url,method:'POST',agent,signal,headers:{...permittedHeaders(request),'content-type':'application/json'}},incoming=>{
   for(const name of responseHeaders){const value=incoming.headers[name];if(value)response.setHeader(name,value);}
   response.writeHead(incoming.statusCode??502).flushHeaders();
   void pipeline(incoming,response).catch(()=>response.destroy());
  });
  response.once('close',()=>agent.destroy());
  target.once('error',()=>fail(response,502,'Temporary model connection is unavailable'));
  request.once('error',()=>target.destroy());
  request.pipe(target);
 })().catch(()=>fail(response,502,'Temporary model connection is unavailable'));});
}
