import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
const types={'.html':'text/html; charset=utf-8','.css':'text/css','.mjs':'text/javascript','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.xml':'application/xml'};
export async function serve(root,port){
  const server=createServer(async(req,res)=>{
    if(!['GET','HEAD'].includes(req.method))return res.writeHead(405).end();
    const path=req.url.split('?')[0];
    if(!/^\/[\w./-]*$/.test(path) || path.includes('..') || path.includes('//'))return res.writeHead(404).end();
    if(path==='/docs' || path==='/docs/')return res.writeHead(302,{location:'/docs/platform'}).end();
    const file=extname(path) || ['/LICENSE','/api/search'].includes(path)?path:join(path,'index.html');
    try {
      const data=await readFile(join(root,'out',file));
      res.writeHead(200,{'Content-Type':path==='/api/search'?'application/json':types[extname(file)]??'text/plain','X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Referrer-Policy':'no-referrer'}).end(data);
    }catch{res.writeHead(404).end('Not found')}
  });
  return new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',()=>resolve(server)));
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const server=await serve(process.cwd(),Number(process.env.SITE_PORT??4173));
  console.log('http://127.0.0.1:'+server.address().port);
}
