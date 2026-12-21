// Suite remote MCP server: Stock + Cue tools for claude.ai (phone, watch,
// desktop). One Supabase Edge Function that is BOTH
//   1. an MCP server over Streamable HTTP (JSON-RPC), and
//   2. a minimal OAuth 2.1 authorization server (discovery + DCR + authorize +
//      token, PKCE-enforced, gated to one email) so claude.ai can connect.
//
// Same OAuth shape as `mcp` (Course+) and `ink-mcp`, with its own
// suite_mcp_* tables so revoking this connector touches no other. Tokens and
// auth codes are stored as SHA-256 hashes.
//
// Writes go through the capture router's writers (`_shared/router/writers.ts`)
// so "add bacon to Stock" from Claude and "I'm out of bacon" from the watch
// Shortcut produce identical rows. Those writers run under the service key and
// scope every row to a user id; reads here do the same (see Ctx below).
//
// Deploy FROM THE REPO ROOT with --no-verify-jwt (it implements its own auth):
//   supabase functions deploy suite-mcp --no-verify-jwt --project-ref xsmnfcmtbpeaccnyinkr
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import {
  writeCueAdd,
  writeStockIdea,
  writeStockLow,
  writeStockOut,
  writeStockStaple,
  type WriteResult,
} from '../_shared/router/writers.ts'
import type { CueMedia, RoutedItem } from '../_shared/router/classify.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const OWNER_ID = Deno.env.get('OWNER_ID')!
const BASE = Deno.env.get('SUITE_MCP_BASE_URL') || `${SUPABASE_URL}/functions/v1/suite-mcp`
const ALLOWED_EMAIL = (Deno.env.get('SUITE_MCP_ALLOWED_EMAIL') || 'nates123@gmail.com').toLowerCase()
// Supabase's functions domain downgrades text/html to text/plain, so the login
// page lives on Course+'s GitHub Pages and /authorize redirects to it.
const LOGIN_UI = Deno.env.get('SUITE_MCP_LOGIN_URL') ||
  'https://nates123-cmd.github.io/Course-plus-app/suite-mcp-login.html'

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } })

// Who a request acts as. The owner (Nate) and the people in his household
// (household_members, the same table Rounds and Sip share through) may connect.
// Stock and Rounds are one household list stored under the owner, so those
// tools keep using OWNER_ID for everyone; Cue, downloads and Tide are personal
// and use ctx.uid.
type Ctx = { uid: string; email: string; owner: boolean }
const OWNER_ONLY_TOOLS = ['tide_drink', 'memory_search', 'memory_read', 'note_search', 'note_read', 'note_save']
const members = new Map<string, { ctx: Ctx | null; at: number }>()
async function ctxForEmail(raw: string | null | undefined): Promise<Ctx | null> {
  const email = String(raw || '').trim().toLowerCase()
  if (!email) return null
  if (email === ALLOWED_EMAIL) return { uid: OWNER_ID, email, owner: true }
  const hit = members.get(email)
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.ctx
  let ctx: Ctx | null = null
  const { data: hm } = await admin.from('household_members').select('member_email').eq('owner_id', OWNER_ID)
  if ((hm || []).some((r: any) => String(r.member_email).toLowerCase() === email)) {
    // The member must already have a suite account; nothing is created here.
    const { data } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 })
    const u = (data?.users || []).find((x: any) => String(x.email).toLowerCase() === email)
    if (u) ctx = { uid: u.id, email, owner: false }
  }
  members.set(email, { ctx, at: Date.now() })
  return ctx
}

// ── small utils ──
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const randToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)))
async function sha256b64url(s: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return b64url(new Uint8Array(buf))
}
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'Access-Control-Expose-Headers': 'mcp-session-id, www-authenticate',
}
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS, ...extra } })
const isAllowedRedirect = (u: string) => {
  try {
    const h = new URL(u)
    if (h.protocol !== 'https:' && !(h.hostname === 'localhost' || h.hostname === '127.0.0.1')) return false
    return ['claude.ai', 'claude.com'].includes(h.hostname) ||
      h.hostname.endsWith('.claude.ai') || h.hostname.endsWith('.claude.com') ||
      h.hostname === 'localhost' || h.hostname === '127.0.0.1'
  } catch { return false }
}
const must = (e: any) => { if (e) throw new Error(e.message || String(e)) }
// PostgREST turns `*` into `%` in ilike, so escape it with the SQL wildcards.
const like = (s: string) => `%${String(s).replace(/[%_*\\]/g, (c) => '\\' + c)}%`
const clampLimit = (n: unknown, def: number, max = 100) => {
  const v = Number(n)
  return Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), max) : def
}

// The router's writers take a RoutedItem; only `text` (and `media`/`title`
// for Cue/ideas) are read. Everything else is filled with inert values.
const routed = (kind: RoutedItem['kind'], text: string, extra: Partial<RoutedItem> = {}): RoutedItem => ({
  kind, text, title: null, back: null, project: null, due: null, media: null, confidence: 1, ...extra,
} as RoutedItem)

const asList = (v: unknown): string[] => {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? [v] : []
  return arr.map((s) => String(s).trim()).filter(Boolean)
}

async function eachItem(names: string[], fn: (n: string) => Promise<WriteResult>) {
  if (!names.length) throw new Error('Give at least one item name.')
  if (names.length > 25) throw new Error('At most 25 items per call.')
  const out = []
  for (const n of names) {
    try {
      const r = await fn(n)
      out.push({ item: n, ok: true, result: r.line, id: r.record_id })
    } catch (e) {
      out.push({ item: n, ok: false, error: (e as Error).message })
    }
  }
  return out
}

const CUE_MEDIA: CueMedia[] = ['movie', 'tv', 'book', 'podcast', 'music', 'article', 'video']
const cueStatus = (r: any) =>
  r.finished_at || r.consumed_at || r.status === 'done' ? 'done' : r.status === 'active' ? 'active' : 'queued'
const cueShape = (r: any) => ({
  id: r.id,
  title: r.title,
  type: r.media_type === 'film' ? 'movie' : r.media_type,
  status: cueStatus(r),
  up_next_rank: r.queue_rank ?? null,
  year: r.year ?? r.extension?.release_year ?? r.extension?.published_year ?? null,
  creator: r.creator ?? null,
  recommended_by: r.recommended_by ?? null,
  rating: r.rating ?? null,
  synopsis: r.summary ? String(r.summary).slice(0, 280) : null,
  added: r.created_at ? String(r.created_at).slice(0, 10) : null,
})

