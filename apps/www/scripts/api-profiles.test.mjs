import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { isolated, run } from './test-utils.mjs';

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
    const operations=paths.map(key=>key+' '+(key.endsWith('/init')?'public':auth));
    const spec={openapi:'3.1.0',info:{version:'1.0'},servers:[{url:server}],paths:{},components:{securitySchemes:{[auth]:{type:'apiKey',in:'header',name:'X-Api-Key'}}}};
    for (const op of operations) {
      const [method,path,scheme]=op.split(' ');
      spec.paths[path]={[method.toLowerCase()]:{security:scheme==='public'?[]:[{[scheme]:[]}],responses:{'200':{description:'OK'}}}};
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
  const path=root+'/classic-openapi.yaml';
  const source=readFileSync(path,'utf8');
  for(const changed of [source+' ',source.replace('signup','signup2'),source.replace('"get"','"post"'),source.replace('"ApiKey":[]','"Other":[]'),source.replace('3.1.0','3.2.0'),source.replace('"version":"1.0"','"version":"2.0"'),source.replace('"description":"OK"','"$ref":"../other"'),source.replace('"/v1/','"/tracking/v1/')]){
    writeFileSync(path,changed);
    if(changed!==source+' ') {manifest.direct.sha256=digest(changed);approve()}
    assert.notEqual(run(root,'build',env).status,0);
  }
});

test('merchant sends a server fact to exactly one origin with no query keys, redirect or false receipt',async t=>{
  const {recordSignup,recordClassicSignup}=await import('../examples/merchant.mjs');
  const requests=[];
  let response={success:true,eventId:'evt-1'},status=200;
  const receiver=createServer(async(req,res)=>{
    let body=''; for await(const chunk of req) body+=chunk;
    requests.push([req.method,req.url,req.headers['x-api-key'],JSON.parse(body)]);
    res.writeHead(status,{'content-type':'application/json',location:'/leak'}).end(JSON.stringify(response));
  });
  await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve)); t.after(()=>receiver.close());
  const origin='http://127.0.0.1:'+receiver.address().port;
  process.env.MERCHANT_TEST_LOOPBACK='true';process.env.MERCHANT_NATIVE_ORIGIN=origin;
  const fact={origin,apiKey:'synthetic',projectId:'demo',externalId:'one',eventKey:'first',handle:'cookie'};
  assert.deepEqual(await recordSignup(fact),{eventId:'evt-1'});
  await recordSignup(fact);
  const participant={kind:'individual',externalId:'one'};
  assert.deepEqual(requests[0],['POST','/v1/track/events','synthetic',{projectId:'demo',participant,actor:participant,type:'signup',sourceEventId:'first',identify:{handle:'cookie'}}]);
  assert.deepEqual(requests[1],requests[0]);
  await assert.rejects(recordSignup({...fact,origin:origin+'/other'}));
  delete process.env.MERCHANT_NATIVE_ORIGIN;process.env.MERCHANT_DIRECT_ORIGIN=origin;
  const classic={origin,apiKey:'sample',productId:'old',userId:'legacy',refcode:'abc'};
  await recordClassicSignup(classic);
  assert.equal(requests[2][1],'/v1/track/signup');
  assert.deepEqual(requests[2][3].payload,{userId:'legacy',refcode:'abc'});
  status=307;await assert.rejects(recordClassicSignup(classic));
  status=200;response.success=false;await assert.rejects(recordClassicSignup(classic));
  response={success:true};await assert.rejects(recordClassicSignup(classic));
  assert.equal(requests.length,6);
});
