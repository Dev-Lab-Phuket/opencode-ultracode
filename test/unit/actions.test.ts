import {test,expect} from 'bun:test';
import {actionRequest} from '../../src/control/actions';
test('workflow actions authorize origin before mutation',async()=>{
 const directory=process.cwd(),calls:string[]=[];
 const ctx:any={location:{directory},session:{get:async()=>({location:{directory}})}};
 const service:any={runs:()=>[{id:'run',physicalId:'run'}],store:{runHeads:'runs',db:{query:(sql:string)=>({get:()=>null,all:()=>sql.includes('DISTINCT')?[{origin:'origin'}]:[]})},head:()=>({origin:'origin'}),assertOwner(){}},resolve:(id:string)=>id,stop:(id:string)=>calls.push(id)};
 expect(await actionRequest(ctx,service,{sessionID:'origin',action:'stop',id:'run'})).toEqual({text:'stop requested.'});
 await expect(actionRequest(ctx,service,{sessionID:'other',action:'stop',id:'run'})).rejects.toThrow('ACTION_SESSION_FAMILY_DENIED');
 expect(calls).toEqual(['run']);
});
