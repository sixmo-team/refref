import { test as base, expect } from '@playwright/test';
import { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formReceiver } from '../fixtures/form-receiver';

const source = fileURLToPath(new URL('../../../www/', import.meta.url));
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
type Receiver = Awaited<ReturnType<typeof formReceiver>>;
 type Site = { origin: string; dir: string; receiver: Receiver; build(contact?: boolean, subscribe?: boolean, sourceOrigin?: string): void };
const test = base.extend<{ site: Site }>({
  site: async ({ context }, use) => {
    const dir = mkdtempSync(join(source, '.test-'));
    const receiver = await formReceiver();
    const { serve } = await import(new URL('../../../www/scripts/serve.mjs', import.meta.url).href);
    const server = await serve(dir, 0);
    const origin = 'http://127.0.0.1:' + server.address().port;
    receiver.config.origin = origin;
    const outside: string[] = [];
    await context.route('**/*', route => {
      const target = new URL(route.request().url());
      if ([origin, receiver.url].includes(target.origin)) return route.continue();
      outside.push(target.origin); return route.abort();
    });
     const build = (contact = false, subscribe = false, sourceOrigin?: string) => {
      const env: Record<string, string> = { SITE_TEST_LOOPBACK: 'true', SITE_RECIPIENT: 'Test receiver', SITE_PRIVACY_NOTICE: 'Deleted after test. Withdraw by contacting the test operator.' };
      if (sourceOrigin) env.REFREF_SOURCE_APP_ORIGIN = sourceOrigin;
      if (contact) env.SITE_CONTACT_URL = env.SITE_CONTACT_APPROVED = receiver.url + '/contact';
      if (subscribe) env.SITE_SUBSCRIBE_URL = env.SITE_SUBSCRIBE_APPROVED = receiver.url + '/subscribe';
      if (process.env.SITE_SPECS_DIR && process.env.SITE_PROFILES_SHA256) {
        env.SITE_SPECS_DIR = process.env.SITE_SPECS_DIR; env.SITE_PROFILES_SHA256 = process.env.SITE_PROFILES_SHA256;
      }
      const built = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, env, timeout: 10000 });
      expect(built.status, built.stderr.toString()).toBe(0);
    };
    try {
      for (const file of ['scripts','lib','content/docs','public','examples','LICENSE']) cpSync(join(source,file),join(dir,file),{recursive:true});
      build();
      await use({ origin, dir, receiver, build });
      expect(outside).toEqual([]);
    } finally { server.close(); server.closeAllConnections(); receiver.close(); rmSync(dir,{recursive:true,force:true}); }
  },
});
test.use({ trace:'off', video:'off', screenshot:'off', serviceWorkers:'block' });

test('offlineWalk', async ({ site, page }) => {
  await page.setViewportSize({width:375,height:780});
  for(const colorScheme of ['light','dark'] as const){
    await page.emulateMedia({colorScheme});
    await page.goto(site.origin);
    await page.keyboard.press('Tab'); await expect(page.getByText('Skip to content')).toBeFocused();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    for(const label of ['Blog','Contact','Changelog','Community','Source code and licenses']){
      await page.getByRole('navigation',{name:'Main'}).getByText(label,{exact:true}).click();
      await expect(page.getByRole('heading',{name:label,exact:true})).toBeVisible();
      if(label==='Changelog') {
        await expect(page.getByText(/22 October 2026.*Not activated/)).toBeVisible();
        await expect(page.getByText(/28 April 2025.*Announcement/)).toBeVisible();
      }
      await page.getByRole('navigation',{name:'Footer'}).getByText('Home',{exact:true}).click();
    }
  }
});

