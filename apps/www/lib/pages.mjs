import { check, endpoint, escape, text } from './io.mjs';
import { guides } from './source.mjs';
import { apiPages } from '../scripts/generate-docs.mjs';

function settings(env) {
  const origin=env.NEXT_PUBLIC_APP_URL || '';
  if(origin)check(endpoint(origin).origin===origin,'Expected a bare site origin');
  const source=env.REFREF_SOURCE_APP_ORIGIN;
  if(source){
    const url=endpoint(source);
    check(url.origin===source && source!==origin,'Expected a separate bare HTTPS Console origin');
  }
  check(!env.SITE_PUBLISH || env.SITE_PUBLISH==='false','Distribution needs separate release approval');
  const external=new Map();
  for(const [route,value] of [['/github',env.SITE_REPOSITORY_URL],['/community',env.SITE_COMMUNITY_URL]])if(value)external.set(route,endpoint(value).href);
  const receivers={};
  for(const key of Object.keys(env)){
    if(/^SITE_(CONTACT|SUBSCRIBE|PRIVACY|RECIPIENT)/i.test(key))
      check(/^SITE_((CONTACT|SUBSCRIBE)_(URL|APPROVED)|PRIVACY_NOTICE|RECIPIENT)$/.test(key),'Unknown form setting');
  }
  for(const key of ['CONTACT','SUBSCRIBE']){
    const value=env['SITE_'+key+'_URL'];
    if(!value)continue;
    check(value===env['SITE_'+key+'_APPROVED'] && env.SITE_RECIPIENT?.trim() && env.SITE_PRIVACY_NOTICE?.trim(),'Missing approval or local privacy notice');
    const url=endpoint(value,!origin && env.SITE_TEST_LOOPBACK==='true');
    receivers[key]=url.href;
  }
  return {origin,external,receivers,sourceURL:source?source+'/source/':undefined};
}
const menu='<a href="/">Home</a><a href="/docs">Docs</a><a href="/blog">Blog</a><a href="/changelog">Changelog</a><a href="/contact">Contact</a><a href="/community">Community</a><a href="/github">Source code and licenses</a>';
const search='<label class="search">Search documentation<input type="search" autocomplete="off" placeholder="Try Referee"></label><div id="results" role="status" aria-live="polite"></div>';
const topics=[['b2b-saas','B2B SaaS'],['b2c-subscription','Subscriptions'],['financial','Finance'],['ecommerce','Ecommerce'],['education','Education'],['newsletter','Newsletters']];
const payments=[['stripe','Stripe'],['chargebee','Chargebee'],['lemonsqueezy','LemonSqueezy'],['paddle','Paddle'],['paypal','PayPal'],['tango','Tango']];
const links=items=>items.map(([path,label])=>`<a href="/docs/platform/${path}">${label}</a>`).join('');
const examples=[['Refer & Earn','Get $50','For a successful referral after approval.','https://shop.test/r/alice'],['Milestones','3 referrals','A merchant can review progress and issue a reward.'],['Give 20% Off','20% off','For a new membership at a participating checkout.','https://club.test/r/jo']];
const home=`<div class="hero"><div><h1>Open Source Referral Management</h1>
<p>Build a refer-a-friend program. Follow a recommendation from the first click to the reward you owe.</p>
<nav><a class="cta" href="/docs/platform/setup-referral-program">Get started</a><a href="/docs">Read the docs</a></nav></div>
<section class="samples" aria-label="Referral examples">
<div>${examples.map(([label],i)=>`<button aria-controls="sample-${i}" aria-pressed="${i===0}">${label}</button>`).join('')}</div>
${examples.map(([label,amount,detail,link],i)=>`<article id="sample-${i}" ${i?'hidden':''}><small>Example · ${label}</small><h2>${amount}</h2><p>${detail}</p>
${link?`<input aria-label="Your personal referral link" readonly value="${link}"><button data-copy>Copy referral link</button><span role="status"></span>`:'<a href="/docs/platform/rewards">How rewards work</a>'}</article>`).join('')}
</section></div>
<section><h2>Set up your first program</h2><ol><li>Choose a <a href="/docs/platform/projects">test Project</a> and the people who can share.</li><li>Pick a <a href="/docs/platform/qualifying-events">qualifying event</a>. A click and a paid order are different facts.</li><li>Decide whether one or both sides earn a <a href="/docs/platform/rewards">reward</a>. Test the result with a separate buyer.</li></ol><nav>${links(topics)}</nav></section>
<section><h2>Work with your billing system</h2><p>Your server verifies purchases. These guides describe merchant responsibilities, not built-in payment connections.</p><nav>${links(payments)}</nav></section>
<section><h2>Frequently asked questions</h2><details open><summary>What does it cost?</summary><p>RefRef Core is available under the GNU AGPL v3. You operate and pay for your infrastructure. Cloud is a separate offering. Store prices in the ACME demo are examples, not RefRef plans.</p></details>
<details><summary>Are payouts automatic?</summary><p>No. Separate an earned reward from an actual payment. Check <a href="/docs/platform/rewards">fulfillment</a> with your operator.</p></details>
<details><summary>Can I run it locally?</summary><p>Read the <a href="/docs/platform/self-hosting">self-hosting guide</a>. This site is optional.</p></details></section>`;

