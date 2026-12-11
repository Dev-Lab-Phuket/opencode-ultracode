import {readFileSync} from 'node:fs';
/** Version of this plugin build. Sources and the server bundle both sit two directories below the package root. */
export const PLUGIN_VERSION=String((JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')) as {version?:unknown}).version??'0.0.0');
/**
 * Contract between plugin versions that share one project service in a process: the project opening's fields
 * (version, protocol, retirement, retired, handedOver), Store.retire/acquire(takeover), and the process-wide
 * delivery-lock, project-current, project-handovers and child-guard-stores registries. Routed generations also
 * offer optional retirement.prepare and share versioned request-route/live-host registries; older services without
 * prepare are joined rather than retired by routed servers. Bump the protocol or registry keys on any incompatible
 * change; versions with different protocols never hand over and keep the older behaviour of joining.
 */
export const SERVICE_PROTOCOL=1;
/** True when `version` is newer than `current`; unparsable versions are never newer. */
export function newerVersion(version:string,current:string){try{return Bun.semver.order(version,current)===1;}catch{return false;}}
