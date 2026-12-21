// phone-notes: hands notes saved from the Claude app to an iPhone Shortcut,
// which creates them in Apple Notes (see tools/phone-notes).
//
//   POST ?pull=1    -> { notes: [{ id, markdown }] }, leased for LEASE_MS
//   POST ?ack=<id>  -> marks that note delivered
//
// Auth: x-notes-key, matched by SHA-256 hash against phone_notes_keys. The key
// can only pull and ack its own user's notes. Deploy FROM THE REPO ROOT:
//   supabase functions deploy phone-notes --no-verify-jwt --project-ref xsmnfcmtbpeaccnyinkr
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
})
const LEASE_MS = 2 * 60_000

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

async function sha256hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)
  const key = req.headers.get('x-notes-key') || ''
  if (key.length < 32) return json({ error: 'Auth failed' }, 401)
  const { data: k, error: kErr } = await admin.from('phone_notes_keys')
    .select('user_id').eq('key_hash', await sha256hex(key)).is('revoked_at', null).maybeSingle()
  if (kErr) return json({ error: 'Could not check the key' }, 500)
  if (!k) return json({ error: 'Auth failed' }, 401)

  const url = new URL(req.url)
  const ack = url.searchParams.get('ack')
  if (ack) {
    if (!/^[0-9a-f-]{36}$/i.test(ack)) return json({ error: 'Bad id' }, 400)
    const { data, error } = await admin.from('phone_notes')
      .update({ delivered_at: new Date().toISOString() })
      .eq('id', ack).eq('user_id', k.user_id).select('id')
    if (error) return json({ error: 'Could not confirm' }, 500)
    return data?.length ? json({ ok: true }) : json({ error: 'No such note' }, 404)
  }

  if (url.searchParams.get('pull')) {
    const cutoff = new Date(Date.now() - LEASE_MS).toISOString()
    // One UPDATE, so overlapping runs cannot both claim a row.
    const { data, error } = await admin.from('phone_notes')
      .update({ leased_at: new Date().toISOString() })
      .eq('user_id', k.user_id).is('delivered_at', null)
      .or(`leased_at.is.null,leased_at.lt.${cutoff}`)
      .select('id,title,body,created_at')
    if (error) return json({ error: 'Could not read notes' }, 500)
    const rows = (data || []).sort((a, b) => a.created_at.localeCompare(b.created_at))
    return json({ notes: rows.map((n) => ({ id: n.id, markdown: `# ${n.title}\n\n${n.body}` })) })
  }
  return json({ error: 'Use ?pull=1 or ?ack=<id>' }, 400)
})
