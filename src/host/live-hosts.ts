import type {Context} from '@opencode/plugin/promise/plugin';
/** Live location contexts for one shared project service. Registration order is fallback priority. */
export class LiveHosts {
 private hosts=new Set<Context>();
 register(ctx:Context){this.hosts.add(ctx);}
 unregister(ctx:Context){this.hosts.delete(ctx);}
 get size(){return this.hosts.size;}
 select(workspace?:string,invoking?:Context):Context{
  const hosts=[...this.hosts];
  const host=invoking??[...hosts].reverse().find(ctx=>ctx.location.directory===workspace)??hosts.at(-1);
  if(!host)throw Error('NO_LIVE_HOST');return host;
 }
}
// Host contexts belong to locations, not service generations. All bundles select and unregister from the same set.
const globals=globalThis as typeof globalThis&{[key:symbol]:unknown};
const hostsKey=Symbol.for('ultracode.project-live-hosts.v1');
globals[hostsKey]??=new Map();const projects=globals[hostsKey] as Map<string,LiveHosts>;
export function projectHosts(root:string){let hosts=projects.get(root);if(!hosts){hosts=new LiveHosts();projects.set(root,hosts);}return hosts;}
