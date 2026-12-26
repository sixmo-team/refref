import { lstatSync, readlinkSync, readdirSync, mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { check, hash, regular, text } from './io.mjs';

const stat=path=>lstatSync(path,{throwIfNoEntry:false});
function owned(dir){
  const tag=join(dir,'.refref-release');
  return /^\.releases\/release-[a-zA-Z0-9]{6}$/.test(dir) && stat(dir)?.isDirectory() && stat(tag)?.isFile() && text(tag)===dir && stat(join(dir,'out'))?.isDirectory();
}
export function locked(fn) {
  mkdirSync('.publish-lock');
  try {
    if(!stat('.releases'))mkdirSync('.releases',{mode:0o700});
    check(stat('.releases').isDirectory(),'Invalid release storage');
    let active;
    if(stat('out')){
      check(stat('out').isSymbolicLink(),'Will not replace an unmanaged export');
      const target=readlinkSync('out');active=dirname(target);
      check(target===active+'/out' && owned(active),'Unmanaged export link');
    }
    return fn(active);
  } finally {rmdirSync('.publish-lock')}
}
function fingerprint(dir){
  const files=[];
  for(const name of readdirSync(dir,{recursive:true}).sort()){
    if(name==='.refref-release' || name==='.checksums')continue;
    const path=join(dir,name);
    if(!stat(path).isDirectory())files.push([name,hash(regular(path,4194304))]);
  }
  return hash(JSON.stringify(files));
}
export function activate(dir){
  check(owned(dir),'Invalid release');
  check(text(join(dir,'.checksums'))===fingerprint(dir),'Release contents changed');
  const manifest=join(dir,'manifest.json');
  if(stat(manifest))check(hash(regular(manifest))===process.env.BLOG_MANIFEST_SHA256,'Snapshot not approved');
  symlinkSync(dir+'/out','.publish-lock/next');
  try{renameSync('.publish-lock/next','out')}finally{rmSync('.publish-lock/next',{force:true})}
}
export function write(dir,file,data){
  const path=join(dir,file);
  check(!relative(dir,path).startsWith('..'),'Invalid path');
  mkdirSync(dirname(path),{recursive:true});writeFileSync(path,data,{flag:'wx'});
}
export function stage(action,publish){
  const dir=mkdtempSync('.releases/release-');
  try {
    action(dir);
    if(publish==='lint'){
      rmSync(dir,{recursive:true});
      return;
    }
    write(dir,'.checksums',fingerprint(dir));
    write(dir,'.refref-release',dir);
    if(publish)activate(dir);
    return dir;
  } catch(error){rmSync(dir,{recursive:true,force:true});throw error}
}
export function cleanup(dry){
  locked(active=>{
    for(const name of readdirSync('.releases')){
      const dir='.releases/'+name;
      if(dir===active || !owned(dir))continue;
      const sums=join(dir,'.checksums');
      if(!stat(sums)?.isFile() || text(sums)!==fingerprint(dir))continue;
      if(!dry)rmSync(dir,{recursive:true});
      console.log(dir);
    }
  });
}
