import {expect,test} from 'bun:test';
import {checkHostCapabilities,requiredCapabilities} from '../../src/host/compatibility';
test('native idle wait is optional and warns without refusing supported host',()=>{
 const ctx:any={app:{version:'2.3.0+restart-capability-test'}};
 for(const path of requiredCapabilities){const [domain,name]=path.split('.');ctx[domain!]??={};ctx[domain!][name!]=()=>{};}
 ctx.skill={transform(){}};const warnings:string[]=[];
 const missing=checkHostCapabilities(ctx,message=>warnings.push(message));
 expect(missing.optional['session.wait']).toBe(false);expect(warnings).toHaveLength(1);
 expect(warnings[0]).toContain('interrupted-tool restart recovery requires another native inactivity capability');
 expect(warnings[0]).not.toContain('skill registration');
 ctx.session.wait=async()=>{};const present=checkHostCapabilities(ctx,message=>warnings.push(message));
 expect(present.optional['session.wait']).toBe(true);expect(warnings).toHaveLength(1);
});
