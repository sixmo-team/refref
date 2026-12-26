import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isolated, run } from './test-utils.mjs';

for (const origin of ['', 'https://manual.test:4443']) {
  test('operatorIndex: offline navigation, deep links, metadata and docs-only search ' + origin, async t => {
    const root = isolated(t);
    const result = run(root, 'build', { NEXT_PUBLIC_APP_URL: origin });
    assert.equal(result.status, 0, result.stderr);
    const read = path => readFileSync(root+'/out/'+path, 'utf8');
    const pages = readdirSync(root+'/out', {recursive:true}).filter(x => x.endsWith('/index.html') || x === 'index.html')
      .map(x => '/'+x.replace(/\/?index.html$/, '')).filter(x=>x!=='/docs');
    const urls = Array.from(read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g), m=>m[1]);
    assert.deepEqual(urls.sort(),origin ? pages.map(p=>origin+p).sort() : []);
    assert.ok(read('robots.txt').includes(origin ? 'Sitemap: '+origin+'/sitemap.xml' : 'Disallow: /'));
    for (const route of pages) {
      const html = read(route+'/index.html');
      assert.equal(html.includes('rel="canonical"'), Boolean(origin));
      if (origin) assert.ok(html.includes('href="'+origin+route+'"'));
      assert.doesNotMatch(html, /(?:src|href|action)="(?:https?:)?\/\/(?!manual\.test:4443)/i);
      assert.doesNotMatch(html, /<form|type="email"|<iframe|onload=/i);
      for(const to of ['/blog','/contact','/docs','/changelog','/github','/community','/privacy']) assert.ok(html.includes('href="'+to+'"'),route+' missing '+to);
    }
    const index = JSON.parse(read('api/search'));
    assert.ok(index.some(x=>x.url==='/docs/platform/glossary#referee'));
    assert.ok(index.some(x=>x.url==='/docs/platform/self-hosting#restore-a-backup'));
    assert.ok(index.every(x=>x.url.startsWith('/docs/')));
    assert.equal(new Set(index.map(x=>x.url.split('#')[0]).filter(x=>x.startsWith('/docs/platform'))).size,28);
    assert.equal(readFileSync(root+'/out/opengraph-image.png').readUInt32BE(),0x89504e47);
    const { serve } = await import('./serve.mjs');
    const server = await serve(root, 0); t.after(()=>server.close());
    const base = 'http://127.0.0.1:'+server.address().port;
    for (const route of [...pages,'/docs','/api/search']) assert.equal((await fetch(base+route)).status,200,route);
    for (const route of ['/docs/platform/not-a-topic','/blog/fake','/LICENSE.env','/..%2fpackage.json']) assert.equal((await fetch(base+route)).status,404,route);
  });
}

test('static search prioritizes exact headings and never returns articles or empty queries', async t=>{
  const root=isolated(t);
  const built=run(root,'build',{SITE_COMMUNITY_URL:'https://discuss.test/join',SITE_REPOSITORY_URL:'https://source.test/project'});
  assert.equal(built.status,0,built.stderr);
  const read=path=>readFileSync(root+'/out/'+path,'utf8');
  assert.match(read('community/index.html'),/rel="external noreferrer noopener" href="https:\/\/discuss.test\/join"/);
  assert.doesNotMatch(read('index.html'),/discuss\.test|source\.test/);
  const {searchDocs}=await import('../public/search.mjs');
  const index=JSON.parse(read('api/search'));
  assert.equal(searchDocs(index,'   REFEREE ')[0].url,'/docs/platform/glossary#referee');
  assert.equal(searchDocs(index,'restore a backup')[0].url,'/docs/platform/self-hosting#restore-a-backup');
  assert.deepEqual(searchDocs(index,''),[]);
  assert.deepEqual(searchDocs(index,'unknown-needle'),[]);
});

test('link lint rejects broken anchors and bad publication settings', t=>{
  const root=isolated(t);
  for(const env of [{NEXT_PUBLIC_APP_URL:'http://evil.test'}, {SITE_COMMUNITY_URL:'https://owner:pass@example.test/'}, {SITE_REPOSITORY_URL:'javascript:void(0)'}, {SITE_PUBLISH:'true'}]) assert.notEqual(run(root,'build',env).status,0);
  for(const origin of ['http://app.test','https://user@app.test','https://app.test/repo','https://app.test:0','https://app.test?x'])
    assert.notEqual(run(root,'build',{REFREF_SOURCE_APP_ORIGIN:origin}).status,0);
  writeFileSync(root+'/content/docs/platform/index.mdx','\n[Broken](/docs/platform#missing)\n',{flag:'a'});
  assert.notEqual(run(root,'build').status,0);
});
