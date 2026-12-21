-- phone_notes: notes saved from the Claude app, waiting for Nate's iPhone.
--
-- suite-mcp's note_save inserts here. An iPhone Shortcut calls the phone-notes
-- edge function, creates each note in Apple Notes, then acks it. leased_at stops
-- two overlapping runs creating the same note; a run that dies before its ack
-- leaves delivered_at null, so the note is offered again once the lease ends.
--
-- phone_notes_keys holds SHA-256 hashes of the Shortcut's key, never the key.
-- Service role only: RLS is on with no policies.
create table if not exists public.phone_notes (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null,
  title        text not null,
  body         text not null,
  created_at   timestamptz not null default now(),
  leased_at    timestamptz,
  delivered_at timestamptz
);
create index if not exists phone_notes_waiting_idx
  on public.phone_notes (user_id, created_at) where delivered_at is null;
alter table public.phone_notes enable row level security;

create table if not exists public.phone_notes_keys (
  key_hash   text primary key,
  user_id    uuid not null,
  label      text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
alter table public.phone_notes_keys enable row level security;
