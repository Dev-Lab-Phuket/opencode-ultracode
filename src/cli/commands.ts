import type {ControlService} from '../control/service';
export interface ControlRequest {action:string;id?:string;input?:Record<string,unknown>;}
export async function dispatchControl(service:ControlService,request:ControlRequest):Promise<unknown>{
 if(request.action==='runs')return service.runs();
 const id=service.resolve(request.id);
 switch(request.action){case 'status':return service.status(id);case 'inspect':return service.inspect(id,request.input?.source===true,request.input?.resultOffset===undefined?0:request.input.resultOffset as number);case 'pause':return service.pause(id);case 'resume':return service.resume(id);case 'stop':return service.stop(id);default:throw Error('UNKNOWN_CONTROL');}
}
