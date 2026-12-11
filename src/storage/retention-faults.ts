import type {Store} from './store';
/** Internal fault boundary for disposable-fixture tests only; never exposed by tools or configuration. */
export const retentionFaults=new WeakMap<Store,(point:'after-commit'|'before-unlink'|'after-unlink')=>void>();
