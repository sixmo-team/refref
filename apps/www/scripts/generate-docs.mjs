import { join } from 'node:path';
import { check, hash, regular, escape } from '../lib/io.mjs';

const files={native:'openapi.yaml',direct:'classic-openapi.yaml',partner:'partner-openapi.yaml'};
const required={
  native:['GET /v1/programs','GET /v1/programs/{programId}','GET /v1/participants','GET /v1/participants/{id}','POST /v1/track/events'],
  direct:['GET /v1/programs/{id}','POST /v1/track/signup','POST /v1/track/purchase','POST /v1/widget/init'],
  partner:['POST /v1/track/signup','POST /v1/track/purchase','POST /v1/referrals/resolve'],
};

// Read only the indentation and scalar formats emitted by the RefRef generator.
// A separately reviewed projection pins both the exact bytes and the complete route list.
function generatedYaml(source) {
  const spec={info:{},servers:[],paths:Object.create(null),components:Object.create(null)};
  const sections=new Set();
  let section,methods,operation,group,component,securityBlock;
  for(const raw of source.split('\n')){
    if(!raw.trim()){
      // Empty lines carry meaning inside a YAML block scalar.
      if(section==='paths' && operation)operation.raw+='\n';
      if(section==='components' && component && group!=='securitySchemes')component.raw+='\n';
      continue;
    }
    const line=raw.replace(/"([^"\\]+)"(?=:|$)/g,'$1');
    if(section==='paths' && operation && raw.startsWith('      '))operation.raw+='\n'+raw.slice(4);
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
      check(!sections.has(top) && top!=='security','Duplicate section or inherited authentication');
      sections.add(top);
      if(top==='openapi')spec.openapi=line.slice(9);
      section=top;continue;
    }
    if(section==='info' && line.startsWith('  version: '))spec.info.version=line.slice(11);
    if(section==='servers'){
      if(line.startsWith('  - url: '))spec.servers.push({url:line.slice(9)});
      else check(line.startsWith('    description: '),'Unsupported server declaration');
    }
    if(section==='paths'){
      if(/^  \S/.test(line)){
        const path=line.trim().slice(0,-1);
        check(line.endsWith(':') && path.startsWith('/') && !spec.paths[path],'Unsupported or duplicate path');
        methods=spec.paths[path]=Object.create(null);
        operation=undefined;
      } else if(/^    \S/.test(line)){
        const method=line.trim().slice(0,-1);
        check(line.endsWith(':') && !methods[method],'Duplicate operation');
        operation=methods[method]={raw:raw.trimStart()};
      } else if(/^      ['"]?servers['"]?\s*:/.test(line)){
        throw new Error('Unsupported server override');
      } else if(/^      ['"]?security['"]?\s*:/.test(line)){
        check(operation && !Object.hasOwn(operation,'security') && /^      security:(?: \[\])?$/.test(line),'Unknown auth syntax');
        operation.security=line.endsWith('[]')?[]:null;
        securityBlock=true;
      }
    }
    if(section==='components'){
      if(/^  \S/.test(line)){
        group=line.trim().slice(0,-1);
        check(!spec.components[group] && line.endsWith(':'),'Duplicate or invalid component group');
        spec.components[group]=Object.create(null);
        component=undefined;
      }else if(/^    \S/.test(line)){
        const key=line.trim().slice(0,-1);
        check(line.endsWith(':') && !spec.components[group][key],'Duplicate or invalid component');
        component=spec.components[group][key]={raw:raw.trimStart()};
      }else if(group==='securitySchemes'){
        const field=/^      (type|in|name|scheme|bearerFormat|description): (.+)$/.exec(line);
        check(field && !Object.hasOwn(component,field[1]),'Duplicate or unsupported authentication field');
        component[field[1]]=field[2];
      }else component.raw+='\n'+raw.slice(4);
    }
  }
  check(!securityBlock || operation.security!==null,'Missing authentication');
  return spec;
}

