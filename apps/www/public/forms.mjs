const subscriptions=['blog_subscription','footer_subscription','changelog_subscription'];
const limits={firstname:80,lastname:80,email:254,message:4000};
export function valid(payload) {
  const contact=payload.form_name==='contact_form';
  if(!contact && !subscriptions.includes(payload.form_name))return false;
  const fields=contact?Object.keys(limits):['email'];
  return payload.terms===true && Object.keys(payload).length===fields.length+2 && fields.every(key=>{
    const value=payload[key];
    return typeof value==='string' && value.trim() && value.length<=limits[key] && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
      && (key==='message'||!/[\r\n]/.test(value));
  }) && /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(payload.email);
}
export async function deliver(url,payload) {
  if(!valid(payload)) return false;
  try {
    const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
      credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',signal:AbortSignal.timeout(5000)});
    if(!response.ok || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??''))return false;
    const body=await response.text();
    // A one-field boolean receipt has no comma. JSON.parse alone collapses duplicate keys.
    return !body.includes(',') && JSON.parse(body)?.accepted===true;
  } catch { return false; }
}
export function mount(box) {
  const {name,url}=box.dataset;
  const contact=name==='contact_form';
  const form=document.createElement('form');
  form.method='post';
  for (const [field,title] of Object.entries({firstname:'First name',lastname:'Last name',email:'Email',message:'Message'})) {
    if(!contact && field!=='email')continue;
    const label=document.createElement('label');label.textContent=title;
    const input=document.createElement(field==='message'?'textarea':'input');
    if(field==='email')input.type='email';
    input.name=field;input.required=true;input.maxLength=limits[field];
    label.append(input);form.append(label);
  }
  const terms=document.createElement('label');
  terms.innerHTML='<input name="terms" type="checkbox" required> I agree to the <a href="/privacy">privacy terms</a> for this request.';
  const button=document.createElement('button');button.type='submit';button.textContent=contact?'Send message':'Request subscription';
  const status=document.createElement('p');status.setAttribute('role','status');status.setAttribute('aria-live','polite');
  form.append(terms,button,status);
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if(button.disabled)return;
    const data=new FormData(form);
    const payload={...Object.fromEntries(data),form_name:name,terms:data.get('terms')==='on'};
    if(!valid(payload)){status.textContent='Check your details and consent.';return}
    for(const input of form.elements)input.disabled=true;
    status.textContent='Sending…';
    if(await deliver(url,payload)){
      form.reset();status.textContent='Request accepted';
    }else{
      status.textContent='No confirmation. Check with the recipient before retrying.';
      for(const input of form.elements)input.disabled=false;
    }
  });
  box.querySelector('noscript')?.remove();box.append(form);
}
