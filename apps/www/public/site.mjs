import { mount } from './forms.mjs';
import { searchDocs } from './search.mjs';
for(const box of document.querySelectorAll('[data-name]')) mount(box);
for(const choice of document.querySelectorAll('[aria-controls]')) {
  choice.addEventListener('click',()=>{
    for(const other of document.querySelectorAll('[aria-controls]')){
      other.setAttribute('aria-pressed',String(other===choice));
      document.getElementById(other.getAttribute('aria-controls')).hidden=other!==choice;
    }
  });
}
for(const button of document.querySelectorAll('[data-copy]')){
  const field=button.previousElementSibling;
  button.onclick=async()=>{
    const status=button.nextElementSibling;status.textContent='';
    try { await navigator.clipboard.writeText(field.value);status.textContent='Copied'; }
    catch {field.focus();field.select();status.textContent='Select and copy the link manually.'}
  };
}
const search=document.querySelector('[type=search]');
if(search){
  const results=document.querySelector('#results');
  let index;
  const update=async()=>{
    const query=search.value.trim().toLowerCase();results.replaceChildren();
    if(!query)return;
    try {
      index??=fetch('/api/search',{credentials:'omit',redirect:'error'}).then(r=>{
        if(!r.ok)throw new Error('Search unavailable');
        return r.json();
      });
      const entries=await index;
      if(query!==search.value.trim().toLowerCase())return;
      const matches=searchDocs(entries,query);
      results.replaceChildren();
      for(const item of matches){
        const link=document.createElement('a');
        link.href=item.url;
        const title=document.createElement('span');
        title.textContent=item.title;
        link.append(title);
        if(item.guide){
          const guide=document.createElement('small');
          guide.textContent=item.guide;
          link.append(guide);
        }
        results.append(link);
      }
      if(!matches.length)results.textContent='No results';
    } catch {
      index=undefined;
      if(query===search.value.trim().toLowerCase())results.textContent='Search unavailable. Browse the guide list.';
    }
  };
  search.oninput=update;
  if(search.value.trim())void update();
}
