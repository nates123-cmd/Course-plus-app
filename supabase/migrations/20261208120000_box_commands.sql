-- box_commands: outbox for chat-triggered actions on the Beelink.
--
-- claude.ai cannot reach the home server, so suite-mcp inserts a row here and
-- the `chat-bridge` daemon on the box (user systemd unit, ~/apps/chat-bridge)
-- polls it, runs the matching handler from a fixed allowlist, and writes the
-- result back. Same shape as media_requests / reading_sync_requests.
--
-- Service role only: RLS is on with no policies, so neither the anon nor an
-- authenticated client key can read or queue commands.
create table if not exists public.box_commands (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null,
  kind        text not null,
  args        jsonb not null default '{}'::jsonb,
  status      text not null default 'pending'
              check (status in ('pending', 'running', 'done', 'failed')),
  result      jsonb,
  created_at  timestamptz not null default now(),
  finished_at timestamptz
);

create index if not exists box_commands_pending_idx
  on public.box_commands (created_at) where status = 'pending';

alter table public.box_commands enable row level security;
