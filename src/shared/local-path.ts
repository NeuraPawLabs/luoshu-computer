import {constants} from 'node:fs';
import {access,lstat,realpath} from 'node:fs/promises';
import {isAbsolute,relative,sep} from 'node:path';

export function containsDirectory(parent:string,path:string):boolean {
  const rel=relative(parent,path);
  return rel===''||rel!=='..'&&!rel.startsWith(`..${sep}`)&&!isAbsolute(rel);
}

export async function canonicalLocalPath(path:string):Promise<string> {
  if (!isAbsolute(path) || /[\x00-\x1f\x7f]/u.test(path)) throw Error('Expected an absolute filesystem path');
  return realpath(path);
}

export async function accessibleDirectory(path:string):Promise<string> {
  const canonical=await canonicalLocalPath(path);
  if (!(await lstat(canonical)).isDirectory()) throw Error('Path is not a directory');
  await access(canonical,constants.R_OK|constants.X_OK);
  return canonical;
}
