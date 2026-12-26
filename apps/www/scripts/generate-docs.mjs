import { join } from 'node:path';
import { check, hash, text, escape } from '../lib/io.mjs';

const files={native:'openapi.yaml',direct:'classic-openapi.yaml',partner:'partner-openapi.yaml'};
const required={
  native:['GET /v1/programs','GET /v1/programs/{programId}','GET /v1/participants','GET /v1/participants/{id}','POST /v1/track/events'],
  direct:['GET /v1/programs/{id}','POST /v1/track/signup','POST /v1/track/purchase','POST /v1/widget/init'],
  partner:['POST /v1/track/signup','POST /v1/track/purchase','POST /v1/referrals/resolve'],
};

// Read only the indentation and scalar formats emitted by the RefRef generator.
// A separately reviewed projection pins both the exact bytes and the complete route list.
function generatedYaml(source) {
  const spec={info:{},servers:[],paths:Object.create(null),components:{securitySchemes:Object.create(null)}};
  let section,methods,operation,schemas,scheme,securityBlock;
  for(const raw of source.split('\n')){
    if(!raw.trim())continue;
    const line=raw.replace(/"([^"\\]+)"(?=:|$)/g,'$1');
    if(securityBlock){
      if(/^        /.test(line)) {
        const match=/^        - (\w+): \[\]$/.exec(line);
        check(operation.security===null && match,'Unsupported authentication alternatives');
        operation.security=[{[match[1]]:[]}];continue;
      }
      check(operation.security!==null,'Missing authentication');securityBlock=false;
    }
    const top=/^(\w+):/.exec(line)?.[1];
    if(top){
      if(top==='openapi')spec.openapi=line.slice(9);
      section=top;continue;
    }
    if(section==='info' && line.startsWith('  version: '))spec.info.version=line.slice(11);
    if(section==='servers' && line.startsWith('  - url: '))spec.servers.push({url:line.slice(9)});
    if(section==='paths'){
      if(/^  \S/.test(line)){
        const path=line.trim().slice(0,-1);
        check(line.endsWith(':') && path.startsWith('/') && !spec.paths[path],'Unsupported or duplicate path');
        methods=spec.paths[path]=Object.create(null);
      } else if(/^    \S/.test(line)){
        const method=line.trim().slice(0,-1);
        check(line.endsWith(':') && !methods[method],'Duplicate operation');
        operation=methods[method]={};
      } else if(/^      ['"]?servers['"]?\s*:/.test(line)){
        throw new Error('Unsupported server override');
      } else if(/^      ['"]?security['"]?\s*:/.test(line)){
        check(operation && !Object.hasOwn(operation,'security') && /^      security:(?: \[\])?$/.test(line),'Unknown auth syntax');
        operation.security=line.endsWith('[]')?[]:null;
        securityBlock=true;
      }
    }
    if(section==='components'){
      if(/^  \S/.test(line))schemas=line==='  securitySchemes:';
      if(schemas && /^    \w+:$/.test(line))scheme=spec.components.securitySchemes[line.trim().slice(0,-1)]={};
      const field=schemas && /^      (type|in|name|scheme): (\S+)$/.exec(line);
      if(field)scheme[field[1]]=field[2];
    }
  }
  check(!securityBlock || operation.security!==null,'Missing authentication');
  return spec;
}

export function projection(source,profile) {
  const json=source.trimStart().startsWith('{');
  const spec=json?JSON.parse(source):generatedYaml(source);
  check(spec.openapi==='3.1.0','Unsupported OpenAPI version');
  const content=json?JSON.stringify(spec):source;
  for(const line of content.matchAll(/["']?\$ref["']?\s*:\s*([^\s,}]+)/g))check(/^['"]?#\/components\/(?:schemas|responses|parameters)\/[\w.-]+(?:\/\$defs\/[\w.-]+)?['"]?$/.test(line[1]),'Nonlocal reference');
  const server=spec.servers?.[0]?.url;
  check(spec.servers?.length===1 && (profile==='native'?['/','http://localhost:3001'].includes(server):server===(profile==='partner'?'/tracking':'/')),'Wrong server prefix');
  const operations=[];
  for(const [path,methods] of Object.entries(spec.paths)) {
    check(/^\/(?:openapi|health|v1\/[\w{}./-]+)?$/.test(path) && !path.includes('..') && !path.includes('//'),'Wrong path');
    for(const [method,operation] of Object.entries(methods)){
      check(/^(get|post|put|delete|patch)$/.test(method) && !operation.servers,'Unsupported method or override');
      const probe=['/','/health','/openapi'].includes(path) && method==='get';
      const security=operation.security??(probe?[]:null);
      check(Array.isArray(security) && security.length<=1,'Missing authentication');
      const auth=security.length?Object.keys(security[0])[0]:'public';
      if(auth==='public')check(!security.length && (probe || path==='/v1/capture' || path==='/v1/widget/init'),'Unexpected public endpoint');
      else {
        const scheme=spec.components?.securitySchemes?.[auth];
        check(/^\w+$/.test(auth) && Object.keys(security[0]).length===1 && Array.isArray(security[0][auth]) && security[0][auth].length===0 &&
          ((scheme?.type==='apiKey' && scheme.in==='header' && scheme.name.toLowerCase()==='x-api-key') || (scheme?.type==='http' && scheme.scheme==='bearer')),'Unverified authentication');
      }
      const key=method.toUpperCase()+' '+path;
      if(profile==='direct')check(probe || required.direct.includes(key),'Unexpected direct operation');
      operations.push(key+' '+auth);
    }
  }
  for(const key of required[profile])check(operations.some(op=>op.startsWith(key+' ')),'Missing required route');
  check(typeof spec.info.version==='string' && /^[\w.-]+$/.test(spec.info.version),'Missing version');
  return {server,version:spec.info.version,operations:operations.sort()};
}

export function apiPages(env) {
  let approved;
  if(env.SITE_SPECS_DIR || env.SITE_PROFILES_SHA256){
    const data=text(join(env.SITE_SPECS_DIR,'profiles.json'));
    check(hash(data)===env.SITE_PROFILES_SHA256,'Unknown profile digest');
    approved=JSON.parse(data);
  }
  const pages=[];
  for(const [profile,file] of Object.entries(files)){
    const url='/docs/api/'+profile;
    const title=profile[0].toUpperCase()+profile.slice(1)+' API';
    const boundary={native:'Workspace keys belong on the server. Use minor units for native purchase money.',direct:'Classic purchase uses major units. Do not send a minor-unit snapshot.',partner:'Use the /tracking prefix once. Keep legacy major and versioned minor payloads separate.'}[profile];
    const page={url,title,description:boundary,html:'<p>'+boundary+'</p>'};
    pages.push(page);
    if(!approved){page.html+='<p>No reviewed contract supplied for this release. Ask your operator for the matching API document.</p>';continue}
    const source=text(join(env.SITE_SPECS_DIR,file));
    const pin=approved[profile];
    check(hash(source)===pin.sha256,'Unknown schema digest');
    const {version,server,operations}=projection(source,profile);
    check(version===pin.version && server===pin.server && JSON.stringify(operations)===JSON.stringify(pin.operations.slice().sort()),'Profile mismatch');
    page.html+=`<p>Version ${version}. Server prefix: ${profile==='partner'?'/tracking':'/'}</p>`;
    const seen=new Set();
    for(const op of operations){
      const [method,path,auth]=op.split(' ');
      const name=method+' '+path;
      const dest=url+'/'+method.toLowerCase()+'-'+(path.slice(1).replaceAll('/','-').replace(/[{}]/g,'').toLowerCase()||'root');
      check(!seen.has(dest),'Ambiguous operation');seen.add(dest);
      const description=`Authentication: ${auth==='public'?'no API key (operation-specific input still required)':auth}. Version ${version}.`;
      page.html+=`<p><a data-operation="${escape(op)}" href="${dest}">${name}</a> · ${auth}</p>`;
      pages.push({url:dest,title:name,description,html:`<p>${description}</p><p><code>${method} ${profile==='partner'?'/tracking':''}${path}</code></p><p>${boundary}</p><a href="${url}">${title}</a>`});
    }
  }
  return pages;
}
