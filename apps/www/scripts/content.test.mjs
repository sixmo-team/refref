import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, realpathSync, readdirSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isolated, run } from './test-utils.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');

test('importSnapshot, preserveLastGood: paginate both prefixes, verify bytes and rendered links before switching',async t=>{
  const root=isolated(t),file=root+'/manifest.json';
  const article=(title,date,priority)=>Buffer.from(`---
title: ${title}
description: Rewards & renewals
author: Test writer
image: /blog/test.png
priority: ${priority}
${date?'date: '+date+'\n':''}---
## SnapshotMarker
[Glossary](/docs/platform/glossary#referee)
`);
  const files={'posts/top.mdx':article('Приоритет','2024-02-29',10),'posts/new.mdx':article('Новая','2026-09-10',0),'posts/2023-10-10-old.mdx':article('Архив','',0),'media/test.png':readFileSync(root+'/public/refref-icon.png')};
  const calls=[];
  let failure='';
  const s3=createServer((req,res)=>{
    calls.push(req.url);
    const {pathname,searchParams:q}=new URL(req.url,'http://127.0.0.1');
    if(q.has('list-type')){
      const page=q.has('continuation-token');
      const keys=Object.keys(files).filter(k=>k.startsWith(q.get('prefix')));
      if (page && failure==='page') return res.writeHead(503).end();
      if (failure==='extra') keys.push('posts/extra.mdx');
      if (failure==='duplicate') keys.push(keys[0]);
      const next=!page && keys.length>1;
      const token='<NextContinuationToken>two&amp;part=1</NextContinuationToken>';
      res.end(`<ListBucketResult><IsTruncated>${next}</IsTruncated>${(page?keys.slice(1):keys.slice(0,1)).map(k=>'<Contents><Key>'+k+'</Key><Size>'+(files[k]?.length||1)+'</Size></Contents>').join('')}${next?token.repeat(failure==='tokens'?2:1):''}</ListBucketResult>`);
    }else if(failure==='body')res.writeHead(500).end();
    else if(failure==='redirect')res.writeHead(307,{location:'/leak'}).end();
    else res.end(files[pathname.slice('/bucket/'.length)]);
  });
  await new Promise(resolve=>s3.listen(0,'127.0.0.1',resolve));t.after(()=>s3.close());
  const endpoint='http://127.0.0.1:'+s3.address().port;
  const env={BLOG_PREFIX:'posts/',BLOG_IMAGES_PREFIX:'media/',BLOG_ENDPOINT:endpoint,SITE_TEST_LOOPBACK:'true'};
  const objects=()=>Object.entries(files).map(([key,data])=>({key,bytes:data.length,sha256:hash(data)}));
  const approve=(rows=objects(),origin=endpoint)=>{
    const manifest=JSON.stringify({endpoint:origin,bucket:'bucket',region:'local',objects:rows});
    writeFileSync(file,manifest);env.BLOG_MANIFEST_SHA256=hash(manifest);
  };
  const execute=(command='refresh-content',...flags)=>promisify(execFile)(process.execPath,['scripts/'+command+'.mjs','--manifest',file,...flags],{cwd:root,env,timeout:6000});
  approve();
  assert.match((await execute('fetch-content','--dry-run')).stdout,/posts\/top.mdx/);
  for(const key of ['posts/../top.mdx','posts/nested/top.mdx','posts/top.md','media/image.svg']){approve([{...objects()[0],key}]);await assert.rejects(execute())}
  approve([objects()[0],objects()[0]]);await assert.rejects(execute());
  approve(objects(),'http://127.0.0.1:99');await assert.rejects(execute());
  approve();env.BLOG_MANIFEST_SHA256='0'.repeat(64);await assert.rejects(execute());
  mkdirSync(root+'/local');symlinkSync(root+'/public',root+'/local/posts');
  writeFileSync(root+'/public/top.mdx',files['posts/top.mdx']);
  approve([objects()[0]]);
  await assert.rejects(execute('refresh-content','--source',root+'/local'));
  assert.deepEqual(calls,[]);
  approve();await execute();
  const active=realpathSync(root+'/out');
  const post=active+'/../content/blogs/top.mdx';
  const original=readFileSync(post);
  writeFileSync(post,'changed');
  assert.notEqual(run(root,'build',env).status,0);
  writeFileSync(post,original);
  assert.notEqual(run(root,'build').status,0);
  const oldExport=readFileSync(active+'/blog/index.html');
  writeFileSync(active+'/blog/index.html','unreviewed');
  const rollback=active.slice(root.length+1,-4);
  assert.notEqual(run(root,'build',env,'--activate',rollback).status,0);
  writeFileSync(active+'/blog/index.html',oldExport);
  assert.equal(run(root,'build',env,'--activate',rollback).status,0);
  const read=path=>readFileSync(root+'/out/'+path,'utf8');
  const blog=read('blog/index.html');
  assert.ok(blog.indexOf('Приоритет')>=0 && blog.indexOf('Приоритет')<blog.indexOf('Новая') && blog.indexOf('Новая')<blog.indexOf('Архив'));
  assert.match(read('blog/2023-10-10-old/index.html'),/2023-10-10/);
  assert.doesNotMatch(read('api/search'),/SnapshotMarker/);
  assert.ok(calls.some(url=>new URL(url,endpoint).searchParams.get('continuation-token')==='two&part=1'));
  const detail=read('blog/top/index.html');
  for(const html of [blog,detail])
    assert.match(html,/<article>[^]*<p>Rewards &amp; renewals<\/p>[^]*<\/article>/);
  assert.match(blog,/<a href="\/blog\/top"><img [^>]+src="\/blog\/test\.png"[^>]*><\/a>/);
  assert.match(detail,/property="og:type" content="article"/);
  assert.match(detail,/property="og:description" content="Rewards &amp; renewals"/);
  assert.match(detail,/name="twitter:image" content="\/blog\/test\.png"/);
  for(failure of ['page','body','redirect','extra','duplicate','tokens'])await assert.rejects(execute());
  assert.ok(!calls.includes('/leak'));
  failure='';
  const bad=objects();bad[0].sha256='0'.repeat(64);approve(bad);await assert.rejects(execute());
  const wrong=objects();wrong[0].bytes++;approve(wrong);await assert.rejects(execute());
  for(const invalid of ['2026-02-29','#missing','#referee#missing','<script>alert(1)</script>','{process.env.SECRET}']) {
    files['posts/top.mdx']=Buffer.from(article('Title','2024-02-29',1).toString().replace(invalid[0]==='#'?'#referee':invalid.startsWith('2026')?'2024-02-29':'SnapshotMarker',invalid));
    approve();await assert.rejects(execute());
  }
  for(const mutation of [
    body=>body.replace('## SnapshotMarker','## Main'),
    body=>body.replace('## SnapshotMarker','## SnapshotMarker\n[Back](#)'),
    body=>body.replace('author: Test writer','author: ""\nauthor: Test writer'),
    body=>body.replace('image: /blog/test.png','image: /blog/absent.png'),
  ]){
    files['posts/top.mdx']=Buffer.from(mutation(original.toString()));
    approve();await assert.rejects(execute());
  }
  assert.equal(realpathSync(root+'/out'),active);assert.equal(read('blog/index.html'),blog);
  for(const k of Object.keys(files))delete files[k];approve();
  await execute('fetch-content');
  assert.equal(realpathSync(root+'/out'),active);
  await execute();
  assert.match(read('blog/index.html'),/No articles/);assert.ok(existsSync(active));
  mkdirSync(root+'/.releases/foreign');symlinkSync(root+'/.releases/foreign',root+'/.releases/release-abcdef');
  assert.equal(run(root,'cleanup-content',{},'--dry-run').status,0);assert.ok(existsSync(active));
  const inactive=readdirSync(root+'/.releases').map(name=>root+'/.releases/'+name+'/out').find(path=>existsSync(path) && path!==active && path!==realpathSync(root+'/out'));
  writeFileSync(inactive+'/author.txt','Local notes');
  assert.equal(run(root,'cleanup-content').status,0);assert.ok(!existsSync(active));assert.ok(existsSync(root+'/out'));
  assert.ok(readdirSync(root+'/.releases').includes('foreign'));assert.ok(existsSync(root+'/public/refref-icon.png'));
  assert.equal(readFileSync(inactive+'/author.txt','utf8'),'Local notes');
});
