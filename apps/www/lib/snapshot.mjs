import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { check, hash, endpoint, regular } from './io.mjs';
import { document } from './source.mjs';

// A read-only local mirror supplies the S3 path-style API. No provider chain,
// bucket credentials, external DNS, redirects or object execution in this tool.
function policy(bytes,env) {
  check(hash(bytes)===env.BLOG_MANIFEST_SHA256,'Unapproved manifest');
  const {endpoint:origin,bucket,region,objects}=JSON.parse(bytes);
  const url=endpoint(origin,env.SITE_TEST_LOOPBACK==='true');
  check(origin===env.BLOG_ENDPOINT && origin===url.origin && url.hostname==='127.0.0.1' && url.port,'Unapproved local mirror');
  check(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) && /^[a-z0-9-]{1,32}$/.test(region),'Invalid mirror settings');
  const prefixes=[env.BLOG_PREFIX,env.BLOG_IMAGES_PREFIX];
  check(prefixes.every(p=>typeof p==='string' && /^(?:[a-z0-9_-]+\/)+$/.test(p)) && !prefixes[0].startsWith(prefixes[1]) && !prefixes[1].startsWith(prefixes[0]),'Invalid prefixes');
  check(Array.isArray(objects) && objects.length<=256,'Too many objects');
  const rows=new Map();let total=0;
  for(const {key,bytes:size,sha256} of objects){
    const prefix=prefixes.find(p=>typeof key==='string' && key.startsWith(p));
    check(prefix && !rows.has(key),'Duplicate or unexpected key');
    const name=key.slice(prefix.length),post=prefix===prefixes[0];
    check((post?/^[a-z0-9][a-z0-9-]{0,95}\.mdx$/:/^[a-z0-9][a-z0-9-]{0,95}\.(png|jpe?g|webp)$/).test(name),'Invalid object name');
    check(Number.isSafeInteger(size) && size>0 && size<=(post?262144:4194304) && /^[a-f0-9]{64}$/.test(sha256),'Bad object metadata');
    total+=size;check(total<=33554432,'Snapshot too large');
    rows.set(key,{name,post,size,sha256,path:(post?'content/blogs/':'public/blog/')+name});
  }
  return {base:origin+'/'+bucket,prefixes,rows};
}

async function get(url,limit,signal){
  const response=await fetch(url,{signal,credentials:'omit',redirect:'error',headers:{'accept-encoding':'identity'}});
  if(response.status!==200 || Number(response.headers.get('content-length'))>limit){
    await response.body?.cancel();throw new Error('Rejected mirror response');
  }
  let length=0;const chunks=[];
  for await (const chunk of response.body){
    length+=chunk.byteLength;check(length<=limit,'Oversized object');chunks.push(chunk);
  }
  return Buffer.concat(chunks,length);
}
// ListObjectsV2 continuation tokens are opaque XML text, not pre-encoded URL parameters.
const entities={amp:'&',lt:'<',gt:'>',apos:"'",quot:'"'};
function continuationToken(text){
  check(!/&(?!amp;|lt;|gt;|apos;|quot;|#\d+;|#x[\da-fA-F]+;)/.test(text),'Invalid XML escape');
  return text.replace(/&([^;]+);/g,(_,name)=>entities[name] ??
    String.fromCodePoint(name.startsWith('#x')?parseInt(name.slice(2),16):Number(name.slice(1))));
}
async function compareListing(plan,signal){
  const seen=new Set();
  for(const prefix of plan.prefixes){
    const tokens=new Set();let token;
    do {
      const url=new URL(plan.base);
      url.searchParams.set('list-type','2');url.searchParams.set('prefix',prefix);
      if(token)url.searchParams.set('continuation-token',token);
      const xml=(await get(url,512*1024,signal)).toString('utf8');
      check(/^(?:<\?xml[^>]+>\s*)?<ListBucketResult(?: [^>]*)?>[\s\S]*<\/ListBucketResult>\s*$/.test(xml) && !/<!|<CommonPrefixes/.test(xml),'Invalid listing');
      const entries=[...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)];
      check((xml.match(/<Contents\b/g)??[]).length===entries.length && (xml.match(/<Key>/g)??[]).length===entries.length,'Malformed listing');
      for(const [,entry] of entries){
        const key=/<Key>([^<]+)<\/Key>/.exec(entry)?.[1];
        const size=/<Size>(\d+)<\/Size>/.exec(entry)?.[1];
        check(key?.startsWith(prefix) && plan.rows.has(key) && String(plan.rows.get(key).size)===size && !seen.has(key),'Unexpected mirror listing');
        seen.add(key);
      }
      const truncated=/<IsTruncated>(true|false)<\/IsTruncated>/.exec(xml)?.[1];
      check(truncated && xml.split('<IsTruncated>').length===2,'Ambiguous pagination');
      const encoded=/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
      token=encoded && continuationToken(encoded);
      check((xml.match(/<NextContinuationToken\b/g)??[]).length===(truncated==='true'?1:0)
        && (truncated==='true')===Boolean(token) && !tokens.has(token) && tokens.size<=256,'Invalid continuation token');
      tokens.add(token);
    }while(token);
  }
  check(seen.size===plan.rows.size,'Incomplete listing');
}

function decode(row,data){
  check(data.length===row.size && hash(data)===row.sha256,'Object digest mismatch');
  if(row.post)return document(new TextDecoder('utf-8',{fatal:true}).decode(data),'/blog/'+row.name.slice(0,-4),true);
  const format=row.name.split('.').at(-1);
  const signature=data.subarray(0,8).toString('hex');
  check(format==='png'? signature==='89504e470d0a1a0a' && data.toString('ascii',12,16)==='IHDR'
    :format==='webp'?data.toString('ascii',0,4)==='RIFF' && data.toString('ascii',8,12)==='WEBP'
    :signature.startsWith('ffd8ff') && data.subarray(-2).toString('hex')==='ffd9','Wrong raster type');
}
export function loadSnapshot(dir,env){
  const plan=policy(regular(join(dir,'manifest.json'),131072),env);
  const blogs=[],assets=new Map();
  for(const row of plan.rows.values()){
    const data=regular(join(dir,row.path),row.size);
    const post=decode(row,data);
    if(row.post)blogs.push(post);else assets.set('/blog/'+row.name,data);
  }
  blogs.sort((a,b)=>b.priority-a.priority || b.date.localeCompare(a.date) || (a.url<b.url?-1:1));
  return {blogs,assets};
}
export async function collect(env){
  const {values}=parseArgs({options:{manifest:{type:'string'},'dry-run':{type:'boolean'},source:{type:'string'}}});
  const manifest=regular(values.manifest,131072);
  const plan=policy(manifest,env);
  if(values['dry-run']){
    for(const [key,row] of plan.rows)console.log(key,row.size);
    return;
  }
  const signal=AbortSignal.timeout(30000);
  if(!values.source)await compareListing(plan,signal);
  const files=new Map([['manifest.json',manifest]]);
  for(const [key,row] of plan.rows){
    const data=values.source?regular(join(values.source,key),row.size):await get(plan.base+'/'+key,row.size,signal);
    decode(row,data);files.set(row.path,data);
  }
  return files;
}
