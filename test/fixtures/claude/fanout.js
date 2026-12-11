export const meta = {name:'fanout',description:'Local compatibility fixture',phases:['Read','Report']};
phase('Read');log('Reading fixture');
const values=await parallel(args.map(item=>()=>agent(item,{agentType:'reader',schema:{type:'object',properties:{ok:{type:'boolean'}},required:['ok']},effort:'max',model:'unconfigured/ignored'})));
return [...new Set(values.filter(Boolean).map(value=>value.ok))];