// ── data ops ──
const ops: Record<string, (a: any, ctx: Ctx) => Promise<any>> = {
  // ---------- Stock: write ----------
  async stock_add_to_shopping({ items }, ctx) {
    // Pantry item with this exact name -> marked "out" (Stock promotes it to
    // the shopping list itself). Otherwise -> a manual shopping-list extra.
    return eachItem(asList(items), (n) => writeStockOut(admin, OWNER_ID, routed('stock_out', n), 'claude'))
  },
  async stock_mark_low({ items }, ctx) {
    return eachItem(asList(items), (n) => writeStockLow(admin, OWNER_ID, routed('stock_out', n), 'claude'))
  },
  async stock_add_staple({ items }, ctx) {
    return eachItem(asList(items), (n) => writeStockStaple(admin, OWNER_ID, routed('stock_staple', n)))
  },
  async stock_add_idea({ title, note }, ctx) {
    const t = String(title || '').trim()
    if (!t) throw new Error('title is required')
    const n = String(note || '').trim()
    const r = await writeStockIdea(admin, OWNER_ID, routed('stock_idea', n || t, { title: t }))
    return { ok: true, result: r.line, id: r.record_id }
  },

  // ---------- Stock: read ----------
  async stock_shopping_list(_a: any, ctx) {
    const [extras, pantry] = await Promise.all([
      admin.from('extras').select('data').eq('user_id', OWNER_ID),
      admin.from('pantry_items').select('data').eq('user_id', OWNER_ID).in('data->>status', ['low', 'out']),
    ])
    must(extras.error); must(pantry.error)
    return {
      note: 'Planned-meal ingredients are computed inside the Stock app and are not included here.',
      added: (extras.data || []).map((r: any) => ({
        name: r.data?.canonicalName,
        amount: r.data?.amount ?? null,
        unit: r.data?.unit ?? null,
        from: r.data?.originLabel || r.data?.originId || null,
        added: r.data?.addedAt ? String(r.data.addedAt).slice(0, 10) : null,
      })),
      pantry_low_or_out: (pantry.data || []).map((r: any) => ({ name: r.data?.canonicalName, status: r.data?.status })),
    }
  },
  async stock_pantry({ q, status, location, staples_only, limit }, ctx) {
    let query = admin.from('pantry_items').select('data').eq('user_id', OWNER_ID).limit(clampLimit(limit, 60, 200))
    if (q) query = query.ilike('data->>canonicalName', like(q))
    if (status) query = query.eq('data->>status', status)
    if (location) query = query.eq('data->>location', location)
    if (staples_only) query = query.eq('data->>isStaple', 'true')
    const { data, error } = await query; must(error)
    return (data || [])
      .map((r: any) => ({
        name: r.data?.canonicalName,
        status: r.data?.status || 'fine',
        location: r.data?.location ?? null,
        staple: !!r.data?.isStaple,
        backups: r.data?.backups ?? null,
      }))
      .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)))
  },
  async stock_find_recipe({ q, ingredient, favorites_only, limit }, ctx) {
    if (!q && !ingredient && !favorites_only) throw new Error('Give q (title words), ingredient, or favorites_only.')
    let query = admin.from('recipes').select('id, data').eq('user_id', OWNER_ID).limit(clampLimit(limit, 15, 50))
    if (q) query = query.ilike('data->>title', like(q))
    if (ingredient) query = query.ilike('data->>ingredients', like(ingredient))
    if (favorites_only) query = query.eq('data->>isFavorite', 'true')
    const { data, error } = await query; must(error)
    return (data || []).map((r: any) => ({
      id: r.id,
      title: r.data?.title,
      cuisine: r.data?.cuisine ?? null,
      yield: r.data?.yield ?? null,
      favorite: !!r.data?.isFavorite,
      times_cooked: r.data?.cookCount ?? 0,
      tags: r.data?.tags ?? [],
      ingredients: Array.isArray(r.data?.ingredients)
        ? r.data.ingredients.map((i: any) =>
          [i.amount, i.unit, i.canonicalName].filter((x) => x !== null && x !== undefined && x !== '').join(' '))
        : [],
      source: typeof r.data?.source === 'object' ? r.data.source?.url ?? null : r.data?.source ?? null,
    }))
  },

  // A full recipe, in the same shape Stock's own capture screen saves
  // (stock src/app/capture.tsx persist + src/types Recipe). Stock structures a
  // recipe with a model call before saving; here the chat model has already
  // done that, so this only validates, shapes and inserts. Stock's sync pulls
  // the new row on its next refresh.
  async stock_add_recipe(a, _ctx) {
    const title = String(a.title || '').trim()
    if (!title) throw new Error('title is required')
    const ings = (Array.isArray(a.ingredients) ? a.ingredients : []).filter((i: any) => i && String(i.name || '').trim())
    const steps = (Array.isArray(a.steps) ? a.steps : []).filter((x: any) => x && String(x.body || '').trim())
    if (!ings.length || !steps.length) throw new Error('A recipe needs ingredients and steps. For a bare idea use stock_add_idea.')
    if (ings.length > 80 || steps.length > 60) throw new Error('Too many ingredients or steps for one recipe.')

    let url = String(a.source_url || '').trim()
    let host = ''
    if (url) { try { host = new URL(url).hostname.replace(/^www\./i, '') } catch { url = '' } }
    if (url && !/^https?:/i.test(url)) url = ''

    // Already here? Same link, or same title. Reported, never doubled.
    const { data: existing, error: findErr } = await admin.from('recipes').select('id,data')
      .eq('user_id', OWNER_ID).or([`data->>title.ilike.${orLike(title).replace(/%/g, '')}`,
        ...(url ? [`data->source->>url.eq."${url.replace(/"/g, '')}"`] : [])].join(',')).limit(1)
    must(findErr)
    if (existing?.[0]) {
      return { ok: true, added: false, id: existing[0].id, result: `Stock: "${existing[0].data?.title}" is already in the recipe box` }
    }

    const rid = (pre: string) => `${pre}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const n = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
    const text = (v: unknown, max = 4000) => String(v ?? '').trim().slice(0, max)
    const now = new Date().toISOString()
    const nut = a.nutrition || {}
    const hasNut = ['calories', 'protein', 'carbs', 'fat'].some((k) => n(nut[k]) !== null)
    const serves = n(a.serves)
    const mins = n(a.total_minutes)
    const recipe: Record<string, unknown> = {
      id: rid('rec'),
      title: title.slice(0, 200),
      source: url
        ? {
          type: /(^|\.)nytimes\.com$|(^|\.)nytcooking\.com$/i.test(host) ? 'nyt' : /(^|\.)(youtube\.com|youtu\.be)$/i.test(host) ? 'yt' : 'web',
          url, name: text(a.source_name, 80) || host, ...(text(a.author, 80) ? { author: text(a.author, 80) } : {}),
        }
        : { type: 'mine', ...(text(a.source_name, 80) ? { name: text(a.source_name, 80) } : {}) },
      status: 'active',
      yield: { serves: serves && serves > 0 ? Math.round(serves) : 4, ...(mins && mins > 0 ? { totalMinutes: Math.round(mins) } : {}) },
      ingredients: ings.map((i: any) => ({
        id: rid('ing'), amount: n(i.amount), unit: text(i.unit, 20) || null,
        canonicalName: text(i.name, 120).toLowerCase(),
        ...(text(i.original_text, 300) ? { originalText: text(i.original_text, 300) } : {}),
        ...(text(i.note, 200) ? { inlineNote: text(i.note, 200) } : {}),
        modificationHistory: [],
      })),
      steps: steps.map((x: any, idx: number) => ({
        id: rid('stp'), ordinal: idx + 1, title: text(x.title, 80) || `Step ${idx + 1}`, body: text(x.body),
        parsedTimers: [], parsedAmounts: [], modificationHistory: [],
      })),
      tags: asList(a.tags).map((t) => t.toLowerCase().slice(0, 40)).slice(0, 12),
      ...(text(a.notes) ? { myNotes: text(a.notes) } : {}),
      ...(a.to_try ? { isToTry: true } : {}),
      ...(/^https:\/\//i.test(String(a.image_url || '')) ? { imageUrl: String(a.image_url).slice(0, 600) } : {}),
      ...(hasNut ? { nutrition: { per: 'serving', source: 'estimated',
        ...Object.fromEntries(['calories', 'protein', 'carbs', 'fat'].filter((k) => n(nut[k]) !== null).map((k) => [k, n(nut[k])])) } } : {}),
      createdAt: now, modifiedAt: now, cookCount: 0,
    }
    const { error } = await admin.from('recipes').insert({ id: recipe.id, user_id: OWNER_ID, data: recipe })
    must(error)
    return { ok: true, added: true, id: recipe.id,
      result: `Stock: "${recipe.title}" saved (${ings.length} ingredients, ${steps.length} steps)${a.to_try ? ', marked To Try' : ''}` }
  },

  // ---------- Cue ----------
  async cue_add({ title, type, year, recommended_by }, ctx) {
    const t = String(title || '').trim()
    if (!t) throw new Error('title is required')
    const media = (CUE_MEDIA.includes(type) ? type : 'movie') as CueMedia
    const r = await writeCueAdd(admin, ctx.uid, routed('cue_add', t, { media }), `claude: ${t}`)
    // The writer inserts a bare row; fill the two fields it has no slot for.
    // Cue's own enrichment (poster, synopsis, genre) runs on next app open.
    const patch: Record<string, unknown> = {}
    const y = Number(year)
    if (Number.isInteger(y) && y > 1800 && y < 2200) patch.year = y
    if (recommended_by && String(recommended_by).trim()) patch.recommended_by = String(recommended_by).trim()
    const fresh = r.line.endsWith('-> queued')
    if (fresh && r.record_id && Object.keys(patch).length) {
      const { error } = await admin.from('recommendations').update(patch).eq('id', r.record_id).eq('user_id', ctx.uid)
      must(error)
    }
    return { ok: true, added: fresh, result: r.line, id: r.record_id }
  },
  async cue_search({ q, limit }, ctx) {
    if (!q) throw new Error('q is required')
    const { data, error } = await admin.from('recommendations').select('*')
      .eq('user_id', ctx.uid).ilike('title', like(q))
      .order('created_at', { ascending: false }).limit(clampLimit(limit, 15, 50))
    must(error)
    return (data || []).map(cueShape)
  },
  async cue_list({ status, type, up_next_only, limit }, ctx) {
    // Up Next mixes started and not-started items, so by default it shows
    // everything not finished; the plain list defaults to the queued backlog.
    status = status || (up_next_only ? 'unfinished' : 'queued')
    let query = admin.from('recommendations').select('*').eq('user_id', ctx.uid)
      .neq('media_type', 'restaurant').limit(clampLimit(limit, 30, 100))
    if (type) query = query.eq('media_type', type)
    if (up_next_only) query = query.not('queue_rank', 'is', null).order('queue_rank', { ascending: true })
    else query = query.order('created_at', { ascending: false })
    if (status === 'done') query = query.or('status.eq.done,finished_at.not.is.null')
    else if (status === 'active') query = query.eq('status', 'active').is('finished_at', null)
    else if (status === 'queued') query = query.in('status', ['queued', 'saved']).is('finished_at', null)
    else if (status === 'unfinished') query = query.neq('status', 'done').is('finished_at', null)
    const { data, error } = await query; must(error)
    return (data || []).map(cueShape)
  },

  // Same row Cue's "Push" button writes (cue-app App.jsx submitPush): the
  // media-bridge daemon on the Beelink polls media_requests, adds the title to
  // Radarr/Sonarr and writes progress back onto the row. No tmdb_id argument on
  // purpose: the bridge trusts an id blindly, so a wrong one from the model
  // would download the wrong film. Without one it matches on title + year and
  // refuses a guess. An id Cue's own enrichment stored is passed through.
  async cue_push({ title, type, year, season, author }, ctx) {
    const media = ['tv', 'book'].includes(type) ? type : type === 'movie' || !type ? 'movie' : null
    if (!media) throw new Error('Only movies, TV shows and books can be downloaded.')
    const added = await ops.cue_add({ title, type: media, year }, ctx)
    if (!added.id) throw new Error('Could not find or create the Cue item.')
    const { data: rec, error: recErr } = await admin.from('recommendations')
      .select('id,title,year,extension').eq('id', added.id).eq('user_id', ctx.uid).single()
    must(recErr)
    if (!rec) throw new Error('Could not read the Cue item.')
    const ext = rec.extension || {}
    const tmdb = Number(ext.tmdb_id)
    const y = Number(year) || Number(rec.year) || Number(ext.release_year) || Number(ext.first_air_year) || null
    // Number(null) is 0, which Sonarr reads as Specials; null = whole show.
    const bookAuthor = String(author || ext.author || '').trim()
    const s = media === 'tv' && season !== null && season !== undefined && season !== '' &&
      Number.isInteger(Number(season)) ? Number(season) : null

    let dup = admin.from('media_requests').select('id,status,detail')
      .eq('user_id', ctx.uid).eq('media_type', media).eq('title', rec.title)
      .not('status', 'in', '("failed","cancelled")')
    dup = s === null ? dup.is('season', null) : dup.eq('season', s)
    const { data: existing, error: dupErr } = await dup.limit(1)
    must(dupErr)
    if (existing?.[0]) {
      return { ok: true, queued: false, request_id: existing[0].id, ...pushShape(existing[0]),
        result: `${rec.title}: already requested (${existing[0].status})` }
    }

    const { data: row, error } = await admin.from('media_requests').insert({
      user_id: ctx.uid,
      media_type: media,
      tmdb_id: media !== 'book' && Number.isInteger(tmdb) && tmdb > 0 ? tmdb : null,
      title: rec.title,
      year: y,
      season: s,
      // Books have no tmdb id; the bridge's book resolver reads the author
      // from detail, exactly as Cue's own push packs it.
      detail: media === 'book' && bookAuthor ? JSON.stringify({ author: bookAuthor }) : null,
      status: 'pending',
      rec_id: rec.id,
      source_app: 'cue',
    }).select('id').single()
    if (error) {
      if (error.code === '23505') return { ok: true, queued: false, result: `${rec.title}: already requested` }
      must(error)
    }
    return { ok: true, queued: true, request_id: row!.id, added_to_cue: added.added,
      result: `${rec.title}${y ? ` (${y})` : ''}${s !== null ? ` S${s}` : ''} -> download queued` }
  },
  async cue_downloads({ q, limit }, ctx) {
    let query = admin.from('media_requests')
      .select('id,title,media_type,year,season,status,detail,requested_at')
      .eq('user_id', ctx.uid).order('requested_at', { ascending: false }).limit(clampLimit(limit, 10, 50))
    if (q) query = query.ilike('title', like(q))
    const { data, error } = await query; must(error)
    return (data || []).map((r: any) => ({
      request_id: r.id, title: r.title, type: r.media_type, year: r.year, season: r.season,
      requested_at: r.requested_at, ...pushShape(r),
    }))
  },

  // Movies only: the bridge has no cancel path for books, and unmonitoring a
  // whole series to stop one season is not what "cancel" means for TV.
  async cue_cancel_download({ title }, ctx) {
    if (!title) throw new Error('title is required')
    const { data, error } = await admin.from('media_requests').select('id,title,media_type,status')
      .eq('user_id', ctx.uid).ilike('title', like(title))
      .in('status', ['pending', 'added', 'downloading', 'choosing', 'watching'])
      .order('requested_at', { ascending: false }).limit(5)
    must(error)
    if (!data?.length) throw new Error(`No active download matching "${title}".`)
    if (data.length > 1) {
      return { ok: false, result: 'More than one active download matches; use the exact title.', matches: data.map((r: any) => r.title) }
    }
    return box(ctx, 'media_cancel', { request_id: data[0].id })
  },

  // ---------- Podcasts (ad-free feed on the home server) ----------
  podcast_add: ({ url, mode }, ctx) => box(ctx, 'podcast_add', { url, mode: mode || 'episode' }, 50_000),
  podcast_status: ({ limit }, ctx) => box(ctx, 'podcast_status', { limit }),
  podcast_shows: (_a: any, ctx) => box(ctx, 'podcast_shows', {}),
  podcast_unfollow: ({ show }, ctx) => box(ctx, 'podcast_unfollow', { show }),

  // ---------- Smart home (Home Assistant on the home server) ----------
  home_state: ({ q, kind }, ctx) => box(ctx, 'home_state', { q, kind }),
  // Memory and the nightly Apple Notes export live as markdown on the home
  // server, where chat-bridge searches and reads them. Nate only, enforced here
  // and on the box. note_save does not touch the box: it queues a row that an
  // iPhone Shortcut turns into a real Apple Note (see functions/phone-notes).
  memory_search: ({ q, limit }, ctx) => box(ctx, 'memory_search', { q, limit }),
  memory_read: ({ name }, ctx) => box(ctx, 'memory_read', { name }),
  note_search: ({ q, limit }, ctx) => box(ctx, 'note_search', { q, limit }),
  note_read: ({ path }, ctx) => box(ctx, 'note_read', { path }),
  async note_save(a, ctx) {
    const title = String(a.title || '').replace(/\s+/g, ' ').trim().slice(0, 150)
    let body = String(a.body || '').trim()
    // The title becomes the note's first line; drop a repeat of it in the body.
    const first = body.split('\n', 1)[0]
    if (/^#\s/.test(first) && first.replace(/^#\s+/, '').trim().toLowerCase() === title.toLowerCase()) {
      body = body.slice(first.length).trim()
    }
    if (!title || !body) throw new Error('title and body are both required')
    if (body.length > 60_000) throw new Error('That is too long for one note (60,000 characters max).')
    const { data, error } = await admin.from('phone_notes')
      .insert({ user_id: ctx.uid, title, body }).select('id').single()
    must(error)
    return { ok: true, id: data!.id, status: 'queued', result: `"${title}" is queued for Apple Notes. It is created when the iPhone Shortcut next runs (on closing the Claude app).` }
  },
  home_set: ({ entity_id, action, brightness_pct, temperature, mode, position }, ctx) =>
    box(ctx, 'home_set', { entity_id, action, brightness_pct, temperature, mode, position }),

  // ---------- Rounds (read only) ----------
  // No add tool on purpose: the app resolves a Google place id in the browser,
  // and a row without one never gets hours, routing or happy-hour data.
  async rounds_list({ status, tag, q, hood, happy_hour_only, limit }, ctx) {
    let query = admin.from('rounds_places')
      .select('name,hood,kind,note,status,tags,lists,rec_by,l_stop,moped_min,happy_hour,links,created_at')
      .eq('owner_id', OWNER_ID).order('created_at', { ascending: false }).limit(clampLimit(limit, 25, 100))
    if (status) query = query.eq('status', status)
    if (tag) query = query.contains('tags', [String(tag).toLowerCase()])
    if (hood) query = query.ilike('hood', like(hood))
    if (happy_hour_only) query = query.not('happy_hour', 'is', null)
    if (q) query = query.or(['name', 'kind', 'note', 'hood'].map((c) => `${c}.ilike.${orLike(q)}`).join(','))
    const { data, error } = await query; must(error)
    return (data || []).map((r: any) => ({
      name: r.name, neighborhood: r.hood || null, kind: r.kind || null, why: r.note || null,
      status: r.status, tags: r.tags || [], lists: r.lists || [], recommended_by: r.rec_by || null,
      l_stop: r.l_stop, moped_min: r.moped_min, happy_hour: r.happy_hour,
      maps: r.links?.maps ?? null, added: r.created_at?.slice(0, 10),
    }))
  },

  // ---------- Sip (read only) ----------
  // No write tools on purpose: the app fills the palate axes with a model
  // lookup before insert, and wine ratings sync out to wine.com.
  async sip_list({ category, status, q, limit }, ctx) {
    let query = admin.from('sip_tastings')
      .select('category,name,producer,style,origin,abv,rating,notes,tasted_on,created_at')
      .limit(clampLimit(limit, 25, 100))
    // Wine is shared across the household (same rule as Sip's RLS); beer and
    // spirits stay with whoever logged them.
    query = ctx.owner ? query.eq('user_id', OWNER_ID)
      : query.or(`user_id.eq.${ctx.uid},and(user_id.eq.${OWNER_ID},category.eq.wine)`)
    if (category) query = query.eq('category', category)
    if (status === 'to_try') query = query.is('rating', null).order('created_at', { ascending: false })
    else if (status === 'tried') query = query.not('rating', 'is', null).order('rating', { ascending: false })
    else query = query.order('created_at', { ascending: false })
    if (q) query = query.or(['name', 'producer', 'style', 'origin'].map((c) => `${c}.ilike.${orLike(q)}`).join(','))
    const { data, error } = await query; must(error)
    return data || []
  },

  // ---------- Tide ----------
  // Drinks go through Tide's own drink-log function, never a direct insert:
  // it owns the session, the double-tap guard, the BAC readout and the alerts.
  async tide_drink({ action, type, count }, ctx) {
    // drink-log is wired to one Tide account (TIDE_DRINK_USER_ID), so anyone
    // else's drink would land in Nate's session.
    if (!ctx.owner) throw new Error('Drink logging from chat is only set up for Nate. Log it in the Tide app.')
    const a = ['log', 'undo', 'status', 'end'].includes(action) ? action : 'log'
    const body: Record<string, unknown> = { action: a, format: 'json' }
    if (a === 'log') {
      body.type = ['beer', 'wine', 'spirits', 'cocktail', 'shot'].includes(type) ? type : 'standard'
      const n = Number(count)
      if (Number.isInteger(n) && n > 1) body.count = Math.min(n, 6)
    }
    const res = await fetch(`${SUPABASE_URL}/functions/v1/drink-log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tide-token': Deno.env.get('TIDE_DRINK_TOKEN') || '' },
      body: JSON.stringify(body),
    })
    const out = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(out?.error || `drink-log ${res.status}`)
    return out
  },
  async tide_log_water({ ml }, ctx) {
    const q = Number(ml)
    if (!(q > 0 && q <= 5000)) throw new Error('ml must be between 1 and 5000')
    const { error } = await admin.from('tide_intake_logs').insert({
      user_id: ctx.uid, category: 'water', quantity: q, unit: 'ml',
      logged_at: new Date().toISOString(), log_date: tideDay(),
    })
    must(error)
    return { ok: true, result: `Tide: ${q} ml water logged` }
  },
  async tide_log_food({ name, kcal, protein_g, carbs_g, fat_g }, ctx) {
    const n = String(name || '').trim()
    const k = Number(kcal)
    if (!n) throw new Error('name is required')
    if (!(k >= 0 && k <= 10000)) throw new Error('kcal is required (estimate it if Nate did not say)')
    const g = (v: unknown) => (v === null || v === undefined || v === '' || !(Number(v) >= 0) ? null : Number(v))
    const { error } = await admin.from('tide_intake_logs').insert({
      user_id: ctx.uid, category: 'food', item_type: n, quantity: k, unit: 'kcal',
      logged_at: new Date().toISOString(), log_date: tideDay(),
      metadata: { kcal: k, protein_g: g(protein_g), carbs_g: g(carbs_g), fat_g: g(fat_g), source: 'claude' },
    })
    must(error)
    return { ok: true, result: `Tide: ${n} (${k} kcal) logged` }
  },
  async tide_today(_a: any, ctx) {
    const day = tideDay()
    const [intake, drinks] = await Promise.all([
      admin.from('tide_intake_logs').select('category,item_type,quantity,unit,metadata,logged_at')
        .eq('user_id', ctx.uid).eq('log_date', day).order('logged_at', { ascending: true }),
      admin.from('tide_indulge_entries').select('drink_type,standard_units,entry_at')
        .eq('user_id', ctx.uid).eq('kind', 'alcohol').eq('log_date', day).order('entry_at', { ascending: true }),
    ])
    must(intake.error); must(drinks.error)
    const rows = intake.data || []
    const sum = (cat: string) => rows.filter((r: any) => r.category === cat).reduce((t: number, r: any) => t + (Number(r.quantity) || 0), 0)
    const food = rows.filter((r: any) => r.category === 'food')
    const macro = (k: string) => Math.round(food.reduce((t: number, r: any) => t + (Number(r.metadata?.[k]) || 0), 0))
    return {
      date: day,
      water_ml: sum('water'), caffeine_mg: sum('caffeine'), food_kcal: sum('food'),
      protein_g: macro('protein_g'), carbs_g: macro('carbs_g'), fat_g: macro('fat_g'),
      meals: food.map((r: any) => ({ name: r.item_type, kcal: r.quantity })),
      drinks: (drinks.data || []).length,
      drink_units: Number((drinks.data || []).reduce((t: number, r: any) => t + (Number(r.standard_units) || 0), 0).toFixed(1)),
    }
  },
}

