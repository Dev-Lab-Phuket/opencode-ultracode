import {expect,test} from 'bun:test';import {mkdtemp,mkdir,symlink,rm,open,rename,readFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';import {Store} from '../../src/storage/store';import {pinnedDirectory} from '../../src/storage/paths';import {publishAt} from '../../src/storage/publication';
test('ancestor symlink rejects; pinned publication cannot be redirected by directory swap',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-path-'));try{
  await mkdir(join(root,'real'));await symlink(join(root,'real'),join(root,'ancestor'));await expect(Store.open(root,join(root,'ancestor','child'))).rejects.toThrow('STORAGE_SYMLINK');
  const original=join(root,'original');await mkdir(original);const pin=await pinnedDirectory(original);
  try{await rename(original,join(root,'moved'));await mkdir(original);publishAt(pin.handle.fd,'artifact','temp','safe');expect(await readFile(join(root,'moved','artifact'),'utf8')).toBe('safe');await expect(readFile(join(original,'artifact'))).rejects.toThrow();await expect(pin.verify()).rejects.toThrow('STORAGE_DIRECTORY_CHANGED');}finally{await pin.handle.close();}
 }finally{await rm(root,{recursive:true,force:true});}
});
