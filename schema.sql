-- ============================================
--  Схема БД ludka-bot (два баланса) — ЧИСТАЯ УСТАНОВКА
--  ВНИМАНИЕ: drop cascade удаляет старые данные.
--  Для обновления БЕЗ потери данных запускай functions.sql.
-- ============================================

drop table if exists promocode_uses cascade;
drop table if exists promocodes cascade;
drop table if exists admins cascade;
drop table if exists settings cascade;
drop table if exists games cascade;
drop table if exists requests cascade;
drop table if exists pending_bans cascade;
drop table if exists bans cascade;
drop table if exists users cascade;

-- Пользователи (два баланса)
create table users (
  id            bigint primary key,
  username      text,
  first_name    text,
  game_balance  integer not null default 0,   -- пополнения/промокоды (нельзя вывести)
  cash_balance  integer not null default 0,   -- выигрыши/реф-бонус (можно вывести)
  games_count   integer not null default 0,
  wins_count    integer not null default 0,
  referrer_id   bigint references users(id),
  ref_earned    integer not null default 0,
  ref_count     integer not null default 0,
  created_at    timestamptz not null default now()
);

create table requests (
  id           bigserial primary key,
  user_id      bigint not null references users(id),
  type         text not null check (type in ('deposit', 'withdraw')),
  amount       integer not null check (amount > 0),
  gift         text,
  status       text not null default 'pending'
               check (status in ('pending', 'approved', 'declined')),
  admin_msg_id bigint,
  created_at   timestamptz not null default now(),
  resolved_at  timestamptz
);

create table games (
  id          bigserial primary key,
  user_id     bigint not null references users(id),
  game        text not null,
  mode        text,
  bet         integer not null,
  dice_value  integer,
  won         boolean not null,
  payout      integer not null default 0,
  created_at  timestamptz not null default now()
);

create table promocodes (
  id               bigserial primary key,
  code             text unique not null,
  reward           integer not null check (reward > 0),
  max_activations  integer not null check (max_activations > 0),
  used_count       integer not null default 0,
  active           boolean not null default true,
  created_by       bigint,
  created_at       timestamptz not null default now()
);

create table promocode_uses (
  id            bigserial primary key,
  promocode_id  bigint not null references promocodes(id),
  user_id       bigint not null references users(id),
  used_at       timestamptz not null default now(),
  unique (promocode_id, user_id)
);

create table admins (
  id        bigint primary key,
  added_by  bigint,
  added_at  timestamptz not null default now()
);

create table settings (
  key    text primary key,
  value  text
);

create table bans (
  id          bigint primary key,
  username    text,
  created_by  bigint,
  created_at  timestamptz not null default now()
);

create table pending_bans (
  username    text primary key,
  created_by  bigint,
  created_at  timestamptz not null default now()
);

create index idx_requests_status on requests(status);
create index idx_games_user on games(user_id);
create index idx_users_referrer on users(referrer_id);

-- ============================================
--  Атомарные функции
-- ============================================
create or replace function add_game_balance(p_user_id bigint, p_delta integer)
returns integer language plpgsql as $$
declare v integer;
begin
  update users set game_balance = game_balance + p_delta
    where id = p_user_id returning game_balance into v;
  return v;
end; $$;

create or replace function add_cash_balance(p_user_id bigint, p_delta integer)
returns integer language plpgsql as $$
declare v integer;
begin
  update users set cash_balance = cash_balance + p_delta
    where id = p_user_id returning cash_balance into v;
  return v;
end; $$;

create or replace function place_bet(p_user_id bigint, p_bet integer)
returns table(new_game integer, new_cash integer, success boolean)
language plpgsql as $$
declare g integer; c integer; fg integer; fc integer;
begin
  select game_balance, cash_balance into g, c
    from users where id = p_user_id for update;
  if g is null then
    new_game := 0; new_cash := 0; success := false; return next; return;
  end if;
  if g + c < p_bet then
    new_game := g; new_cash := c; success := false; return next; return;
  end if;
  fg := least(g, p_bet);
  fc := p_bet - fg;
  update users
    set game_balance = game_balance - fg,
        cash_balance = cash_balance - fc
    where id = p_user_id
    returning game_balance, cash_balance into g, c;
  new_game := g; new_cash := c; success := true; return next;
end; $$;

create or replace function record_win(p_user_id bigint, p_payout integer, p_win boolean)
returns table(new_game integer, new_cash integer)
language plpgsql as $$
declare g integer; c integer;
begin
  update users
    set cash_balance = cash_balance + p_payout,
        games_count = games_count + 1,
        wins_count = wins_count + (case when p_win then 1 else 0 end)
    where id = p_user_id
    returning game_balance, cash_balance into g, c;
  new_game := g; new_cash := c; return next;
end; $$;

create or replace function admin_stats(p_admin_ids bigint[])
returns table(
  total_deposit bigint, total_withdraw bigint,
  deposit_count bigint, withdraw_count bigint
)
language sql as $$
  select
    coalesce(sum(amount) filter (where type = 'deposit'), 0)  as total_deposit,
    coalesce(sum(amount) filter (where type = 'withdraw'), 0) as total_withdraw,
    count(*) filter (where type = 'deposit')  as deposit_count,
    count(*) filter (where type = 'withdraw') as withdraw_count
  from requests
  where status = 'approved' and not (user_id = any(p_admin_ids));
$$;

notify pgrst, 'reload schema';
