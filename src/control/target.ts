import type {ControlService} from './service';
export function controlTarget(service:ControlService,id:string,_origin?:string){try{return {kind:'run' as const,id:service.resolve(id)};}catch{throw Error('RUN_NOT_FOUND');}}
