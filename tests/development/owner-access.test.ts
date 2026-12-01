import {expect, test} from 'vitest';
import {mkdtempSync, readFileSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {OwnerAccess} from '../../src/development/owner-access.js';

function fixture() { return new OwnerAccess(mkdtempSync(join(tmpdir(), 'native-owner-'))); }
const owner = {issuer: 'https://accounts.example.test', subject: 'stable-owner'};

test('only a device-confirmed, single-use proof can issue a credential bound to the local owner', () => {
 const access=fixture();
 expect(()=>access.pair('untrusted')).toThrow(/Unauthorized/);
 const proof=access.preparePair(owner);
 const paired=access.pair(proof.proof);
 expect(paired.owner).toEqual(owner);
 expect(access.authenticate(paired.credential)).toMatchObject({owner, generation:paired.generation, credential_id:paired.credential_id});
 expect(()=>access.pair(proof.proof)).toThrow(/Unauthorized/);
 expect(()=>access.preparePair({...owner,subject:'shared-admin'})).toThrow(/already bound/);
 expect(()=>access.authenticate('engine-service-credential')).toThrow(/Unauthorized/);
 expect(statSync(access.path).mode & 0o777).toBe(0o600);
 expect(readFileSync(access.path).includes(paired.credential)).toBe(false);
 access.close();
});

test('expired local pairing proofs cannot mint credentials', () => {
 const access=fixture(); const proof=access.preparePair(owner, 1000);
 expect(()=>access.pair(proof.proof, 301001)).toThrow(/Unauthorized/); access.close();
});

test('revocation persists and rebinding cannot restore old credentials or generations', () => {
 const dir=mkdtempSync(join(tmpdir(),'native-owner-revoke-')); let access=new OwnerAccess(dir);
 const first=access.pair(access.preparePair(owner).proof);
 const second=access.pair(access.preparePair(owner).proof);
 access.revoke(first.credential_id);access.close();access=new OwnerAccess(dir);
 expect(()=>access.authenticate(first.credential)).toThrow(/Unauthorized/);
 expect(access.authenticate(second.credential).generation).toBe(second.generation);
 access.unbind(); const next=access.pair(access.preparePair({...owner,subject:'next-owner'}).proof);
 expect(next.generation).not.toBe(second.generation);
 expect(()=>access.authenticate(second.credential)).toThrow(/Unauthorized/);
 access.close();
});
