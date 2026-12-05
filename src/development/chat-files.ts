import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open,type FileHandle} from 'node:fs/promises';
import {basename,isAbsolute,relative} from 'node:path';
import {chatFilePath} from '../protocol/development-chat.js';
import type {CapturedChatFile} from './chat-journal.js';

const MAX_FILE_BYTES=1024*1024;
const MAX_TOTAL_BYTES=8*1024*1024;
const MAX_FILES=20;
const MAX_CANDIDATES=128;
const readOnly=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
const directory=readOnly|constants.O_DIRECTORY;

export function artifactPath(cwd:string,value:string):string|undefined {
  const local=isAbsolute(value)?relative(cwd,value):value.replace(/^\.\//u,'');
  const parsed=chatFilePath.safeParse(local);
  return parsed.success?parsed.data:undefined;
}

export function chatFileCandidates(cwd:string) {
  const paths=new Set<string>();
  return {paths,add:(candidate:string)=>{
    const path=artifactPath(cwd,candidate);
    if (path&&paths.size<MAX_CANDIDATES) paths.add(path);
  }};
}

export const fileDigest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

async function capture(project:string,path:string,remaining:number):Promise<CapturedChatFile|undefined> {
  let parent=await open('/',directory),file:FileHandle|undefined;
  try {
    const components=[...project.split('/').filter(Boolean),...path.split('/')];
    const filename=components.pop()!;
    for (const component of components) {
      const child=await open(`/proc/self/fd/${parent.fd}/${component}`,directory);
      await parent.close();
      parent=child;
    }
    file=await open(`/proc/self/fd/${parent.fd}/${filename}`,readOnly);
    const before=await file.stat({bigint:true});
    if (!before.isFile()||before.nlink!==1n||before.size>Math.min(MAX_FILE_BYTES,remaining)) return undefined;
    const size=Number(before.size),bytes=Buffer.alloc(size);
    let offset=0;
    while (offset<size) {
      const {bytesRead}=await file.read(bytes,offset,size-offset,offset);
      if (!bytesRead) return undefined;
      offset+=bytesRead;
    }
    const after=await file.stat({bigint:true});
    if (before.size!==after.size||before.ctimeNs!==after.ctimeNs||before.mtimeNs!==after.mtimeNs||after.nlink!==1n) return undefined;
    return {file:{path,name:basename(path),size_bytes:size},bytes,sha256:fileDigest(bytes)};
  } finally {await Promise.all([file?.close(),parent.close()]);}
}

export async function collectChatFiles(project:string,paths:Iterable<string>):Promise<CapturedChatFile[]> {
  const files:CapturedChatFile[]=[];
  let available=MAX_TOTAL_BYTES;
  for (const path of paths) {
    const file=await capture(project,path,available).catch(()=>undefined);
    if (!file) continue;
    files.push(file);
    available-=file.file.size_bytes;
    if (files.length>=MAX_FILES||available<=0) break;
  }
  return files;
}
