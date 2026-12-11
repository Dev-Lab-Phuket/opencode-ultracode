import {expect,test} from 'bun:test';
import type {Context} from '@opencode/plugin/promise/plugin';
import {LiveHosts} from '../../src/host/live-hosts';

test('proposal uses invoking context after option resolution copies it, not the newest location',()=>{
 const hosts=new LiveHosts();
 const first={location:{directory:'/project'},options:{inheritOriginPermissions:true},agent:{marker:'origin'}} as unknown as Context;
 const newer={location:{directory:'/project/other'},options:{inheritOriginPermissions:false},agent:{marker:'other'}} as unknown as Context;
 hosts.register(first);hosts.register(newer);
 const resolved={...first,options:{...first.options,roles:{}}};
 expect(hosts.select(undefined,resolved)).toBe(resolved);
 expect(hosts.select('/project')).toBe(first);expect(hosts.select('/project/other')).toBe(newer);
 hosts.unregister(newer);expect(hosts.select()).toBe(first);
});
