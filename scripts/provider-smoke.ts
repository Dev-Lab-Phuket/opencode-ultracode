/** Opt-in wrapper around an operator-reviewed real-provider smoke command.
 * No provider is configured, enabled or contacted by default. Never log credentials.
 */
if(process.env.ULTRACODE_REAL_SMOKE!=='I_ACCEPT_PROVIDER_COST')throw Error('REAL_SMOKE_OPT_IN_REQUIRED');
const budget=Number(process.env.ULTRACODE_REAL_SMOKE_BUDGET_USD),command=process.env.ULTRACODE_REAL_SMOKE_COMMAND;
if(!command||!Number.isFinite(budget)||budget<=0||budget>1)throw Error('REVIEWED_COMMAND_AND_BUDGET_0_TO_1_USD_REQUIRED');
console.info('Opt-in smoke: enforce the declared budget in your provider account; this wrapper cannot enforce billing.');
const result=Bun.spawnSync(['/bin/sh','-c',command],{env:process.env,stdout:'inherit',stderr:'inherit',timeout:60000});
if(result.exitCode!==0)throw Error('REAL_PROVIDER_SMOKE_FAILED');
console.info('Operator command exited zero. Inspect its correlated output, permission and cost evidence before release acceptance.');
