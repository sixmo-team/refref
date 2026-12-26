import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function isolated(t) {
  const base=fileURLToPath(new URL('../',import.meta.url));
  const root=mkdtempSync(join(base,'.test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const file of ['content','public','scripts','examples','lib','LICENSE']) {
    cpSync(join(base,file), join(root,file), {recursive:true,force:false});
  }
  return root;
}
export function run(root,command,env={},...args) {
  return spawnSync(process.execPath,['scripts/'+command+'.mjs',...args],{cwd:root,env,encoding:'utf8',timeout:8000});
}
