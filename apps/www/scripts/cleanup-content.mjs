import { parseArgs } from 'node:util';
import { cleanup } from '../lib/release.mjs';
cleanup(parseArgs({options:{'dry-run':{type:'boolean'}}}).values['dry-run']);