// Tide's day rolls over at 5am New York time (index.html todayISO), so a
// midnight snack still counts toward the evening it belongs to.
function tideDay() {
  const d = new Date(Date.now() - 5 * 3600 * 1000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d)
}

// like() for use inside a PostgREST or=(...) list, where commas and parens
// would otherwise split or close the filter.
const orLike = (s: string) => `"${like(s).replace(/"/g, '')}"`

// Queue a command for the chat-bridge daemon on the home server and wait for
// its answer. claude.ai cannot reach the box, so this row is the only road in;
// the daemon runs a fixed allowlist of handlers and refuses anything else.
async function box(ctx: Ctx, kind: string, args: Record<string, unknown>, waitMs = 30_000) {
  const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== ''))
  const { data: row, error } = await admin.from('box_commands')
    .insert({ user_id: ctx.uid, kind, args: clean }).select('id').single()
  must(error)
  const until = Date.now() + waitMs
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 700))
    const { data } = await admin.from('box_commands').select('status,result').eq('id', row!.id).single()
    if (data?.status === 'done') return data.result
    if (data?.status === 'failed') throw new Error(data.result?.error || 'the home server could not do that')
  }
  return { ok: false, pending: true, result: 'The home server has not answered yet. It may be offline, or still working on it.' }
}

