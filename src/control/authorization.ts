import {randomBytes,timingSafeEqual} from 'node:crypto';
import type {ControlService} from './service';import {runOrigin} from './actions';
export class ClientAuthorization {
 private tokens=new Map<string,{token:string;origin:string}>();
 constructor(private service:ControlService,private assertFamily:(caller:string,origin:string)=>Promise<void>=async(caller,origin)=>{if(caller!==origin)throw Error('denied');}){}
 issue(origin:string){const id=randomBytes(16).toString('hex'),token=randomBytes(32).toString('hex');this.tokens.set(id,{token,origin});return {clientId:id,token};}
 verify(clientId:unknown,token:unknown):string{if(typeof clientId!=='string'||typeof token!=='string')throw Error('RPC_AUTH_REQUIRED');const binding=this.tokens.get(clientId);if(!binding||token.length!==binding.token.length||!timingSafeEqual(Buffer.from(token),Buffer.from(binding.token)))throw Error('RPC_AUTH_INVALID');return binding.origin;}
 async assertRun(caller:string,id?:string){if(!id){const candidates=(await this.visible(caller)).filter(r=>!['succeeded','failed','stopped','superseded'].includes(r.state));if(candidates.length!==1)throw Error('RUN_ID_REQUIRED');return candidates[0].id;}try{const actual=this.service.resolve(id);await this.assertFamily(caller,runOrigin(this.service,actual));return actual;}catch{throw Error('ORIGIN_CONTROL_DENIED');}}
 async visible(caller:string){const rows=[];for(const row of this.service.runs()){try{await this.assertRun(caller,row.id);rows.push(row);}catch{}}return rows;}
 clear(){this.tokens.clear();}
}