test('sourceOffer: link to the approved Console without contacting it on page load', async ({site,page})=>{
  const source = page.getByRole('link',{name:'Corresponding source',exact:true});
  await page.goto(site.origin+'/github');
  await expect(source).toHaveCount(0);
  site.build(false,false,'https://app.example.test:4310');
  for(const path of ['/','/github','/docs/platform']){
    await page.goto(site.origin+path);
    await expect(source).toBeVisible();
    await expect(source).toHaveAttribute('href','https://app.example.test:4310/source/');
  }
});
test('platformRoutes',async ({site,page})=>{
  await page.goto(site.origin);
  await page.getByRole('navigation',{name:'Main'}).getByText('Docs').click();
  await expect(page).toHaveURL(site.origin+'/docs/platform');
  const list=page.getByRole('navigation',{name:'Guide list'}).getByRole('link');
  const titles=await list.allTextContents();
  for (const [i,title] of titles.entries()) {
    await list.nth(i).click();await page.reload();
    await expect(page.getByRole('heading',{name:title,exact:true}).first()).toBeVisible();
    const toc=page.getByRole('navigation',{name:'On this page'}).getByRole('link');
    for (const link of await toc.all()) {
      await link.click();await expect(page.locator(new URL(page.url()).hash)).toBeVisible();
    }
  }
  expect((await page.request.get(site.origin+'/docs/platform/not-a-topic')).status()).toBe(404);
});

test('docsSearch',async ({site,page})=>{
  await page.goto(site.origin+'/docs/platform');const input=page.getByRole('searchbox');
  for(const title of ['Referee','Restore a backup']){
    await input.fill(title);await page.locator('#results').getByText(title,{exact:true}).first().click();
    await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
  }
  await input.fill('unknown-needle');await expect(page.getByText('No results')).toBeVisible();
});

test('sampleCards',async ({site,page,context})=>{
  await context.grantPermissions(['clipboard-write','clipboard-read'],{origin:site.origin});
  await page.goto(site.origin);
  for(const name of ['Refer & Earn','Milestones','Give 20% Off']){
    const button=page.getByRole('button',{name,exact:true});await button.focus();await button.press('Enter');
    await expect(page.getByText('Example · '+name)).toBeVisible();
    if(name!=='Milestones'){
      await page.getByText('Copy referral link').filter({visible:true}).click();
      await expect(page.getByText('Copied',{exact:true}).filter({visible:true})).toBeVisible();
      expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(await page.getByRole('textbox').inputValue());
    }
  }
  // A user gesture can still authorize a clipboard write without a standing grant.
  await context.clearPermissions();
  await page.route(site.origin+'/',async route=>{
    const response=await route.fetch({maxRedirects:0});
    await route.fulfill({response,headers:{...response.headers(),'permissions-policy':'clipboard-write=()'}});
  });
  await page.reload();
  await page.getByRole('button',{name:'Give 20% Off'}).click();
  await page.getByRole('button',{name:'Copy referral link'}).click();
  await expect(page.getByText(/manually/)).toBeVisible();await expect(page.getByRole('textbox')).toBeFocused();
});

