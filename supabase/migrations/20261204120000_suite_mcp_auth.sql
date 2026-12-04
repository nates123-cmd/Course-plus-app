-- Auth tables for the `suite-mcp` connector (Stock + Cue tools for claude.ai).
-- Own tables, like ink_mcp_* and cp_mcp_*, so revoking one connector never
-- touches another. Tokens are stored as SHA-256 hashes, never raw.
-- RLS on with zero policies: only the service key (the edge function) reads them.

create table if not exists public.suite_mcp_codes (
  code_hash text primary key,
  code_challenge text not null,
  redirect_uri text not null,
  email text not null,
  expires_at timestamptz not null
);

create table if not exists public.suite_mcp_tokens (
  token_hash text primary key,
  kind text not null check (kind in ('access', 'refresh')),
  email text not null,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.suite_mcp_codes enable row level security;
alter table public.suite_mcp_tokens enable row level security;
