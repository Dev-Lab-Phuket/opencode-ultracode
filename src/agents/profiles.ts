export function profile(role:string):'reader'|'writer'{
 if(['reader','writer','reviewer','verifier'].includes(role))return 'writer';
 throw Error('PROFILE_UNAVAILABLE');
}
const universal=/(?:^|[_ .:/-])(?:subagent|task|delegate|delegation|question|form)(?:$|[_ .:/-])|(?:^|[_ .:/-])session[_ .:/-]*(?:create|spawn|fork|move(?:$|[_ .:/-]))|(?:^|[_ .:/-])spawn[_ .:/-]*session|(?:^|[_ .:/-])ultracode[_ .:/-](?:run|control|workflow|launch)(?:$|[_ .:/-])|^automation(?:$|[_ .:/-])/i;
export function toolDenied(role:string,name:string,action?:string){profile(role);return universal.test(name)||!!(action&&universal.test(action));}
