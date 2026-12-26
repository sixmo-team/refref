// Server only. Configure each origin independently; never read it from a request.
async function record(profile,origin,apiKey,path,body) {
  const url=URL.parse(origin);
  if(!url || url.origin!==origin || !origin || origin!==process.env['MERCHANT_'+profile+'_ORIGIN'] ||
    !(url.protocol==='https:' || process.env.MERCHANT_TEST_LOOPBACK==='true' && url.protocol==='http:' && url.hostname==='127.0.0.1' && url.port) ||
    process.env.MERCHANT_DIRECT_ORIGIN===process.env.MERCHANT_NATIVE_ORIGIN || !nonempty(apiKey)) throw new Error('Invalid merchant configuration');
  const response=await fetch(origin+path,{
    method:'POST',headers:{'X-Api-Key':apiKey,'Content-Type':'application/json'},
    body:JSON.stringify(body),credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(5000),
  });
  if(response.status!==200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')) throw new Error('Signup refused');
  const result=await response.json();
  if(result?.success!==true || !nonempty(result.eventId)) throw new Error('No signup receipt');
  return {eventId:result.eventId};
}
const nonempty=value=>typeof value==='string' && value.trim().length>0;

export async function recordSignup({origin,apiKey,projectId,externalId,handle,eventKey}) {
  if(![projectId,externalId,eventKey].every(nonempty) || (handle!==undefined && (!nonempty(handle)||handle.length>4096))) throw new Error('Invalid signup');
  const participant={kind:'individual',externalId};
  return record('NATIVE',origin,apiKey,'/v1/track/events',{
    type:'signup',projectId,sourceEventId:eventKey,participant,actor:participant,
    ...(handle && {identify:{handle}}),
  });
}

export async function recordClassicSignup({origin,apiKey,productId,userId,refcode,timestamp=new Date().toISOString()}) {
  if(![productId,userId].every(nonempty) || (refcode!==undefined && !nonempty(refcode))) throw new Error('Invalid classic signup');
  return record('DIRECT',origin,apiKey,'/v1/track/signup',{timestamp,productId,payload:{userId,refcode}});
}
