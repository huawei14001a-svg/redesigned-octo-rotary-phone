-- ============================================
--  Функции и миграция для ludka-bot (два баланса)
--  Запусти ВЕСЬ файл в Supabase → SQL Editor.
--  Безопасно для работающей базы: данные НЕ удаляются.
-- ============================================

-- 1. Колонки двух балансов
alter table users add column if not exists game_balance integer not null default 0;
alter table users add column if not exists cash_balance integer not null default 0;

-- 2. Перенос старого единого balance в игровой (один раз, если колонка есть)
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_name = 'users' and column_name = 'balance'
  ) then
    update users set game_balance = balance
      where game_balance = 0 and balance is not null and balance <> 0;
  end if;
end $$;

-- 3. Таблицы блокировки
create table if not exists bans (
  id          bigint primary key,
  username    text,
  created_by  bigint,
  created_at  timestamptz not null default now()
);
create table if not exists pending_bans (
  username    text primary key,
  created_by  bigint,
  created_at  timestamptz not null default now()
);

-- ============================================
--  Атомарные функции
-- ============================================

-- Зачисление на ИГРОВОЙ баланс (пополнение, промокод)
create or replace function add_game_balance(p_user_id bigint, p_delta integer)
returns integer language plpgsql as $$
declare v integer;
begin
  update users set game_balance = game_balance + p_delta
    where id = p_user_id returning game_balance into v;
  return v;
end; $$;

-- Зачисление на баланс ВЫВОДА (выигрыш, реф-бонус, возврат)
create or replace function add_cash_balance(p_user_id bigint, p_delta integer)
returns integer language plpgsql as $$
declare v integer;
begin
  update users set cash_balance = cash_balance + p_delta
    where id = p_user_id returning cash_balance into v;
  return v;
end; $$;

-- Списание ставки: сначала игровой, потом вывод. success=false если не хватает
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

-- Зачисление выигрыша на баланс вывода + статистика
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

-- Статистика для админки (без учёта админов)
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
