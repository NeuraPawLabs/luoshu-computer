import Database from 'better-sqlite3';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {chmodSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {nativeDevelopmentDescriptorSchema, type NativeDevelopmentDescriptor} from '../protocol/native-development.js';
import {matchesDevelopmentTicket, type DevelopmentBinding, type DevelopmentTicketClaims} from './development-ticket.js';

export interface NativeOwner {issuer:string; subject:string}
export interface OwnerAuthorization {owner:NativeOwner; generation:string; credential_id:string}
interface Binding {issuer:string; subject:string; generation:string}
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const unauthorized=()=>new Error('Unauthorized');
const BROWSER_CREDENTIAL_LIFETIME_MS = 12 * 60 * 60_000;

/** Device-local authorization for legacy pairing proofs and the explicitly bound Engine. */
export class OwnerAccess {
 readonly path:string;
 private readonly db:Database.Database;
 constructor(readonly stateDir:string) {
  const dir=join(stateDir,'native-development');mkdirSync(dir,{recursive:true,mode:0o700});chmodSync(dir,0o700);
  this.path=join(dir,'owner.db');this.db=new Database(this.path);chmodSync(this.path,0o600);
  this.db.pragma('busy_timeout = 5000');
  this.db.exec(`CREATE TABLE IF NOT EXISTS binding (singleton INTEGER PRIMARY KEY CHECK(singleton=1),issuer TEXT NOT NULL,subject TEXT NOT NULL,generation TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS proofs (hash TEXT PRIMARY KEY,generation TEXT NOT NULL,expires INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL,generation TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS development_binding (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), device_id TEXT NOT NULL, origin TEXT NOT NULL, binding_id TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS used_development_tickets (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS development_credentials (
    id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, generation TEXT NOT NULL, expires INTEGER NOT NULL
   );`);
 }
 binding():Binding|undefined {return this.db.prepare('SELECT issuer,subject,generation FROM binding WHERE singleton=1').get() as Binding|undefined;}
 preparePair(owner:NativeOwner, now=Date.now()):{proof:string;expires_at:number;owner:NativeOwner;generation:string} {
  return this.db.transaction(()=>{
   const binding=this.confirmOwner(owner);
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
 developmentBinding(): DevelopmentBinding | undefined {
  return this.db.prepare(`SELECT b.issuer,b.subject,b.generation,d.device_id,d.origin,d.binding_id
    FROM binding b JOIN development_binding d USING (singleton)`).get() as DevelopmentBinding | undefined;
 }
 bindDevelopment(owner: NativeOwner, deviceId: string, endpoint: string): NativeDevelopmentDescriptor {
  const origin = new URL(endpoint).origin;
  if (endpoint !== origin && endpoint !== `${origin}/`) throw new Error('Expected the native development service origin');
  const descriptor = nativeDevelopmentDescriptorSchema.parse({issuer: owner.issuer, device_id: deviceId, origin, binding_id: randomUUID()});
  return this.db.transaction(() => {
   this.confirmOwner(owner);
   const prior = this.developmentBinding();
   if (prior && prior.device_id !== descriptor.device_id) throw new Error('Development already bound to another device; explicitly unbind locally first');
   if (prior?.origin === descriptor.origin) return {...descriptor, binding_id: prior.binding_id};
   this.db.exec('DELETE FROM used_development_tickets; DELETE FROM development_credentials; DELETE FROM development_binding;');
   this.db.prepare('INSERT INTO development_binding VALUES (1,?,?,?)').run(descriptor.device_id, descriptor.origin, descriptor.binding_id);
   return descriptor;
  }).immediate();
 }
 redeemDevelopmentTicket(claims: DevelopmentTicketClaims, now = Date.now()): OwnerAuthorization & {credential: string; device_id: string; expires_at: number} {
  return this.db.transaction(() => {
   const binding = this.developmentBinding();
   if (!binding || !matchesDevelopmentTicket(claims, binding, now)) throw unauthorized();
   this.db.prepare('DELETE FROM used_development_tickets WHERE expires <= ?').run(now);
   this.db.prepare('DELETE FROM development_credentials WHERE expires <= ?').run(now);
   const inserted = this.db.prepare('INSERT OR IGNORE INTO used_development_tickets VALUES (?,?)').run(claims.jti, claims.exp);
   if (inserted.changes !== 1) throw unauthorized();
   const credential = secret(), credential_id = randomUUID(), expires_at = now + BROWSER_CREDENTIAL_LIFETIME_MS;
   this.db.prepare('INSERT INTO development_credentials VALUES (?,?,?,?)').run(credential_id, digest(credential), binding.generation, expires_at);
   return {credential, credential_id, expires_at, device_id: binding.device_id, generation: binding.generation,
    owner: {issuer: binding.issuer, subject: binding.subject}};
  }).immediate();
 }
 authenticate(credential:string, now = Date.now()):OwnerAuthorization {
  const hash = digest(credential);
  const row=this.db.prepare(`SELECT b.issuer,b.subject,b.generation,c.id FROM binding b
   JOIN (SELECT id,generation FROM credentials WHERE hash=? UNION ALL
    SELECT id,generation FROM development_credentials WHERE hash=? AND expires>?) c ON b.generation=c.generation`).get(hash,hash,now) as Binding&{id:string}|undefined;
  if(!row)throw unauthorized();
  return {owner:{issuer:row.issuer,subject:row.subject},generation:row.generation,credential_id:row.id};
 }
 revoke(id:string):void {
  this.db.transaction(() => {
   this.db.prepare('DELETE FROM credentials WHERE id=?').run(id);
   this.db.prepare('DELETE FROM development_credentials WHERE id=?').run(id);
  }).immediate();
 }
 unbind():void {
  this.db.transaction(() => {
   this.db.exec(`DELETE FROM used_development_tickets; DELETE FROM development_credentials;
    DELETE FROM development_binding; DELETE FROM proofs; DELETE FROM credentials; DELETE FROM binding;`);
  }).immediate();
 }
 private confirmOwner(owner: NativeOwner): Binding {
  if(!owner.issuer.trim()||!owner.subject.trim()||owner.issuer.length>2048||owner.subject.length>512)throw Error('A trusted issuer and stable owner subject are required');
  const current = this.binding();
  if (current) {
   if (current.issuer !== owner.issuer || current.subject !== owner.subject) throw new Error('Device already bound; explicitly unbind locally before changing owner');
   return current;
  }
  const binding = {...owner, generation: randomUUID()};
  this.db.prepare('INSERT INTO binding VALUES (1,?,?,?)').run(binding.issuer,binding.subject,binding.generation);
  return binding;
 }
 close():void {this.db.close();}
}
