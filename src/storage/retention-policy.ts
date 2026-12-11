export interface RetentionPolicy {
 inspectionDays:number;
 successfulDays:number;
 protectNewest:number;
 intervalHours:number;
 familyBatch:number;
 artifactBatch:number;
 familyMembers:number;
 familyRows:number;
 familyBytes:number;
 familyArtifactBytes:number;
}
export type RetentionSetting=false|RetentionPolicy;
export const retentionDefaults:Readonly<RetentionPolicy>=Object.freeze({inspectionDays:7,successfulDays:30,protectNewest:20,intervalHours:24,familyBatch:25,artifactBatch:100,familyMembers:1000,familyRows:100000,familyBytes:64*1024*1024,familyArtifactBytes:64*1024*1024});
const bounds:Record<keyof RetentionPolicy,readonly [number,number]>={inspectionDays:[1,3650],successfulDays:[1,3650],protectNewest:[1,10000],intervalHours:[1,168],familyBatch:[1,100],artifactBatch:[1,1000],familyMembers:[1,10000],familyRows:[1,1000000],familyBytes:[1,512*1024*1024],familyArtifactBytes:[1,512*1024*1024]};
/** Explicit integer units only; production configuration cannot remove the grace period. */
export function retentionPolicy(value:unknown=undefined):RetentionSetting {
 if(value===false)return false;
 if(value!==undefined&&(!value||typeof value!=='object'||Array.isArray(value)))throw Error('RETENTION_POLICY: expected false or an object');
 const supplied=(value??{}) as Record<string,unknown>;
 if(Object.keys(supplied).some(key=>!Object.hasOwn(bounds,key)))throw Error('RETENTION_POLICY: unknown option');
 const result={...retentionDefaults};
 for(const key of Object.keys(bounds) as (keyof RetentionPolicy)[]){const n=supplied[key]??result[key],[min,max]=bounds[key];if(supplied[key]===null||!Number.isSafeInteger(n)||(n as number)<min||(n as number)>max)throw Error('RETENTION_POLICY: '+key+' requires an integer from '+min+' to '+max);result[key]=n as number;}
 return result;
}
