import { check, escape, text } from './io.mjs';

// Read a deliberately small, non-executable Markdown subset. Never evaluate MDX.
export function document(source, url, blog=false) {
  const [start,head,...rest]=source.replaceAll('\r\n','\n').split(/^---$/m);
  check(start==='' && head && rest.length===1,'Missing document front matter');
  const fields=Object.create(null);
  for (const line of head.trim().split('\n')) {
    const pair=/^(title|description|author|date|priority|image): (.+)$/.exec(line);
    check(pair && !Object.hasOwn(fields,pair[1]),'Invalid or duplicate metadata');
    fields[pair[1]]=pair[2].trim().replace(/^(?:"(.*)"|'(.*)')$/,(_,a,b)=>a??b).trim();
    check(fields[pair[1]],'Empty metadata');
  }
  check(fields.title && rest[0].trim() && !/[<>{}]/.test(rest[0]),'Only static Markdown is accepted');
  if(blog){
    const date=fields.date??url.match(/^\/blog\/(\d{4}-\d{2}-\d{2})(?:-|$)/)?.[1];
    check(fields.author && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date),'Invalid author or UTC date');
    check(/^-?\d{1,8}$/.test(fields.priority??'0'),'Invalid priority');
    check(!fields.image || /^\/blog\/[a-z0-9-]+\.(?:png|jpe?g|webp)$/.test(fields.image),'Invalid cover image');
    fields.priority=Number(fields.priority??0); fields.date=date;
  }
  const sections=[{title:fields.title,url,text:fields.description??''}];
  const ids=new Set(['main','results']);
  const html=rest[0].trim().split(/\n+/).map(line=>{
    const heading=/^(##|###) (.+)/.exec(line);
    if(heading){
      const title=heading[2];
      const id=title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-|-$/g,'');
      check(id && !ids.has(id),'Invalid or duplicate heading'); ids.add(id);
      sections.push({title,url:url+'#'+id,text:'',guide:fields.title});
      const tag='h'+heading[1].length;
      return `<${tag} id="${id}">${escape(title)}</${tag}>`;
    }
    check(!/^(?:import|export)\s/.test(line),'No MDX imports');
    let visible='';
    const content=line.replace(/`([^`]+)`|(!?)\[([^[\]]+)\]\(([^)]*)\)|\*\*([^*]+)\*\*|[^`![*]+|./gu,(token,code,img,label,to,strong)=>{
      visible+=code??label??strong??token;
      if(code)return `<code>${escape(code)}</code>`;
      if(strong)return `<strong>${escape(strong)}</strong>`;
      if(!label)return escape(token);
      check(/^(?:\/(?!\/)[\p{L}\p{N}./_-]*)?(?:#[\p{L}\p{N}_-]+)?$/u.test(to) && to,'Only local links accepted');
      if(img)check(/^\/blog\/[a-z0-9-]+\.(?:png|jpe?g|webp)$/.test(to),'Only local blog images');
      return img ? `<img alt="${escape(label)}" src="${to}">` : `<a href="${to}">${escape(label)}</a>`;
    });
    sections.at(-1).text+=' '+visible;
    return '<p>'+content+'</p>';
  }).join('\n');
  const toc=sections.slice(1).map(s=>`<a href="${s.url.slice(url.length)}">${escape(s.title)}</a>`).join('');
  return {...fields,url,html,sections,toc};
}
export function guides() {
  const names=JSON.parse(text('content/docs/platform/meta.json')).pages;
  const pages=[];
  for(const slug of names){
    if(slug.startsWith('---'))continue;
    const file=slug==='self-hosting'?'self-hosting/index':slug;
    pages.push(document(text('content/docs/platform/'+file+'.mdx'),'/docs/platform'+(slug==='index'?'':'/'+slug)));
    if(slug==='self-hosting')pages.push(document(text('content/docs/platform/self-hosting/docker.mdx'),'/docs/platform/self-hosting/docker'));
  }
  for(const name of ['index','get-programs','get-program-by-id','get-participants','get-participant-by-id']){
    pages.push(document(text('content/docs/api/'+name+'.mdx'),'/docs/api'+(name==='index'?'':'/'+name)));
  }
  return pages;
}
