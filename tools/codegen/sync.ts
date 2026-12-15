// Refreshes openapi.json and asyncapi.json from the live API, then `pnpm generate` rebuilds the SDK's types from them.
// It reads the complete documents (/v2/site/…): the Wagyu API and the site's own reads the SDK also models (points,
// stats, recent orders). /v2/openapi.json holds the Wagyu API's operations only.
// The SDKs' default host is the OpenAPI spec's first `servers` entry.
// Usage: pnpm sync (from the repository root)

import { writeFileSync } from 'node:fs';

const ORIGIN = 'https://api.wagyu.xyz';

/** The JSON document the API serves at `path`. */
async function served(path: string): Promise<unknown> {
  const response = await fetch(`${ORIGIN}${path}`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`GET ${ORIGIN}${path} returned ${response.status}`);
  return response.json();
}

const document = (await served('/v2/site/openapi.json')) as { servers?: { url?: unknown }[] };
const server = document.servers?.[0]?.url;
if (server !== ORIGIN) throw new Error(`the served document names ${String(server)} as its server, not ${ORIGIN}`);
const realtime = await served('/v2/site/asyncapi.json');
writeFileSync(new URL('../../openapi.json', import.meta.url), `${JSON.stringify(document, null, 2)}\n`);
writeFileSync(new URL('../../asyncapi.json', import.meta.url), `${JSON.stringify(realtime, null, 2)}\n`);
console.log('openapi.json and asyncapi.json updated: run pnpm generate');
