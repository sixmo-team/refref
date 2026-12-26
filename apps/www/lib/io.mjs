import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve, parse, sep } from 'node:path';

export const hash = data => createHash('sha256').update(data).digest('hex');
export const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
export function check(condition, message) {
  if (!condition) throw new Error(message);
}
export function regular(path, max=2**21) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for(const segment of absolute.slice(current.length).split(sep)) {
    current = resolve(current,segment);
    check(!lstatSync(current).isSymbolicLink(),'Unexpected symlink');
  }
  const stat=lstatSync(current);
  check(stat.isFile() && stat.size<=max,'Invalid file or size');
  return readFileSync(current);
}
export const text = path => new TextDecoder('utf-8',{fatal:true}).decode(regular(path));
export function endpoint(value, loopback=false) {
  const url=URL.parse(value);
  check(url && (url.protocol==='https:' || loopback && url.protocol==='http:' && url.hostname==='127.0.0.1' && url.port)
    && url.port!=='0' && !url.username && !url.password && !/[?#\\\s]/.test(value) && (url.href===value || url.origin===value),'Invalid URL setting');
  return url;
}
