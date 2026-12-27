import { registerHooks } from 'node:module';

// Run the actual TypeScript source before any workspace build. Resolve only
// the emitted sibling names used by these source-only transfer checks.
export async function transferSource(load) {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier.replace(/^(\.\/(?:finance|identity-mapping|history-mapping)|\.\.\/project-audience)\.js$/, '$1.ts'), context);
  } });
  try { return await load(); } finally { hooks.deregister(); }
}
