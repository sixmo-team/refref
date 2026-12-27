import type { SourceRecord } from './preflight.js';

function refuse(): never { throw new Error('Unresolved source timestamp'); }

// The source transaction uses ISO YMD and UTC. Never apply the local time
// basis to an already zoned instant, nor silently choose one side of a fold.
export function sourceClock(zone: string) {
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const local = (ms: number) => {
    const p = Object.fromEntries(clock.formatToParts(ms).map(part => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  };
  return (record: SourceRecord, column: string) => {
    const type = record.columns[column]?.type;
    const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(\+00)?$/.exec(record.values[column] ?? '');
    if (!m || (m[4] ? type !== 'timestamp with time zone' : type !== 'timestamp' && type !== 'timestamp without time zone')) return refuse();
    const wall = `${m[1]}T${m[2]}`;
    const ms = Date.parse(`${wall}Z`);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== wall) return refuse();
    const fraction = `.${(m[3] ?? '').padEnd(6, '0')}Z`;
    if (m[4] || zone === 'UTC') return wall + fraction;
    let chosen: number | undefined;
    for (const sample of [ms - 86400000, ms, ms + 86400000]) {
      const candidate = ms + sample - Date.parse(`${local(sample)}Z`);
      if (local(candidate) !== wall) continue;
      if (chosen !== undefined && chosen !== candidate) return refuse();
      chosen = candidate;
    }
    if (chosen === undefined) return refuse();
    return new Date(chosen).toISOString().slice(0, 19) + fraction;
  };
}