// detail is JSON on current rows, a plain string on legacy ones, or null.
function pushShape(r: any) {
  let d: any = {}
  try { d = typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail || {} } catch { d = { msg: String(r.detail) } }
  if (!d || typeof d !== 'object') d = {}
  return { status: r.status, pct: d.pct ?? null, eta: d.eta ?? null, message: d.msg ?? null }
}

// ── tool registry ──
const S = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required })
const str = { type: 'string' }
const num = { type: 'number' }
const bool = { type: 'boolean' }
const ITEMS = { type: 'array', items: { type: 'string' }, description: 'Plain item names, e.g. ["bacon", "limes"]. No quantities in the name.' }
const MEDIA = { type: 'string', enum: CUE_MEDIA }

const TOOLS = [
  { name: 'stock_add_to_shopping', description: "Add groceries to Nate's Stock shopping list (\"add bacon to Stock\", \"we're out of eggs\"). If the item is already in the pantry under that exact name it is marked out, which puts it on the list; otherwise it is added as a list item. Returns one line per item saying which happened.", inputSchema: S({ items: ITEMS }, ['items']) },
  { name: 'stock_mark_low', description: 'Mark pantry items as running low in Stock (still have some, restock soon). Unknown items go on the shopping list.', inputSchema: S({ items: ITEMS }, ['items']) },
  { name: 'stock_add_staple', description: 'Make items standing pantry staples in Stock (always keep on hand). Use only when Nate says staple / always have.', inputSchema: S({ items: ITEMS }, ['items']) },
  { name: 'stock_add_idea', description: "Save a dish or recipe idea to Stock's Bench pipeline (\"Stock idea: steak butter\"). Not for groceries.", inputSchema: S({ title: str, note: str }, ['title']) },
  { name: 'stock_add_recipe', description: "Save a complete recipe to the Stock recipe box (\"add this recipe to Stock\"). You structure it: read the whole recipe first (open the link, or use the text or photo given), then pass every ingredient and every step, not a summary. Ingredients: amount as a number (0.5, not \"1/2\"), unit (g, kg, ml, l, cup, tbsp, tsp, oz, lb, pc, or null), name normalized and lowercase (\"olive oil\"), original_text as written in the source. Steps: a 3 to 6 word title and the full instruction as body, in order. Pass source_url when it came from a link, serves, total_minutes, a few lowercase tags, and your best per-serving nutrition estimate. Set to_try when it is something to cook later. If the page cannot be read, say so and ask for the text instead of guessing a recipe. A recipe already in Stock is reported, not duplicated. For a bare dish idea with no recipe use stock_add_idea.", inputSchema: S({
    title: str, serves: num, total_minutes: num, tags: { type: 'array', items: str },
    ingredients: { type: 'array', items: S({ amount: { type: ['number', 'null'] }, unit: { type: ['string', 'null'] }, name: str, original_text: str, note: str }, ['name']) },
    steps: { type: 'array', items: S({ title: str, body: str }, ['body']) },
    source_url: str, source_name: { type: 'string', description: 'Site or publication, e.g. Serious Eats. Defaults to the link hostname.' }, author: str,
    notes: { type: 'string', description: "Nate's or Amanda's own notes about the recipe, if they gave any." },
    to_try: bool, image_url: str,
    nutrition: S({ calories: num, protein: num, carbs: num, fat: num }),
  }, ['title', 'ingredients', 'steps']) },
  { name: 'stock_shopping_list', description: "Read Stock's shopping list: items added to it plus pantry items marked low or out. Does not include ingredients for planned meals.", inputSchema: S({}) },
  { name: 'stock_pantry', description: "Read Stock's pantry (what Nate has at home). Filter by name substring q, status (fine|low|out), location, or staples_only.", inputSchema: S({ q: str, status: { type: 'string', enum: ['fine', 'low', 'out'] }, location: str, staples_only: bool, limit: num }) },
  { name: 'stock_find_recipe', description: "Search Nate's Stock recipe box by title words (q), by an ingredient, or favorites_only. Returns ingredients with amounts in grams where stored.", inputSchema: S({ q: str, ingredient: str, favorites_only: bool, limit: num }) },
  { name: 'cue_add', description: "Add a movie, show, book, podcast, album, article or video to Nate's Cue watch/read list. Resolve vague requests (\"the new Jason Bateman movie\") to the exact title first, with a web search if needed, and pass year when known. Already-listed titles are reported, not duplicated. Cue fills in poster and synopsis itself.", inputSchema: S({ title: str, type: MEDIA, year: num, recommended_by: { type: 'string', description: 'Who recommended it, if Nate says.' } }, ['title', 'type']) },
  { name: 'cue_search', description: "Search Nate's Cue list by title, any status (queued, active, done). Use before cue_add to check, or to answer \"did I already watch X\".", inputSchema: S({ q: str, limit: num }, ['q']) },
  { name: 'cue_list', description: "List Cue items. status: queued (the backlog, default), active (in progress), done, or all. up_next_only returns Nate's ranked Up Next shortlist (defaults to everything not finished).", inputSchema: S({ status: { type: 'string', enum: ['queued', 'active', 'done', 'all'] }, type: MEDIA, up_next_only: bool, limit: num }) },
  { name: 'cue_push', description: "Download a movie, TV show or book to Nate's home media server (\"download Die Hard 2\", \"get season 2 of Severance\", \"download the book Project Hail Mary\"). Adds it to Cue if it is not there, then queues the download; a movie or show appears in Jellyfin, usually within 10 to 20 minutes. A book is fetched as both ebook and audiobook and delivered the way Cue is set up to (Kindle by default); pass author for books. Resolve the exact title first and always pass year. For TV, season is one season number; omit it for the whole show. A title already requested is reported, not queued twice. Check progress with cue_downloads.", inputSchema: S({ title: str, type: { type: 'string', enum: ['movie', 'tv', 'book'] }, year: num, season: num, author: { type: 'string', description: 'Books only: the author, which the book search needs.' } }, ['title', 'type']) },
  { name: 'cue_downloads', description: "Status of recent downloads pushed from Cue, newest first: pending, added (searching), downloading (with pct and eta), downloaded, failed (with message), watching (waiting for a release). Filter by title substring q.", inputSchema: S({ q: str, limit: num }) },
  { name: 'cue_cancel_download', description: 'Stop a movie download that is still searching or downloading. Movies only. Give the title; it must match exactly one active download.', inputSchema: S({ title: str }, ['title']) },
  { name: 'podcast_add', description: "Add to Nate's ad-free podcast feed from an Apple Podcasts, Spotify, YouTube or RSS link. mode episode (default) adds that one episode; show follows the show from now on; season grabs the current season. Ads are cut automatically and it lands in his podcast app. Needs a link: search the web for the episode or show link if Nate only gives a name.", inputSchema: S({ url: str, mode: { type: 'string', enum: ['episode', 'show', 'season'] } }, ['url']) },
  { name: 'podcast_status', description: 'Recent episodes in the ad-free podcast feed, newest first: queued, done (with seconds of ads removed), failed or gave_up (with error).', inputSchema: S({ limit: num }) },
  { name: 'podcast_shows', description: 'Podcast shows in the ad-free feed and which ones are followed.', inputSchema: S({}) },
  { name: 'podcast_unfollow', description: 'Stop following a podcast show (existing episodes are kept). show is the exact name from podcast_shows.', inputSchema: S({ show: str }, ['show']) },
  { name: 'home_state', description: "Read Nate's smart home: lights, plugs, ACs/thermostat and blinds with their entity_id and current state. Call this before home_set to get the exact entity_id. kind filters to light, switch, climate, cover, scene or script; q filters by name. Scenes and room-cleaning scripts are only listed when kind or q is given.", inputSchema: S({ q: str, kind: { type: 'string', enum: ['light', 'switch', 'climate', 'cover', 'scene', 'script', 'vacuum'] } }) },
  { name: 'home_set', description: "Control one smart home device by entity_id from home_state. Lights and plugs: action on, off or toggle (brightness_pct 1-100 with on). ACs and thermostat: action off, or set with mode (cool, heat, auto, dry, fan_only, heat_cool) and/or temperature in Fahrenheit. Blinds: open, close, stop, or set with position 0-100. Scenes and script.clean_* (robot vacuum a room): activate. Vacuum: dock or stop. Do what Nate asked on the device he named; do not change other devices.", inputSchema: S({ entity_id: str, action: { type: 'string', enum: ['on', 'off', 'toggle', 'open', 'close', 'stop', 'set', 'activate', 'dock'] }, brightness_pct: num, temperature: num, mode: str, position: num }, ['entity_id', 'action']) },
  { name: 'rounds_list', description: "Read Rounds, Nate and Amanda's places list (restaurants and bars). status: want (to try, the default view in the app), fav, tried or pass. tag is one occasion tag such as date, cocktails, jazz, brunch, patio, wine, pizza. Also filter by neighborhood (hood), text q, or happy_hour_only. Read only: places are added in the app.", inputSchema: S({ status: { type: 'string', enum: ['want', 'fav', 'tried', 'pass'] }, tag: str, q: str, hood: str, happy_hour_only: bool, limit: num }) },
  { name: 'sip_list', description: "Read Sip, Nate's drinks log. status to_try (saved, not yet rated) or tried (rated, best first). category is wine, beer or spirit. Read only.", inputSchema: S({ category: str, status: { type: 'string', enum: ['to_try', 'tried'] }, q: str, limit: num }) },
  { name: 'tide_drink', description: "Tide alcohol log. action log (default) records a drink: type beer, wine, spirits, cocktail, shot, or standard when Nate does not say; count for several at once. undo removes the last one, status reads tonight's count and pace, end closes the session. Returns Tide's own readout; relay its message.", inputSchema: S({ action: { type: 'string', enum: ['log', 'undo', 'status', 'end'] }, type: { type: 'string', enum: ['standard', 'beer', 'wine', 'spirits', 'cocktail', 'shot'] }, count: num }) },
  { name: 'tide_log_water', description: 'Log water in Tide, in millilitres (a glass is about 250, a bottle 500, 1 oz is 30).', inputSchema: S({ ml: num }, ['ml']) },
  { name: 'tide_log_food', description: 'Log a meal or snack in Tide with calories, and macros in grams when known. Estimate kcal and macros from the description if Nate does not give numbers, and say that you estimated.', inputSchema: S({ name: str, kcal: num, protein_g: num, carbs_g: num, fat_g: num }, ['name', 'kcal']) },
  { name: 'tide_today', description: "Today's Tide totals: water, caffeine, calories and macros, meals, and drinks. Tide's day runs 5am to 5am New York time.", inputSchema: S({}) },
  { name: 'memory_search', description: "Search Nate's Claude Code memory: the facts, decisions, project state and landmines his Claude Code sessions have saved (home server, apps, trips, purchases, people, health plans, past debates). Use whenever Nate says \"pull up the memory of X\", \"what did we decide about X\", \"where did we get to on X\", or asks about one of his own projects, purchases or plans you don't already know. Plain words, not a sentence (\"junk lot\", \"bonsai\", \"AC covers\"). Returns file names with a one-line description and matching lines; open the best one with memory_read before answering.", inputSchema: S({ q: str, limit: num }, ['q']) },
  { name: 'memory_read', description: 'Read one Claude Code memory file in full by its name from memory_search (e.g. project_stoop_light.md). Memories can be out of date: say when one looks stale.', inputSchema: S({ name: str }, ['name']) },
  { name: 'note_search', description: "Search Nate's Apple Notes (a read-only copy refreshed nightly from his Mac, so notes from today may be missing). Plain words. Returns paths, titles and matching lines; open one with note_read.", inputSchema: S({ q: str, limit: num }, ['q']) },
  { name: 'note_read', description: 'Read one Apple Note in full by the path note_search returned (starts with apple/).', inputSchema: S({ path: str }, ['path']) },
  { name: 'note_save', description: "Save a new note to Apple Notes on Nate's iPhone (\"save this to a note\", \"note this\", \"put that in my notes\"), often to read offline on a plane. Write it to stand alone with no internet and no chat: a clear title, then a markdown body with the full content (amounts, steps, addresses, facts), not a summary and not just links. Do not repeat the title in the body. Recipe and drink amounts in grams with volume in parentheses. The note is queued, then his iPhone creates it when he closes the Claude app while online; say it is queued, not that it is already in Notes. Always makes a new note; it cannot edit or add to an existing one.", inputSchema: S({ title: str, body: str }, ['title', 'body']) },
]