// Keep the reviewed operation and its reachable schemas together on a static page.
// Identifiers are local JSON pointers, never files or fetch targets.
function references(content) {
  return content.matchAll(/["']?\$ref["']?\s*:\s*([^\s,}]+)/g);
}
export function projection(source,profile,details) {
  const json=source.trimStart().startsWith('{');
  const spec=json?JSON.parse(source):generatedYaml(source);
  check(spec.openapi==='3.1.0','Unsupported OpenAPI version');
  const content=json?JSON.stringify(spec):source;
  check(!Object.hasOwn(spec,'security'),'Unsupported inherited authentication');
  const components=new Map();
  for(const [,value] of references(content)){
    const ref=/^['"]?#\/components\/(schemas|responses|parameters)\/([\w.-]+)(?:\/\$defs\/([\w.-]+))?['"]?$/.exec(value);
    check(ref,'Nonlocal reference');
    const [,group,key,definition]=ref;
    const target=spec.components?.[group];
    check(target && Object.hasOwn(target,key),'Unknown component reference');
    const component=target[key];
    if(definition && !components.has(value)){
      // The native generator formats JSON Schema as YAML flow objects with trailing commas.
      const schema=json?component:JSON.parse(component.raw.slice(component.raw.indexOf(':')+1).replace(/,(?=\s*[}\]])/g,''));
      check(schema.$defs && Object.hasOwn(schema.$defs,definition),'Unknown schema definition');
    }
    components.set(value,component);
  }
  const format=item=>json?JSON.stringify(item,null,2):item.raw;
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
      const expected=probe || profile==='native' && path==='/v1/capture' && method==='post'?'public'
        :path.startsWith('/v1/widget/')?'WidgetJWT':profile==='native'?'WorkspaceApiKey':'ApiKey';
      check(auth===expected,'Wrong authentication for operation');
      if(auth==='public')check(!security.length,'Unexpected public endpoint');
      else {
        const scheme=spec.components?.securitySchemes?.[auth];
        check(/^\w+$/.test(auth) && Object.keys(security[0]).length===1 && Array.isArray(security[0][auth]) && security[0][auth].length===0 &&
          (auth==='WidgetJWT'?scheme?.type==='http' && scheme.scheme==='bearer'
            :scheme?.type==='apiKey' && scheme.in==='header' && scheme.name?.toLowerCase()==='x-api-key'),'Unverified authentication');
      }
      const key=method.toUpperCase()+' '+path;
      if(profile==='direct')check(probe || required.direct.includes(key),'Unexpected direct operation');
      operations.push(key+' '+auth);
      if(details){
        const sections=new Map([[operation,'']]);
        const blocks=[];
        for(const [section,label] of sections){
          const block=format(section);
          blocks.push(label+block);
          // Unlike a YAML block, a JSON component value has no name of its own.
          for(const [,ref] of references(block)){
            const component=components.get(ref);
            if(!sections.has(component))sections.set(component,json?JSON.parse(ref).split('/$defs/')[0]+'\n':'');
          }
        }
        details.set(key,blocks.join('\n\n'));
      }
    }
  }
  for(const key of required[profile])check(operations.some(op=>op.startsWith(key+' ')),'Missing required route');
  check(typeof spec.info.version==='string' && /^[\w.-]+$/.test(spec.info.version),'Missing version');
  return {server,version:spec.info.version,operations:operations.sort()};
}

function reviewedFile(dir,file,sha256,message){
  const bytes=regular(join(dir,file));
  check(hash(bytes)===sha256,message);
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}

export function apiPages(env) {
  let approved;
  if(env.SITE_SPECS_DIR || env.SITE_PROFILES_SHA256){
    const data=reviewedFile(env.SITE_SPECS_DIR,'profiles.json',env.SITE_PROFILES_SHA256,'Unknown profile digest');
    approved=JSON.parse(data);
    check(approved && Object.keys(approved).length===3 && Object.keys(files).every(name=>approved[name]),'Incomplete API profiles');
  }
  const pages=[];
  for(const [profile,file] of Object.entries(files)){
    const url='/docs/api/'+profile;
    const title=profile[0].toUpperCase()+profile.slice(1)+' API';
    const boundary={native:'Workspace keys belong on the server. Use minor units for native purchase money.',direct:'Classic purchase uses major units. Do not send a minor-unit snapshot.',partner:'Use the /tracking prefix once. Keep legacy major and versioned minor payloads separate.'}[profile];
    const page={url,title,description:boundary,html:'<p>'+boundary+'</p>'};
    pages.push(page);
    if(!approved){page.html+='<p>No reviewed contract supplied for this release. Ask your operator for the matching API document.</p>';continue}
    const pin=approved[profile];
    const source=reviewedFile(env.SITE_SPECS_DIR,file,pin.sha256,'Unknown schema digest');
    const details=new Map();
    const {version,server,operations}=projection(source,profile,details);
    check(version===pin.version && server===pin.server && JSON.stringify(operations)===JSON.stringify(pin.operations.slice().sort()),'Profile mismatch');
    page.html+=`<p>Version ${version}. Schema server: <code>${server}</code>. Use the approved ${profile} origin from your operator.</p>`;
    const seen=new Set();
    for(const op of operations){
      const [method,path,auth]=op.split(' ');
      const name=method+' '+path;
      const dest=url+'/'+method.toLowerCase()+'-'+(path.slice(1).replaceAll('/','-').replace(/[{}]/g,'').toLowerCase()||'root');
      check(!seen.has(dest),'Ambiguous operation');seen.add(dest);
      const header=auth==='WidgetJWT'?'Authorization: Bearer (widget token issued by your backend)'
        :auth==='public'?(path==='/v1/capture'?'handoff token in the request body':'public'):'X-Api-Key (server only)';
      const description=`Authentication: ${header}. Version ${version}.`;
      const endpoint=profile==='partner'?`${method} /tracking${path}`:name;
      page.html+=`<p><a data-operation="${escape(op)}" href="${dest}">${endpoint}</a> · ${auth}</p>`;
      pages.push({url:dest,title:endpoint,description,guide:title,alias:endpoint===name?undefined:name,html:`<p>${description}</p><p><code>${endpoint}</code></p><p>${boundary}</p>
        <details><summary>Request, responses and referenced schemas</summary><pre><code>${escape(details.get(name))}</code></pre></details>
        <a href="${url}">${title}</a>`});
    }
  }
  return pages;
}
