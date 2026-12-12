import fixture from '../control-plugin';
export default {...fixture,setup:async (ctx:Parameters<typeof fixture.setup>[0])=>fixture.setup({...ctx,session:{...ctx.session,get:async (...args)=>{
 // Make both RPCs cross the timing threshold without asserting host speed.
 await Bun.sleep(5);return ctx.session.get(...args);
}}})};