// ── auth helpers ──
async function emailForToken(token: string | null): Promise<string | null> {
  if (!token) return null
  const { data } = await admin.from('suite_mcp_tokens').select('email,expires_at')
    .eq('token_hash', await sha256b64url(token)).eq('kind', 'access').maybeSingle()
  if (!data) return null
  if (data.expires_at && new Date(data.expires_at) < new Date()) return null
  return data.email
}

// ── MCP JSON-RPC ──
async function handleRpc(msg: any, ctx: Ctx) {
  const { id, method, params } = msg
  const reply = (result: any) => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') {
    return reply({
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'suite', version: '0.1.0' },
      instructions: `Signed in as ${ctx.owner ? 'Nate' : ctx.email + ', a member of Nate\'s household'}. Tools for the household's apps: Stock (groceries, pantry, recipes), Rounds (places), podcasts and smart home are shared by the household; the Cue list, downloads and Tide belong to the signed-in person, so where a tool description says Nate it means whoever is signed in. ` + "Act on plain requests like \"add bacon to Stock\" or \"add the new Jason Bateman movie to Cue\" without asking to confirm, then report the one-line result. \"Download <movie, show or book>\" means cue_push. For smart home requests call home_state first to get the entity_id, then home_set." + (ctx.owner ? " Nate's own context lives behind memory_search (decisions, project state, plans from his Claude Code sessions) and note_search (his Apple Notes): check them before saying you don't know something about his life or projects, and use note_save when he asks to save or note something." : ""),
    })
  }
  if (method === 'ping') return reply({})
  const allowed = (n: string) => ctx.owner || !OWNER_ONLY_TOOLS.includes(n)
  if (method === 'tools/list') return reply({ tools: TOOLS.filter((t) => allowed(t.name)) })
  if (method === 'tools/call') {
    const name = params?.name, args = params?.arguments || {}
    if (!TOOLS.find((t) => t.name === name) || !allowed(name)) return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } }
    try {
      const out = await ops[name](args, ctx)
      return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] })
    } catch (e) {
      return reply({ content: [{ type: 'text', text: 'Error: ' + ((e as Error)?.message || String(e)) }], isError: true })
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } }
}

