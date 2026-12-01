import Database from 'better-sqlite3';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {chmodSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';

export interface NativeOwner {issuer:string; subject:string}
export interface OwnerAuthorization {owner:NativeOwner; generation:string; credential_id:string}
interface Binding {issuer:string; subject:string; generation:string}
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const unauthorized=()=>new Error('Unauthorized');

/** Device-local authority. Neither Engine registration nor HTTP supplied identity grants access. */
export class OwnerAccess {
 readonly path:string;
 private readonly db:Database.Database;
 constructor(readonly stateDir:string) {
  const dir=join(stateDir,'native-development');mkdirSync(dir,{recursive:true,mode:0o700});chmodSync(dir,0o700);
  this.path=join(dir,'owner.db');this.db=new Database(this.path);chmodSync(this.path,0o600);
  this.db.pragma('busy_timeout = 5000');
  this.db.exec(`CREATE TABLE IF NOT EXISTS binding (singleton INTEGER PRIMARY KEY CHECK(singleton=1),issuer TEXT NOT NULL,subject TEXT NOT NULL,generation TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS proofs (hash TEXT PRIMARY KEY,generation TEXT NOT NULL,expires INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL,generation TEXT NOT NULL);`);
 }
 binding():Binding|undefined {return this.db.prepare('SELECT issuer,subject,generation FROM binding WHERE singleton=1').get() as Binding|undefined;}
 preparePair(owner:NativeOwner, now=Date.now()):{proof:string;expires_at:number;owner:NativeOwner;generation:string} {
  if(!owner.issuer.trim()||!owner.subject.trim()||owner.issuer.length>2048||owner.subject.length>512)throw Error('A trusted issuer and stable owner subject are required');
  return this.db.transaction(()=>{
   let binding=this.binding();
   if(binding&&(binding.issuer!==owner.issuer||binding.subject!==owner.subject))throw Error('Device already bound; explicitly unbind locally before changing owner');
   if(!binding){binding={...owner,generation:randomUUID()};this.db.prepare('INSERT INTO binding VALUES (1,?,?,?)').run(binding.issuer,binding.subject,binding.generation);}
   const proof=secret(),expires_at=now+300000;
   this.db.prepare('DELETE FROM proofs WHERE expires <= ?').run(now);
   this.db.prepare('INSERT INTO proofs VALUES (?,?,?)').run(digest(proof),binding.generation,expires_at);
   return {proof,expires_at,owner:{issuer:binding.issuer,subject:binding.subject},generation:binding.generation};
  }).immediate();
 }
 pair(proof:string,now=Date.now()):OwnerAuthorization&{credential:string} {
  return this.db.transaction(()=>{
   const binding=this.binding();
   const record=this.db.prepare('SELECT generation,expires FROM proofs WHERE hash=?').get(digest(proof)) as {generation:string;expires:number}|undefined;
   if(!binding||!record||record.generation!==binding.generation||record.expires<=now)throw unauthorized();
   this.db.prepare('DELETE FROM proofs WHERE hash=?').run(digest(proof));
   const credential=secret(),credential_id=randomUUID();
   this.db.prepare('INSERT INTO credentials VALUES (?,?,?)').run(credential_id,digest(credential),binding.generation);
   return {credential,credential_id,owner:{issuer:binding.issuer,subject:binding.subject},generation:binding.generation};
  }).immediate();
 }
 authenticate(credential:string):OwnerAuthorization {
  const row=this.db.prepare(`SELECT b.issuer,b.subject,b.generation,c.id FROM credentials c JOIN binding b ON b.generation=c.generation WHERE c.hash=?`).get(digest(credential)) as Binding&{id:string}|undefined;
  if(!row)throw unauthorized();
  return {owner:{issuer:row.issuer,subject:row.subject},generation:row.generation,credential_id:row.id};
 }
 revoke(id:string):void {this.db.prepare('DELETE FROM credentials WHERE id=?').run(id);}
 unbind():void {this.db.transaction(()=>{this.db.exec('DELETE FROM proofs; DELETE FROM credentials; DELETE FROM binding;');}).immediate();}
 close():void {this.db.close();}
}
