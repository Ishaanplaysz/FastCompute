// Supabase Edge Function: AdMob rewarded-ad server-side verification (SSV) for FastCompute.
// The logic is in ssv.mjs (tested with Node: tests/admob-ssv.test.js). Setup steps: supabase/functions/admob-ssv/README.md.
import { handle, hubRpc, keyStore } from './ssv.mjs';

const hubUrl = Deno.env.get('SUPABASE_URL') ?? '';
// FASTCOMPUTE_SERVICE_KEY: optional secret (an sb_secret_... key); otherwise Supabase's built-in service role key.
const serviceKey = Deno.env.get('FASTCOMPUTE_SERVICE_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

const keys = keyStore();
const rpc = hubRpc(hubUrl, serviceKey);

Deno.serve((request: Request) => handle(request, { keys, rpc, log: (m: string) => console.log(`admob-ssv: ${m}`) }));