function loginPage(q: URLSearchParams) {
  const redirect_uri = q.get('redirect_uri') || ''
  const ok = isAllowedRedirect(redirect_uri) && q.get('code_challenge_method') === 'S256' && !!q.get('code_challenge')
  if (!ok) return new Response('Invalid authorization request (need https claude.ai redirect + PKCE S256).', { status: 400 })
  const u = new URL(LOGIN_UI)
  u.searchParams.set('redirect_uri', redirect_uri)
  u.searchParams.set('state', q.get('state') || '')
  u.searchParams.set('code_challenge', q.get('code_challenge') || '')
  return new Response(null, { status: 302, headers: { ...CORS, Location: u.toString() } })
}

async function issueTokens(email: string, withRefresh: boolean) {
  const access = randToken()
  const ttl = 30 * 24 * 3600
  const rows: any[] = [{ token_hash: await sha256b64url(access), kind: 'access', email, expires_at: new Date(Date.now() + ttl * 1000).toISOString() }]
  let refresh: string | undefined
  if (withRefresh) {
    refresh = randToken()
    rows.push({ token_hash: await sha256b64url(refresh), kind: 'refresh', email, expires_at: null })
  }
  const { error } = await admin.from('suite_mcp_tokens').insert(rows)
  must(error)
  return { access_token: access, token_type: 'Bearer', expires_in: ttl, ...(refresh ? { refresh_token: refresh } : {}), scope: 'suite' }
}