test('providerBoundary',async ({site,page})=>{
  await page.goto(site.origin);
  await expect(page.getByText(/not built-in payment connections/)).toBeVisible();
  await expect(page.getByText(/examples, not RefRef plans/)).toBeVisible();
  await page.getByText('Are payouts automatic?').click();
  await expect(page.getByText(/Separate an earned reward from an actual payment/)).toBeVisible();
  for(const name of ['Stripe','Chargebee','LemonSqueezy','Paddle','PayPal','Tango']){
    await page.getByRole('link',{name,exact:true}).click();
    await page.locator('article p').getByRole('link',{name:/server contract|manual fulfillment/}).click();
    await expect(page).toHaveURL(/\/docs\/(api|platform\/rewards#manual-fulfillment)$/);
    await page.goto(site.origin);
  }
});

test('apiProfiles',async ({site,page})=>{
  const dir=process.env.SITE_SPECS_DIR;
  const manifest=dir && process.env.SITE_PROFILES_SHA256 ? JSON.parse(readFileSync(join(dir,'profiles.json'),'utf8')) : null;
  for(const profile of ['native','direct','partner']){
    await page.goto(site.origin+'/docs/api/'+profile);
    if(!manifest){await expect(page.getByText(/No reviewed contract/)).toBeVisible();continue}
    const links=page.locator('[data-operation]');
    const operations=await links.evaluateAll(nodes=>nodes.map(node=>node.getAttribute('data-operation')).sort());
    expect(operations).toEqual(manifest[profile].operations.sort());
    const probe = process.env['SITE_TEST_' + profile.toUpperCase() + '_ORIGIN'];
    if (probe) {
      // Only a separately selected local test gateway. Never follow a redirect or forward a cookie.
      const target = new URL(probe);
      expect(target.origin).toBe(probe);
      expect(target.hostname).toBe('127.0.0.1');
      expect(target.port).not.toBe('');
      expect(['http:', 'https:']).toContain(target.protocol);
      const response = await fetch(probe + (profile === 'partner' ? '/tracking/openapi' : '/openapi'), {
        credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      expect(response.status).toBe(200);
      expect(sha(Buffer.from(await response.arrayBuffer()))).toBe(manifest[profile].sha256);
    }
    for(const link of await links.all()){
      const target=await link.getAttribute('href');
      expect((await page.request.get(site.origin+target)).status()).toBe(200);
    }
  }
  for(const slug of ['get-programs','get-program-by-id','get-participants','get-participant-by-id']){
    await page.goto(site.origin+'/docs/api/'+slug);await page.getByRole('link',{name:'native API',exact:true}).last().click();
    await expect(page).toHaveURL(site.origin+'/docs/api/native');
  }
});

test('blogSnapshot',async ({site,page})=>{
  await page.goto(site.origin+'/blog');await expect(page.getByText(/No articles/)).toBeVisible();
  const objects=[];const endpoint=site.receiver.url;
  for(const folder of ['posts','media'])mkdirSync(join(site.dir,folder));
  const picture=readFileSync(join(site.dir,'public/refref-icon.png'));
  writeFileSync(join(site.dir,'media/image.png'),picture);objects.push({key:'media/image.png',bytes:picture.length,sha256:sha(picture)});
  for(const [name,title,priority,date] of [['top','Приоритет',5,'2024-06-05'],['new','Новая',0,'2026-03-03'],['2023-02-02-old','Архив',0,'']]){
    const key='posts/'+name+'.mdx';
    const article='---\ntitle: '+title+'\nauthor: Test author\npriority: '+priority+'\nimage: /blog/image.png\n'+(date?'date: '+date+'\n':'')+'---\n## BlogOnlyTerm\nSample text';
    writeFileSync(join(site.dir,key),article);objects.push({key,bytes:Buffer.byteLength(article),sha256:sha(article)});
  }
  const manifest=JSON.stringify({endpoint,bucket:'bucket',region:'local',objects});writeFileSync(join(site.dir,'manifest.json'),manifest);
  const built=spawnSync(process.execPath,['scripts/refresh-content.mjs','--manifest','manifest.json','--source','.'],{cwd:site.dir,env:{SITE_TEST_LOOPBACK:'true',BLOG_PREFIX:'posts/',BLOG_IMAGES_PREFIX:'media/',BLOG_ENDPOINT:endpoint,BLOG_MANIFEST_SHA256:sha(manifest)},timeout:8000});
  expect(built.status,built.stderr.toString()).toBe(0);
  await page.reload();expect(await page.locator('article h2').allTextContents()).toEqual(['Приоритет','Новая','Архив']);
  await page.getByText('Архив').click();await expect(page.getByText(/2023-02-02/)).toBeVisible();
  await expect.poll(()=>page.locator('article img').evaluate(image=>(image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await page.getByRole('navigation',{name:'On this page'}).getByRole('link',{name:'BlogOnlyTerm'}).click();
  await expect(page.locator(new URL(page.url()).hash)).toHaveText('BlogOnlyTerm');
  await page.getByText('Back to blog').click();
  await expect(page).toHaveURL(site.origin+'/blog');
  await page.goto(site.origin+'/docs/platform');
  await page.getByRole('searchbox').fill('BlogOnlyTerm');await expect(page.getByText('No results')).toBeVisible();
});

test('contactReceipt',async ({site,page,browser})=>{
  const {receiver}=site;
  const urls:string[]=[];page.on('request',req=>urls.push(req.url()));page.on('console',msg=>urls.push(msg.text()));
  const url=site.origin+'/contact?submission=true&form_type=subscribe';
  await page.goto(url);await expect(page.locator('form')).toHaveCount(0);await expect(page.getByText('Request accepted')).toHaveCount(0);
  site.build(true,false);
  const offline=await browser.newContext({javaScriptEnabled:false,serviceWorkers:'block'});
  try {const inert=await offline.newPage();await inert.goto(url);await inert.keyboard.press('Enter');await expect(inert.locator('input,form')).toHaveCount(0);}finally{await offline.close()}
  await page.reload();const form=page.locator('main form');
  await expect(page.locator('footer form')).toHaveCount(0);
  await form.getByLabel('First name').fill('Local');await form.getByLabel('Last name').fill('Test');
  await form.getByLabel('Email').fill('private@example.test');await form.getByLabel('Message').fill('synthetic');
  const send=form.getByRole('button');await send.click();expect(receiver.requests).toEqual([]);
  await form.getByRole('checkbox').check();
  for(const fault of ['cors','400','503','redirect','invalid','timeout']){
    receiver.config.fault=fault;await send.click();
    await expect(form.getByRole('status')).toContainText('No confirmation',{timeout:8000});
    await expect(form.getByLabel('Message')).toHaveValue('synthetic');expect(receiver.saved).toEqual([]);
  }
  receiver.config.fault='';await send.focus();await page.keyboard.press('Enter');await page.keyboard.press('Enter');
  await expect(form.getByRole('status')).toHaveText('Request accepted');
  expect(receiver.saved).toEqual([{form_name:'contact_form',firstname:'Local',lastname:'Test',email:'private@example.test',message:'synthetic',terms:true}]);
  expect(receiver.requests.some(path=>path.includes('/leak'))).toBe(false);
  expect([...urls,...receiver.requests].join(' ')).not.toMatch(/private(?:@|%40)example\.test/i);
});

test('subscriptionSources',async ({site,page})=>{
  site.build(false,true);await page.goto(site.origin+'/contact');await expect(page.locator('main form')).toHaveCount(0);
  const urls:string[]=[];
  page.on('request',request=>urls.push(request.url()));
  for(const [i,name] of ['blog','footer','changelog'].entries()){
    if(i===2)site.build(true,true);
    await page.goto(site.origin+'/'+(name==='footer'?'contact':name)+'?submission=true&form_type=subscribe');
    const box=page.locator('[data-name="'+name+'_subscription"]');
    await box.getByLabel('Email').fill('private@example.test');await box.getByRole('checkbox').check();await box.getByRole('button').click();
    await expect(box.getByRole('status')).toHaveText('Request accepted');
    await expect(page.getByText('Request accepted')).toHaveCount(1);
    expect(site.receiver.saved).toHaveLength(i+1);
    expect(site.receiver.saved[i]).toEqual({form_name:name+'_subscription',email:'private@example.test',terms:true});
    expect([...urls,...site.receiver.requests].join(' ')).not.toMatch(/private(?:@|%40)example\.test/i);
  }
});

test('home examples never submit events or copy on selection',async ({site,page,context})=>{
  const submissions:string[]=[];
  page.on('request',request=>{
    if(request.method()!=='GET'||new URL(request.url()).pathname.startsWith('/api/')) submissions.push(request.url());
  });
  await context.grantPermissions(['clipboard-write','clipboard-read'],{origin:site.origin});
  await page.goto(site.origin);
  await expect.poll(()=>page.getByRole('img',{name:'RefRef'}).evaluate(el=>(el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await page.evaluate(()=>navigator.clipboard.writeText('unchanged'));
  for(const name of ['Milestones','Give 20% Off','Refer & Earn']){
    await page.getByRole('button',{name,exact:true}).click();
    expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe('unchanged');
  }
  await page.getByText('Copy referral link').filter({visible:true}).click();
  await expect(page.getByText('Copied',{exact:true}).filter({visible:true})).toBeVisible();
  expect(submissions).toEqual([]);
});

test('docsSearch: a query typed before the module arrives is not lost', async ({site, page}) => {
  let resume!: () => void;
  const ready = new Promise<void>(resolve => { resume = resolve; });
  await page.route(site.origin + '/site.mjs', async route => { await ready; await route.continue(); });
  await page.goto(site.origin + '/docs/platform', { waitUntil: 'commit' });
  try { await page.getByRole('searchbox').fill('Restore a backup'); }
  finally { resume(); }
  await expect(page.locator('#results').getByText('Restore a backup', { exact: true }).first()).toBeVisible();
});
