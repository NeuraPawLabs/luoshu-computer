import {containsDirectory} from '../shared/local-path.js';

export function overlapsDirectory(left:string,right:string):boolean {
  return containsDirectory(left,right)||containsDirectory(right,left);
}

export class DevelopmentWriterConflict extends Error {}