// ── router ──
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS })
  const url = new URL(req.url)
  const m = url.pathname.match(/\/suite-mcp(\/.*)?$/)
  const sub = (m?.[1] || '/').replace(/\/+$/, '') || '/'

  if (sub === '/.well-known/oauth-protected-resource') {
    return json({ resource: BASE, authorization_servers: [BASE] })
  }
  if (sub === '/.well-known/oauth-authorization-server' || sub === '/.well-known/openid-configuration') {
    return json({
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['suite'],
    })
  }

  if (sub === '/register' && req.method === 'POST') {
    const body = await req.json().catch(() => ({}))
    return json({
      client_id: 'suite-' + randToken(8),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: body.redirect_uris || [],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }, 201)
  }

  if (sub === '/authorize' && req.method === 'GET') return loginPage(url.searchParams)

  if (sub === '/authorize/send' && req.method === 'POST') {
    const { email } = await req.json().catch(() => ({}))
    if (!(await ctxForEmail(email))) return json({ error: 'This email is not authorized.' }, 403)
    const authc = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } })
    const { error } = await authc.auth.signInWithOtp({ email, options: { shouldCreateUser: false } })
    if (error) return json({ error: error.message }, 400)
    return json({ ok: true })
  }

  if (sub === '/authorize/verify' && req.method === 'POST') {
    const { email, token, redirect_uri, state, code_challenge } = await req.json().catch(() => ({}))
    if (!(await ctxForEmail(email))) return json({ error: 'Email not authorized.' }, 403)
    if (!isAllowedRedirect(redirect_uri) || !code_challenge) return json({ error: 'Invalid request.' }, 400)
    const authc = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } })
    const { data, error } = await authc.auth.verifyOtp({ email, token: String(token).replace(/\D/g, ''), type: 'email' })
    if (error || !data?.session) return json({ error: error?.message || 'Invalid code.' }, 400)
    const code = randToken(24)
    const { error: insErr } = await admin.from('suite_mcp_codes').insert({
      code_hash: await sha256b64url(code), code_challenge, redirect_uri,
      email: String(email).toLowerCase(), expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    })
    if (insErr) return json({ error: insErr.message }, 500)
    const sep = redirect_uri.includes('?') ? '&' : '?'
    return json({ redirect: `${redirect_uri}${sep}code=${encodeURIComponent(code)}${state ? `&state=${encodeURIComponent(state)}` : ''}` })
  }

  if (sub === '/token' && req.method === 'POST') {
    const ct = req.headers.get('content-type') || ''
    let p: Record<string, string> = {}
    if (ct.includes('application/json')) p = await req.json().catch(() => ({}))
    else { const f = new URLSearchParams(await req.text()); f.forEach((v, k) => (p[k] = v)) }

    if (p.grant_type === 'authorization_code') {
      const codeHash = await sha256b64url(p.code || '')
      const { data: row } = await admin.from('suite_mcp_codes').select('*').eq('code_hash', codeHash).maybeSingle()
      if (!row) return json({ error: 'invalid_grant' }, 400)
      await admin.from('suite_mcp_codes').delete().eq('code_hash', codeHash) // single use
      if (new Date(row.expires_at) < new Date()) return json({ error: 'invalid_grant', error_description: 'code expired' }, 400)
      if (row.redirect_uri !== p.redirect_uri) return json({ error: 'invalid_grant', error_description: 'redirect mismatch' }, 400)
      if ((await sha256b64url(p.code_verifier || '')) !== row.code_challenge) return json({ error: 'invalid_grant', error_description: 'PKCE failed' }, 400)
      return json(await issueTokens(row.email, true), 200, { 'Cache-Control': 'no-store' })
    }

    if (p.grant_type === 'refresh_token') {
      const { data: row } = await admin.from('suite_mcp_tokens').select('email')
        .eq('token_hash', await sha256b64url(p.refresh_token || '')).eq('kind', 'refresh').maybeSingle()
      if (!row) return json({ error: 'invalid_grant' }, 400)
      return json(await issueTokens(row.email, false), 200, { 'Cache-Control': 'no-store' })
    }
    return json({ error: 'unsupported_grant_type' }, 400)
  }

  if (sub === '/') {
    const auth = req.headers.get('authorization') || ''
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null
    // Re-checked on every call, so removing someone from household_members
    // cuts off their existing tokens within the cache window.
    const ctx = await ctxForEmail(await emailForToken(bearer))
    if (!ctx) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', ...CORS, 'WWW-Authenticate': `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"` },
      })
    }
    if (req.method === 'GET') return new Response(null, { status: 405, headers: CORS })
    const payload = await req.json().catch(() => null)
    if (!payload) return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400)
    if (Array.isArray(payload)) {
      const out = []
      for (const msg of payload) {
        if (msg?.id !== undefined && msg?.id !== null) out.push(await handleRpc(msg, ctx))
        else await handleRpc(msg, ctx)
      }
      return json(out)
    }
    if (payload.id === undefined || payload.id === null) { await handleRpc(payload, ctx).catch(() => {}); return new Response(null, { status: 202, headers: CORS }) }
    return json(await handleRpc(payload, ctx))
  }

  return new Response('Not found', { status: 404, headers: CORS })
})
