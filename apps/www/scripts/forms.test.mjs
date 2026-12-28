import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { isolated,run } from './test-utils.mjs';

test('forms: independent approval, notice and inert pre-hydration markup',t=>{
  const root=isolated(t);
  const contact='https://owner.test/contact';
  const subscribe='https://owner.test/news';
  const allowed={SITE_CONTACT_APPROVED:contact,SITE_SUBSCRIBE_APPROVED:subscribe,SITE_RECIPIENT:'Publisher',SITE_PRIVACY_NOTICE:'Retention 5 days. To withdraw, contact the publisher locally.'};
  for(const a of [false,true])for(const b of [false,true]){
    const result=run(root,'build',{...allowed,SITE_CONTACT_URL:a?contact:'',SITE_SUBSCRIBE_URL:b?subscribe:''});
    assert.equal(result.status,0,result.stderr);
    const html=readFileSync(root+'/out/contact/index.html','utf8');
    assert.equal(html.includes(contact),a);assert.equal(html.includes(subscribe),b);
    assert.doesNotMatch(html,/<form|<input|<textarea/i);
    if(a||b)assert.ok(readFileSync(root+'/out/privacy/index.html','utf8').includes('Retention 5 days'));
  }
  for (const url of [contact+'?',contact+'#',contact+'?foo',contact+'#x',contact.replace('owner','user@owner'),contact.replace('https','http'),'//owner.test/contact']) assert.notEqual(run(root,'build',{...allowed,SITE_CONTACT_URL:url,SITE_CONTACT_APPROVED:url}).status,0);
  for (const values of [{SITE_CONTACT_APPROVED:'https://other.test'},{SITE_PRIVACY_NOTICE:''}]) assert.notEqual(run(root,'build',{...allowed,SITE_CONTACT_URL:contact,...values}).status,0);
  for(const extra of [{SITE_CONTACT_URl:contact},{SITE_SUBSCRIBE_APPROVE:'true'}]){
    assert.notEqual(run(root,'build',{...allowed,SITE_CONTACT_URL:contact,...extra}).status,0);
  }
  const local='http://127.0.0.1:4141/contact';
  for(const extra of [{},{SITE_TEST_LOOPBACK:'true',NEXT_PUBLIC_APP_URL:'https://public.test'}]){
    assert.notEqual(run(root,'build',{...allowed,SITE_CONTACT_URL:local,SITE_CONTACT_APPROVED:local,...extra}).status,0);
  }
});

test('forms require consent and a positive JSON receipt; send nothing beyond the single POST',async t=>{
  const {deliver}=await import('../public/forms.mjs');
  const requests=[];
  let code=200,body='{"accepted":true}';
  const receiver=createServer(async(req,res)=>{
    let input='';for await(const chunk of req)input+=chunk;
    requests.push([req.method,req.url,req.headers.cookie,req.headers.referer,JSON.parse(input)]);
    res.writeHead(code,{'content-type':'application/json',location:'/leak'}).end(body);
  });
  await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));t.after(()=>receiver.close());
  const url='http://127.0.0.1:'+receiver.address().port+'/send';
  const request={form_name:'blog_subscription',email:'private@example.test',terms:true};
  for(const fields of [{terms:false},{email:'bad'},{extra:'secret'},{form_name:'contact_form'},{form_name:'unknown'},{email:'x'.repeat(300)+'@test.test'}]) assert.equal(await deliver(url,{...request,...fields}),false);
  for(const email of ['two..dots@example.test','<bad>@example.test','private@-example.test','private@exam_ple.test']){
    assert.equal(await deliver(url,{...request,email}),false);
  }
  assert.equal(await deliver(url,request),true);
  assert.deepEqual(requests,[['POST','/send',undefined,undefined,request]]);
  for(code of [307,400,503])assert.equal(await deliver(url,request),false);
  code=200;
  for(body of ['{}','{"accepted":false}','{"accepted":"true"}','{"accepted":true,"error":"not stored"}','{"accepted":false,"accepted":true}','not JSON']) assert.equal(await deliver(url,request),false);
  assert.equal(requests.length,10);
});
