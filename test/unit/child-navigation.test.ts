import {test,expect} from 'bun:test';
import {openSession} from '../../src/tui/model';
test('failed UUID child is synchronized before navigation; sync failure never opens an invalid route',async()=>{
 const id='ses_'+crypto.randomUUID(),events:string[]=[];
 await openSession({async sync(value){events.push('sync:'+value);}},{navigate(route){events.push('open:'+route.sessionID);}},id);
 expect(events).toEqual(['sync:'+id,'open:'+id]);
 await expect(openSession({async sync(){throw Error('missing');}},{navigate(){throw Error('must not navigate');}},id)).rejects.toThrow('missing');
});
