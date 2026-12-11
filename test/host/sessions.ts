/** Workflow units carry their persisted identity; the run session that parents them carries only its run link. */
export const isUnit=(session:any)=>!!session?.metadata?.ultracode;
export const isRunSession=(session:any)=>!!session?.metadata?.ultracodeRun;
/** The consolidated completion as the lead receives it: the run session's single host report, or the legacy synthetic message. */
export const isDelivery=(message:any)=>message?.type==='synthetic'&&(!!message.metadata?.ultracodeDelivery||(message.metadata?.source==='subagent'&&message.metadata?.state==='completed'&&String(message.text??'').includes('Ultracode workflow completed.')));
