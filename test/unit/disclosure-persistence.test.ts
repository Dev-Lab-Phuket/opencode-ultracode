import {expect,test} from 'bun:test';
import {DISCLOSURE_TTL,seenDisclosures} from '../../src/tui/model';
test('snapshot disclosure persistence changes only for membership or expiry',()=>{
 const choices={a:{expanded:false,seenAt:100}};
 expect(seenDisclosures(choices,['a'],101)).toBe(choices);
 expect(seenDisclosures(choices,['a'],1000)).toBe(choices);
 const added=seenDisclosures(choices,['a','b'],101);
 expect(added).not.toBe(choices);expect(added.a).toBe(choices.a);expect(added.b).toEqual({seenAt:101});
 const renewed=seenDisclosures(choices,['a'],100+DISCLOSURE_TTL);
 expect(renewed.a).toEqual({expanded:false,seenAt:100+DISCLOSURE_TTL});
 expect(seenDisclosures(choices,[],100+DISCLOSURE_TTL)).toEqual({});
});
