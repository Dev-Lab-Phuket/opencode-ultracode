import { execFile } from 'node:child_process';

export interface Descriptor {
  fd: string;
  type: string;
  name: string;
}
// macOS evidence helper, not an OS sandbox. Fail closed if inspection fails.
export function inventoryDescriptors(pid: number): Promise<Descriptor[]> {
  if (process.platform !== 'darwin' || !Number.isSafeInteger(pid) || pid < 1) {
    return Promise.reject(Error('FD_INVENTORY_UNSUPPORTED'));
  }
  return new Promise((resolve, reject) => {
    execFile('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-Fftn'],
      { env: {}, timeout: 10_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        if (error) { reject(Error('FD_INVENTORY_UNAVAILABLE')); return; }
        const entries: Descriptor[] = [];
        let current: Descriptor | undefined;
        for (const line of stdout.split('\n')) {
          if (line.startsWith('f')) {
            current = { fd: line.slice(1), type: '', name: '' };
            entries.push(current);
          } else if (current && line.startsWith('t')) current.type = line.slice(1);
          else if (current && line.startsWith('n')) current.name = line.slice(1);
        }
        if (!entries.some(entry => entry.fd === '0')) reject(Error('FD_INVENTORY_INCOMPLETE'));
        else resolve(entries);
      });
  });
}
