// Server only. Configure each origin independently; never read it from a request.
async function record(profile,origin,apiKey,path,body) {
  const url=URL.parse(origin);
  const loopback=process.env.MERCHANT_TEST_LOOPBACK==='true' && url?.protocol==='http:' && url.hostname==='127.0.0.1';
  if(!url || url.origin!==origin || (url.protocol!=='https:' && !loopback) || !nonempty(apiKey) ||
    origin!==process.env['MERCHANT_'+profile+'_ORIGIN'] || ['PARTNER','NATIVE','DIRECT'].some(other=>
      other!==profile && origin===process.env['MERCHANT_'+other+'_ORIGIN'])) throw new Error('Invalid merchant configuration');
  const response=await fetch(origin+path,{
    method:'POST',headers:{'X-Api-Key':apiKey,'Content-Type':'application/json'},
    body:JSON.stringify(body),credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(5000),
  });
  if(response.status!==200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')) throw new Error('Event refused');
  const result=await response.json();
  if(profile==='PARTNER') {
    if(!nonempty(result?.participantId)) throw new Error('Invalid context receipt');
    // Only the optional alias goes to the escaping text renderer. Never forward
    // the API response, raw contact details or a participant ID to the browser.
    return nonempty(result.displayName)?result.displayName:null;
  }
  if(result?.success!==true || !nonempty(result.eventId) || profile==='NATIVE' && !nonempty(result.participantId)) throw new Error('Invalid event receipt');
  return {eventId:result.eventId};
}
const nonempty=value=>typeof value==='string' && value.trim().length>0;

// Optional and server-only. Omit configuration for an ordinary landing page.
export async function landingAlias(config,code) {
  if(!config || !nonempty(code)) return null;
  const {origin,apiKey,programId}=config;
  if(!nonempty(programId)) throw new Error('Invalid landing program');
  return record('PARTNER',origin,apiKey,'/tracking/v1/landing-context',{programId,code});
}

function native({origin,apiKey,projectId,externalId},fact) {
  if(![projectId,externalId].every(nonempty)) throw new Error('Invalid participant');
  const participant={kind:'individual',externalId};
  return record('NATIVE',origin,apiKey,'/v1/track/events',{projectId,participant,actor:participant,...fact});
}

export async function recordSignup({handle,eventKey,...customer}) {
  if(!nonempty(eventKey) || (handle!==undefined && (!nonempty(handle)||handle.length>4096))) throw new Error('Invalid signup');
  return native(customer,{type:'signup',sourceEventId:eventKey,...(handle && {identify:{handle}})});
}

// The caller supplies verified server ledger facts, never a browser request body.
export async function recordPurchase({purchase,...customer}) {
  if(!nonempty(purchase?.externalResourceId)) throw new Error('Invalid purchase');
  return native(customer,{type:'purchase',purchase});
}

export async function recordClassicSignup({origin,apiKey,productId,programId,userId,refcode,timestamp=new Date().toISOString()}) {
  if(![productId,userId].every(nonempty) || [programId,refcode].some(value=>value!==undefined && !nonempty(value))) throw new Error('Invalid classic signup');
  // On direct, a code alone does not select a program. Omit programId only for an unscoped fact.
  return record('DIRECT',origin,apiKey,'/v1/track/signup',{timestamp,productId,programId,payload:{userId,refcode}});
}
