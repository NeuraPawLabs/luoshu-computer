import {createServer as createHttpServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {mkdir,readdir,rm} from 'node:fs/promises';
import {validateDevelopmentRoots} from './root-policy.js';
import {join} from 'node:path';
import {agentIdSchema, type AgentId} from '../protocol/index.js';
import {OwnerAccess} from './owner-access.js';
import {DevelopmentService} from './service.js';
import {DevelopmentKeyUnavailable, DevelopmentTicketVerifier} from './development-ticket.js';
import {resolveDevelopmentAgent} from './sessions.js';

export interface OwnerServerOptions {
 stateDir:string; roots:string[];
 agentPaths?:Partial<Record<AgentId,string>>; maxSessions?:number;
}
class HttpFailure extends Error {constructor(readonly status:number,message:string){super(message);}}
const unauthorized=()=>new HttpFailure(401,'Unauthorized');
async function jsonBody(request:IncomingMessage):Promise<any> {
 if(request.headers['content-type']?.split(';')[0].trim()!=='application/json')throw new HttpFailure(415,'Expected application/json');
 let size=0;const chunks:Buffer[]=[];
 for await (const chunk of request){size+=chunk.length;if(size>1024*1024)throw new HttpFailure(413,'Request too large');chunks.push(Buffer.from(chunk));}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new HttpFailure(400,'Invalid JSON');}
}
export async function startOwnerDevelopmentServer(options:OwnerServerOptions):Promise<{url:string;close:()=>Promise<void>}> {
 const roots=validateDevelopmentRoots(options.roots);
 const access=new OwnerAccess(options.stateDir);
 const ticketVerifier = new DevelopmentTicketVerifier();
 const services=new Map<string,Promise<DevelopmentService>>();
 let transitions:Promise<unknown>=Promise.resolve();
 let closing=false;
 const getService=(generation:string):Promise<DevelopmentService>=>{
  let service=services.get(generation);
  if(!service){const previousServices=[...services];service=transitions.catch(()=>{}).then(async()=>{
   if(access.binding()?.generation!==generation)throw unauthorized();
   // A local rebind revokes the old process catalog and discards its Harness store.
   // Finish termination before the new owner can launch a shell under this account.
   for(const [previous,pending] of previousServices)if(previous!==generation){const prior=await pending.catch(()=>undefined);if(prior)await prior.stopAll();}
   const generations=join(options.stateDir,'native-development','generations');
   await mkdir(generations,{recursive:true,mode:0o700});
   for(const previous of await readdir(generations))if(previous!==generation)await rm(join(generations,previous),{recursive:true,force:true});
   const home=join(generations,generation);
   const codexHome=join(home,'codex'),dataHome=join(home,'data'),opencodeDataDir=join(dataHome,'opencode');
   await Promise.all([codexHome,opencodeDataDir].map(path=>mkdir(path,{recursive:true,mode:0o700})));
   return new DevelopmentService({roots,agentPaths:options.agentPaths,maxSessions:options.maxSessions,leaseMs:null,codexHome,opencodeDataDir,harnessEnv:{CODEX_HOME:codexHome,XDG_DATA_HOME:dataHome,OPENCODE_DATA_DIR:opencodeDataDir,XDG_CONFIG_HOME:join(home,'config'),XDG_STATE_HOME:join(home,'state'),XDG_CACHE_HOME:join(home,'cache')}});
  });transitions=service;services.set(generation,service);}
  return service;
 };
 const send=(response:ServerResponse,status:number,body?:unknown)=>{response.statusCode=status;response.setHeader('Content-Type','application/json');response.end(body===undefined?undefined:JSON.stringify(body));};
 const handle=async(request:IncomingMessage,response:ServerResponse)=>{
  response.setHeader('Cache-Control','no-store');response.setHeader('X-Content-Type-Options','nosniff');
  try{
   const origin=request.headers.origin;
   const accessRequest = request.url === '/native/v1/access';
   if (!accessRequest && request.url !== '/native/v1/commands') throw new HttpFailure(404, 'Not found');
   const binding = access.developmentBinding();
   if (!binding || origin === undefined) throw unauthorized();
   if (origin !== binding.issuer) throw new HttpFailure(403, 'Forbidden origin');
   if(request.method!=='POST')throw new HttpFailure(405,'Method not allowed');
   if(closing)throw new HttpFailure(503,'Worker shutting down');
   if (accessRequest) {
    const body: unknown = await jsonBody(request);
    if (typeof body !== 'object' || !body || !('ticket' in body) || typeof body.ticket !== 'string' || Object.keys(body).length !== 1) {
     throw unauthorized();
    }
    try {
     const claims = await ticketVerifier.verify(body.ticket, binding);
     const agents = await Promise.all(agentIdSchema.options.map(async id => {
      const detected = await resolveDevelopmentAgent(id, options.agentPaths ?? {}).then(() => true, () => false);
      return {id, version: null, detected};
     }));
     if (closing) throw unauthorized();
     // The transaction rechecks the current binding and expiry after the asynchronous checks.
     const credential = access.redeemDevelopmentTicket(claims);
     send(response, 200, {...credential, agents});
    } catch (error) {
     if (error instanceof DevelopmentKeyUnavailable) throw new HttpFailure(503, error.message);
     throw unauthorized();
    }
    return;
   }
   const match=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization??'');
   if(!match)throw unauthorized();
   let authorization;try{authorization=access.authenticate(match[1]);}catch{throw unauthorized();}
   const body=await jsonBody(request);
   try{access.authenticate(match[1]);}catch{throw unauthorized();}
   const service=await getService(authorization.generation);
   // Re-check after body reads and async setup: local revocation wins before dispatch.
   try{access.authenticate(match[1]);}catch{throw unauthorized();}
   let result;
   try{result=await service.handle(body,()=>{try{access.authenticate(match[1]);}catch{throw unauthorized();}});}catch(error){if(error instanceof HttpFailure)throw error;throw new HttpFailure(400,'Native development command failed');}
   // Do not release asynchronous directory/history/output results after revocation.
   try{access.authenticate(match[1]);}catch{throw unauthorized();}
   send(response,200,result);
  }catch(error){if(!response.writableEnded)send(response,error instanceof HttpFailure?error.status:500,{error:error instanceof HttpFailure?error.message:'Native development unavailable'});}
 };
 const handler=(request:IncomingMessage,response:ServerResponse)=>{void handle(request,response);};
 const server=createHttpServer(handler);
 server.requestTimeout=10000;server.headersTimeout=10000;
 try{await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve();});});}
 catch(error){access.close();throw error;}
 const address=server.address();if(!address||typeof address==='string')throw Error('Native listener address unavailable');
 return {url:`http://127.0.0.1:${address.port}`,close:async()=>{
  closing=true;const stopped=new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));server.closeIdleConnections();
  await stopped;await Promise.all([...services.values()].map(async service=>{const ready=await service.catch(()=>undefined);if(ready)await ready.stopAll();}));access.close();
 }};
}
