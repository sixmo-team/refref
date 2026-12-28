import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { isolated, run } from './test-utils.mjs';
import { searchDocs } from '../public/search.mjs';

const digest=data=>createHash('sha256').update(data).digest('hex');

test('apiProfiles: compare paths, methods, security and versions to pinned projections', t=>{
  const root=isolated(t);
  const manifest={};
  const sets={native:['GET /v1/programs','GET /v1/participants','GET /v1/programs/{programId}','GET /v1/participants/{id}','POST /v1/track/events'],direct:['GET /v1/programs/{id}','POST /v1/track/purchase','POST /v1/track/signup','POST /v1/widget/init'],partner:['POST /v1/track/signup','POST /v1/track/purchase','POST /v1/referrals/resolve']};
  const env={SITE_SPECS_DIR:root};
  function approve(){
    const data=JSON.stringify(manifest);
    writeFileSync(root+'/profiles.json',data);
    env.SITE_PROFILES_SHA256=digest(data);
  }
  for(const [profile,paths] of Object.entries(sets)) {
    const file={native:'openapi',direct:'classic-openapi',partner:'partner-openapi'}[profile]+'.yaml';
    const server=profile==='partner'?'/tracking':'/';
    const auth=profile==='native'?'WorkspaceApiKey':'ApiKey';
    const operations=paths.map(key=>key+' '+(key.endsWith('/init')?'WidgetJWT':auth));
    const spec={openapi:'3.1.0',info:{version:'1.0'},servers:[{url:server}],paths:{},components:{securitySchemes:{
      [auth]:{type:'apiKey',in:'header',name:'X-Api-Key'},WidgetJWT:{type:'http',scheme:'bearer',bearerFormat:'JWT'},
    }}};
    for (const op of operations) {
      const [method,path,scheme]=op.split(' ');
      spec.paths[path]={[method.toLowerCase()]:{security:[{[scheme]:[]}],responses:{'200':{description:'OK'}}}};
    }
    if(profile==='partner'){
      spec.components.schemas={SignupReceipt:{type:'object',properties:{eventId:{type:'string'}}}};
      spec.paths['/v1/track/signup'].post.responses['200'].content={'application/json':{schema:{$ref:'#/components/schemas/SignupReceipt'}}};
    }
    const data=JSON.stringify(spec);
    writeFileSync(root+'/'+file,data);
    manifest[profile]={server,version:'1.0',operations,sha256:digest(data)};
  }
  approve();
  const build=run(root,'build',env);
  assert.equal(build.status,0,build.stderr);
  for(const [profile,ops] of Object.entries(sets)) {
    const page=readFileSync(root+'/out/docs/api/'+profile+'/index.html','utf8');
    for(const op of ops) assert.ok(page.includes(op),op);
  }
  const old=readFileSync(root+'/out/docs/api/get-program-by-id/index.html','utf8');
  assert.match(old,/<a href="\/docs\/api\/native\/get-v1-programs-programid">GET \/v1\/programs\/\{programId\}<\/a>/);
  assert.match(old,/<a href="\/docs\/api\/direct\/get-v1-programs-id">GET \/v1\/programs\/\{id\}<\/a>/);
  const widget=readFileSync(root+'/out/docs/api/direct/post-v1-widget-init/index.html','utf8');
  assert.match(widget,/Authorization: Bearer/);
  const partner=readFileSync(root+'/out/docs/api/partner/post-v1-track-signup/index.html','utf8');
  assert.match(partner,/POST \/tracking\/v1\/track\/signup/);
  assert.match(partner,/X-Api-Key/);
  assert.match(partner,/responses[\s\S]+200[\s\S]+OK/);
  assert.match(partner,/SignupReceipt[\s\S]+SignupReceipt[\s\S]+eventId/);
  const index=JSON.parse(readFileSync(root+'/out/api/search','utf8'));
  const [signup]=searchDocs(index,'POST /tracking/v1/track/signup');
  assert.deepEqual([signup?.title,signup?.url],['POST /tracking/v1/track/signup','/docs/api/partner/post-v1-track-signup']);
  assert.deepEqual(searchDocs(index,'POST /v1/track/signup').map(hit=>hit.url),['/docs/api/direct/post-v1-track-signup',signup.url]);
  for(const name of ['POST /v1/referrals/resolve','POST /tracking/v1/referrals/resolve'])
    assert.equal(searchDocs(index,name)[0]?.url,'/docs/api/partner/post-v1-referrals-resolve');
  const block=`openapi: 3.1.0
info:
  version: 1.0
servers:
  - url: /
paths:
${sets.direct.map(op=>{
  const [method,path]=op.split(' ');
  return `  ${path}:
    ${method.toLowerCase()}:
      security:
        - ${path.endsWith('/init')?'WidgetJWT':'ApiKey'}: []
      responses:
        200:
          description: OK
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Receipt"`;
}).join('\n')}
components:
  securitySchemes:
    ApiKey:
      type: apiKey
      in: header
      name: X-Api-Key
    WidgetJWT:
      type: http
      scheme: bearer
      bearerFormat: JWT
  schemas:
    Receipt:
      type: object
      properties:
        eventId:
          type: string
