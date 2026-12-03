import {expect, test} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {OwnerAccess} from '../../src/development/owner-access.js';

function fixture() { return new OwnerAccess(mkdtempSync(join(tmpdir(), 'native-owner-'))); }
const owner = {issuer: 'https://accounts.example.test', subject: 'stable-owner'};

const device = randomUUID();

function ticket(access:OwnerAccess, subject=owner.subject, now=Date.now()) {
 const binding=access.bindDevelopment({...owner,subject},device);
 return {iss:owner.issuer,sub:subject,device_id:device,binding_id:binding.binding_id,aud:owner.issuer,iat:now,exp:now+60_000,jti:randomUUID()};
}

test('a device-bound ticket can issue only one credential for the local owner', () => {
 const access=fixture();
 const claims=ticket(access);
 const authorized=access.redeemDevelopmentTicket(claims);
 expect(authorized.owner).toEqual(owner);
 expect(access.authenticate(authorized.credential)).toMatchObject({owner,generation:authorized.generation,credential_id:authorized.credential_id});
 expect(()=>access.redeemDevelopmentTicket(claims)).toThrow(/Unauthorized/);
 expect(()=>ticket(access,'shared-admin')).toThrow(/already bound/);
 expect(()=>access.authenticate('engine-service-credential')).toThrow(/Unauthorized/);
 expect(statSync(access.path).mode & 0o777).toBe(0o600);
 expect(readFileSync(access.path).includes(authorized.credential)).toBe(false);
 access.close();
});

test('expired tickets cannot mint credentials', () => {
 const access=fixture();
 const claims=ticket(access,owner.subject,1000);
 expect(()=>access.redeemDevelopmentTicket(claims,claims.exp)).toThrow(/Unauthorized/);
 access.close();
});

test('revocation persists and rebinding cannot restore old credentials or generations', () => {
 const dir=mkdtempSync(join(tmpdir(),'native-owner-revoke-')); let access=new OwnerAccess(dir);
 const first=access.redeemDevelopmentTicket(ticket(access));
 const second=access.redeemDevelopmentTicket(ticket(access));
 access.revoke(first.credential_id);access.close();access=new OwnerAccess(dir);
 expect(()=>access.authenticate(first.credential)).toThrow(/Unauthorized/);
 expect(access.authenticate(second.credential).generation).toBe(second.generation);
 access.unbind(); const next=access.redeemDevelopmentTicket(ticket(access,'next-owner'));
 expect(next.generation).not.toBe(second.generation);
 expect(()=>access.authenticate(second.credential)).toThrow(/Unauthorized/);
 access.close();
});
