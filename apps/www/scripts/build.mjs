import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, regular } from '../lib/io.mjs';
import { loadSnapshot, collect } from '../lib/snapshot.mjs';
import { render } from '../lib/pages.mjs';
import { activate, locked, stage, write } from '../lib/release.mjs';

function compile(dir,snapshot,env) {
  const out=join(dir,'out');
  const {blogs,assets}=snapshot?loadSnapshot(snapshot,env):{blogs:[],assets:new Map()};
  const {pages,origin,index,external,sourceURL}=render(env,blogs);
  for(const file of ['refref-icon.png','refref-logo-dark.png','site.mjs','search.mjs','forms.mjs','site.css'])assets.set('/'+file,regular('public/'+file));
  assets.set('/opengraph-image.png',assets.get('/refref-icon.png'));
  assets.set('/LICENSE',regular('LICENSE'));
  assets.set('/api/search',JSON.stringify(index));
  for(const [path,data] of assets)write(out,path.slice(1),data);
  for(const [url,html] of pages){
    for(const [,attr,link] of html.matchAll(/\b(href|src)="([^"]*)"/g)){
      if(attr==='href' && (origin && link===origin+url || link===sourceURL || external.get(url)===link.replaceAll('&amp;','&')))continue;
      const [base,anchor,extra]=link.split('#');
      check(extra===undefined,'Ambiguous fragment on '+url);
      const target=base||url;
      check((attr==='href' && pages.has(target) || assets.has(target)) && (!anchor || pages.get(target)?.includes('id="'+anchor+'"')),'Broken link on '+url);
    }
    write(out,join(url.slice(1),'index.html'),html);
  }
  const locations=origin?[...pages.keys()].filter(x=>x!=='/docs').sort().map(x=>'<url><loc>'+origin+x+'</loc></url>').join('\n'):'';
  write(out,'sitemap.xml','<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+locations+'</urlset>\n');
  write(out,'robots.txt','User-agent: *\n'+(origin?'Allow: /\nSitemap: '+origin+'/sitemap.xml':'Disallow: /')+'\n');
}

export async function refresh(publish){
  const files=await collect(process.env);
  if(!files)return;
  const dir=locked(()=>stage(dir=>{
    for(const [path,data] of files)write(dir,path,data);
    compile(dir,dir,process.env);
  },publish));
  console.log(JSON.stringify({expected:files.size-1,received:files.size-1,verified:files.size-1,published:publish,dir}));
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2);
  locked(active=>{
    if(args.length===2 && args[0]==='--activate')return activate(args[1]);
    check(!args.length || args.length===1 && ['--lint','--docs'].includes(args[0]),'Unexpected build option');
    if(args[0]==='--docs')check(process.env.SITE_SPECS_DIR,'Missing approved schemas');
    const snapshot=active && existsSync(join(active,'manifest.json'))?active:undefined;
    check(snapshot || !process.env.BLOG_MANIFEST_SHA256,'Missing approved snapshot');
    const dir=stage(dir=>{
      if(snapshot){
        const raw=regular(join(snapshot,'manifest.json'),131072);
        const {blogs,assets}=loadSnapshot(snapshot,process.env);
        write(dir,'manifest.json',raw);
        for(const blog of blogs){
          const path='content/blogs/'+blog.url.slice(6)+'.mdx';write(dir,path,regular(join(snapshot,path)));
        }
        for(const [url,data] of assets)write(dir,'public'+url,data);
      }
      compile(dir,snapshot?dir:undefined,process.env);
    },args[0]==='--lint'?'lint':true);
    if(dir)console.log(dir);
  });
}