`;
  const path=root+'/classic-openapi.yaml';
  const source=readFileSync(path,'utf8');
  writeFileSync(path,'\uFEFF'+source);
  const tampered=run(root,'build',env);
  assert.notEqual(tampered.status,0);
  assert.match(tampered.stderr,/Unknown schema digest/);
  function compileYaml(value){
    writeFileSync(path,value);manifest.direct.sha256=digest(value);approve();
    return run(root,'build',env);
  }
  const flow=block.replace('    Receipt:\n      type: object\n      properties:\n        eventId:\n          type: string',`    Receipt:
      {
        "properties": { "eventId": { "$ref": "#/components/schemas/Receipt/$defs/Identifier" }, },
        "$defs": { "Identifier": { "type": "string" }, },
      }`);
  const quoted=compileYaml(flow);
  assert.equal(quoted.status,0,quoted.stderr);
  assert.notEqual(compileYaml(flow.replace('$defs/Identifier','$defs/Other')).status,0);
  const valid=compileYaml(block);assert.equal(valid.status,0,valid.stderr);
  const detail=readFileSync(root+'/out/docs/api/direct/post-v1-track-signup/index.html','utf8');
  assert.match(detail,/Receipt[\s\S]*eventId/);
  for(const changed of [
    block.replace('schemas/Receipt','schemas/Missing'),
    block.replace('  - url: /','  - url: /\n  - {url: /unexpected}'),
    block.replace('      in: header','      in: query\n      in: header'),
    block.replace('      type: apiKey','      type: http\n      scheme: bearer'),
    block.replace('paths:', 'security: []\npaths:'),
  ]) assert.notEqual(compileYaml(changed).status,0);
  manifest.direct.operations=manifest.direct.operations.map(op=>op.replace('WidgetJWT','public'));
  assert.notEqual(compileYaml(block.replace('security:\n        - WidgetJWT: []','security: []')).status,0);
  manifest.direct.operations=manifest.direct.operations.map(op=>op.replace('public','WidgetJWT'));
  for(const extra of ['        - {}','          Other: []','      servers: [{url: /other}]']) {
    const result=compileYaml(block.replace('        - ApiKey: []',line=>line+'\n'+extra));
    assert.notEqual(result.status,0);assert.match(result.stderr,/Unsupported (authentication|server)/);
  }
  manifest.direct.sha256=digest(source);approve();
  for(const changed of [source+' ',source.replace('signup','signup2'),source.replace('"get"','"post"'),source.replace('"ApiKey":[]','"Other":[]'),source.replace('3.1.0','3.2.0'),source.replace('"version":"1.0"','"version":"2.0"'),source.replace('"description":"OK"','"$ref":"../other"'),source.replace('"/v1/','"/tracking/v1/')]){
    writeFileSync(path,changed);
    if(changed!==source+' ') {manifest.direct.sha256=digest(changed);approve()}
    assert.notEqual(run(root,'build',env).status,0);
  }
});

test('merchant sends a server fact to exactly one origin with no query keys, redirect or false receipt',async t=>{
  const {recordSignup,recordPurchase,recordClassicSignup}=await import('../examples/merchant.mjs');
  const requests=[];
  let response={success:true,eventId:'evt-1',participantId:'participant-1'},status=200;
  const receiver=createServer(async(req,res)=>{
    let body=''; for await(const chunk of req) body+=chunk;
    requests.push([req.method,req.url,req.headers['x-api-key'],JSON.parse(body)]);
    res.writeHead(status,{'content-type':'application/json',location:'/leak'}).end(JSON.stringify(response));
  });
  await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve)); t.after(()=>receiver.close());
  const origin='http://127.0.0.1:'+receiver.address().port;
  process.env.MERCHANT_TEST_LOOPBACK='true';process.env.MERCHANT_NATIVE_ORIGIN=origin;
  const customer=session=>({origin,apiKey:'synthetic',projectId:'demo',externalId:session.user.id});
  const fact={...customer({id:'login-1',user:{id:'one'}}),eventKey:'first',handle:'cookie'};
  process.env.MERCHANT_PARTNER_ORIGIN=origin;
  await assert.rejects(recordSignup(fact),/configuration/);
  delete process.env.MERCHANT_PARTNER_ORIGIN;
  delete process.env.MERCHANT_TEST_LOOPBACK;
  await assert.rejects(recordSignup(fact),/configuration/);
  process.env.MERCHANT_TEST_LOOPBACK='true';
  assert.equal(requests.length,0);
  assert.deepEqual(await recordSignup(fact),{eventId:'evt-1'});
  await recordSignup(fact);
  const participant={kind:'individual',externalId:'one'};
  assert.deepEqual(requests[0],['POST','/v1/track/events','synthetic',{projectId:'demo',participant,actor:participant,type:'signup',sourceEventId:'first',identify:{handle:'cookie'}}]);
  assert.deepEqual(requests[1],requests[0]);
  const purchase={resourceType:'invoice',externalResourceId:'invoice-1',paidAt:'2026-01-02T03:04:05.000Z',currency:'USD',currencyExponent:2,
    paidAmountMinor:'600',taxMinor:'100',commissionableAmountMinor:'500'};
  response.eventId='evt-2';
  assert.deepEqual(await recordPurchase({...customer({id:'login-2',user:{id:'one'}}),purchase}),{eventId:'evt-2'});
  assert.deepEqual(requests[2][3],{type:'purchase',projectId:'demo',participant,actor:participant,purchase});
  response={success:true,eventId:'evt-1'};
  await assert.rejects(recordSignup(fact),/receipt/);
  response.participantId=' ';await assert.rejects(recordSignup(fact),/receipt/);
  delete response.participantId;
  await assert.rejects(recordSignup({...fact,origin:origin+'/other'}));
  delete process.env.MERCHANT_NATIVE_ORIGIN;process.env.MERCHANT_DIRECT_ORIGIN=origin;
  const classic={origin,apiKey:'sample',productId:'old',userId:'legacy',refcode:'abc'};
  await recordClassicSignup(classic);
  assert.equal(requests.at(-1)[1],'/v1/track/signup');
  assert.deepEqual(requests.at(-1)[3].payload,{userId:'legacy',refcode:'abc'});
  await recordClassicSignup({...classic,programId:'spring'});
  assert.equal(requests.at(-1)[3].programId,'spring');
  await assert.rejects(recordClassicSignup({...classic,programId:' '}),/Invalid classic signup/);
  status=307;await assert.rejects(recordClassicSignup(classic));
  status=200;response.success=false;await assert.rejects(recordClassicSignup(classic));
  response={success:true};await assert.rejects(recordClassicSignup(classic));
  assert.equal(requests.length,10);
  const {landingAlias}=await import('../examples/merchant.mjs');
  delete process.env.MERCHANT_DIRECT_ORIGIN;
  process.env.MERCHANT_PARTNER_ORIGIN=origin;
  t.after(()=>{delete process.env.MERCHANT_PARTNER_ORIGIN; delete process.env.MERCHANT_TEST_LOOPBACK;});
  const config={origin,apiKey:'store',programId:'shop'};
  assert.equal(await landingAlias(null,'abc'),null);
  assert.equal(requests.length,10);
  response={participantId:'hidden',email:'private@example.test',displayName:'Alias'};
  assert.equal(await landingAlias(config,'abc'),'Alias');
  response.displayName="John O'Brien & Co.";
  const {escape}=await import('../lib/io.mjs');
  assert.equal(escape(await landingAlias(config,'abc')),'John O&#39;Brien &amp; Co.');
  assert.deepEqual(requests.at(-1),['POST','/tracking/v1/landing-context','store',{programId:'shop',code:'abc'}]);
  delete response.displayName;
  assert.equal(await landingAlias(config,'abc'),null);
  status=307;
  await assert.rejects(landingAlias(config,'abc'));
  assert.equal(requests.at(-1)[1],'/tracking/v1/landing-context');
});