export function render(env,blogs) {
  const {origin,external,receivers,sourceURL}=settings(env);
  const pages=new Map();
  function form(name){
    const contact=name==='contact_form';
    const url=receivers[contact?'CONTACT':'SUBSCRIBE'];
    const title=contact?'Contact form':'Subscription';
    if(!url)return `<p>${title} unavailable. No details are collected.</p>`;
    return `<section aria-label="${title}" data-name="${name}" data-url="${escape(url)}"><h2>${title}</h2><p>Recipient: ${escape(env.SITE_RECIPIENT)}. A receipt does not confirm delivery or enrollment.</p><noscript>JavaScript is required to send a request.</noscript></section>`;
  }
  const offer=sourceURL?`<a href="${escape(sourceURL)}" rel="noreferrer">Corresponding source</a>`:'';
  const footer=`<footer><nav aria-label="Footer">${menu}${offer}<a href="/privacy">Privacy</a></nav>${form('footer_subscription')}</footer>`;
  function page(url,title,body,description=title,image='/opengraph-image.png'){
    check(!pages.has(url),'Duplicate route');
    const label=escape(title)+' · RefRef';
    const summary=escape(description);
    const type=url.startsWith('/blog/')?'article':'website';
    const canonical=origin && url!=='/docs'?`<link rel="canonical" href="${origin+url}"><meta property="og:url" content="${origin+url}">`:'';
    const redirect=url==='/docs'?'<meta http-equiv="refresh" content="0;url=/docs/platform">':'';
    const connect=[...new Set(Object.values(receivers).map(r=>new URL(r).origin))].join(' ');
    pages.set(url,`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self' ${connect}; form-action 'none'; base-uri 'none'">
<meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">${redirect}
<title>${label}</title><meta name="description" content="${summary}">${canonical}
<meta property="og:type" content="${type}"><meta property="og:title" content="${label}"><meta property="og:description" content="${summary}"><meta property="og:image" content="${origin+image}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${label}"><meta name="twitter:description" content="${summary}"><meta name="twitter:image" content="${origin+image}">
<link rel="icon" href="/refref-icon.png"><link rel="stylesheet" href="/site.css"><script type="module" src="/site.mjs"></script></head>
<body><a class="skip" href="#main">Skip to content</a><header><a href="/"><img alt="RefRef" width="132" height="30" src="/refref-logo-dark.png"></a><nav aria-label="Main">${menu}</nav></header>
<main id="main">${body}</main>${footer}</body></html>`);
  }
  page('/','Open Source Referral Management',home);
  page('/contact','Contact','<h1>Contact</h1><p>Ask the operator about this installation. Do not send passwords, keys or financial details.</p>'+form('contact_form'));
  page('/privacy','Privacy',`<h1>Privacy</h1><p>This site has no tracking tags or third-party fonts. Search uses a local documentation index. A link to another site opens only when you follow it.</p>${Object.keys(receivers).length?`<p>Recipient: ${escape(env.SITE_RECIPIENT)}</p><p>${escape(env.SITE_PRIVACY_NOTICE)}</p><p>Only an explicit request sends your email and consent. Contact requests also include your first and last names and message. A subscription requires a separate request.</p>`:'<p>Forms are disabled. This site does not collect contact or subscription details.</p>'}`);
  page('/changelog','Changelog',`<h1>Changelog</h1><h2>22 October 2026 · Not activated</h2><p>Manual payouts and first-payment tracking were described as unreleased. This is not a program activation or bank verification.</p><h2>28 April 2025 · Announcement</h2><p>RefRef 0.1.0 announced refer-a-friend programs, single and double sided rewards, an attribution SDK and referral tracking. An announcement does not identify the version installed here.</p>${form('changelog_subscription')}`);
  const access=sourceURL?`<a href="${escape(sourceURL)}" rel="noreferrer">Get the release archive and build instructions</a> without signing in. The archive includes the licenses and third-party notices for this version.`:'Ask your installation operator for the corresponding source of this exact release, including build instructions and third-party notices. A repository homepage is not a release archive.';
  for(const [path,title,body] of [['/github','Source code and licenses',`Read the <a href="/LICENSE">GNU AGPL v3</a>. ${access} See <a href="/docs/platform/contributing">Contributing</a>.`],['/community','Community','Read <a href="/docs/platform/contributing">how to contribute</a> or use the local <a href="/contact">contact page</a>.']]){
    const link=external.get(path);
    page(path,title,`<h1>${title}</h1><p>${body}</p>${link?`<p>Leave this site: <a rel="external noreferrer noopener" href="${escape(link)}">${escape(link)}</a></p>`:''}`);
  }
  page('/docs','Documentation','<h1>Documentation</h1><a href="/docs/platform">Overview</a>');
  const profiles=apiPages(env);
  const docs=[...guides(),...profiles];
  const oldRoutes={
    '/docs/api/get-programs':['GET /v1/programs'],
    '/docs/api/get-program-by-id':['GET /v1/programs/{programId}','GET /v1/programs/{id}'],
    '/docs/api/get-participants':['GET /v1/participants'],
    '/docs/api/get-participant-by-id':['GET /v1/participants/{id}'],
  };
  const index=[];
  const tree=docs.filter(p=>p.url.split('/').length<5 || p.url.endsWith('/self-hosting/docker'));
  for(const doc of docs){
    const {url,title,html,description,toc}=doc;
    const sidebar=tree.map(p=>`<a ${p.url===url?'aria-current="page"':''} href="${p.url}">${escape(p.title)}</a>`).join('');
    let example=url==='/docs/api'?'<pre><code>'+escape(text('examples/merchant.mjs'))+'</code></pre>':'';
    if(oldRoutes[url]){
      if(!env.SITE_SPECS_DIR)example='<p>No reviewed contract supplied. Confirm availability with your operator before sending requests.</p>';
      else for(const [i,name] of oldRoutes[url].entries()){
        const profile=i===0?'native':'direct';
        const operation=profiles.find(op=>op.title===name && op.url.startsWith('/docs/api/'+profile+'/'));
        example+=`<p>${profile}: <a href="${operation.url}">${name}</a></p>`;
      }
    }
    const summary=doc.sections && description?`<p>${escape(description)}</p>`:'';
    page(url,title,`<div class="manual"><aside>${search}<nav aria-label="Guide list">${sidebar}</nav></aside><article><h1>${escape(title)}</h1>${summary}${toc?`<nav aria-label="On this page">${toc}</nav>`:''}${html}${example}</article></div>`,description);
    if(doc.sections)index.push(...doc.sections);
    else index.push({url,title,text:doc.alias?`${doc.alias} ${description}`:description,guide:doc.guide});
  }
  let cards='';
  for(const post of blogs){
    const title=escape(post.title);
    const byline=`<p>${escape(post.author)} · <time datetime="${post.date}">${post.date}</time> UTC</p>`;
    const summary=post.description?`<p>${escape(post.description)}</p>`:'';
    const cover=post.image?`<img alt="Cover image for ${title}" src="${post.image}">`:'';
    cards+=`<article><h2><a href="${post.url}">${title}</a></h2>${byline}${summary}${cover?`<a href="${post.url}">${cover}</a>`:''}</article>`;
    page(post.url,post.title,`<article><a href="/blog">Back to blog</a><h1>${title}</h1>${byline}${summary}${cover}<nav aria-label="On this page">${post.toc}</nav>${post.html}</article>`,post.description,post.image);
  }
  page('/blog','Blog',`<h1>Blog</h1>${cards||'<p>No articles have been published yet.</p>'}${form('blog_subscription')}`);
  return {pages,index,origin,external,sourceURL};
}
