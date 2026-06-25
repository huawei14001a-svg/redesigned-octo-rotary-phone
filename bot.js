import { Bot, InlineKeyboard } from "grammy";
import { createClient } from "@supabase/supabase-js";
import "dotenv/config";

// ============================================================
//  Конфиг
// ============================================================
const BOT_TOKEN = process.env.BOT_TOKEN;

// Главные админы (по умолчанию 2). Могут всё: промокоды, добавлять админов,
// менять юзернейм для подарков, обрабатывать заявки.
// Обычные админы (добавляются через панель) — только заявки.
const MAIN_ADMIN_IDS = (process.env.MAIN_ADMIN_IDS || process.env.ADMIN_IDS || "")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter(Boolean);

if (!BOT_TOKEN) throw new Error("BOT_TOKEN не задан в .env");
if (MAIN_ADMIN_IDS.length === 0)
  throw new Error("MAIN_ADMIN_IDS не задан в .env");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

const bot = new Bot(BOT_TOKEN);

// Динамические данные (грузятся из БД при старте)
let giftUsername = process.env.ADMIN_GIFT_USERNAME || "admin"; // куда кидать подарки
let regularAdmins = new Set(); // доп. админы из БД
let bannedUsers = new Set(); // заблокированные (Telegram id)
let pendingBans = new Set(); // отложенные баны по юзернейму (нижний регистр)

const isMainAdmin = (id) => MAIN_ADMIN_IDS.includes(Number(id));
const isAdmin = (id) => isMainAdmin(id) || regularAdmins.has(Number(id));
const allAdminIds = () => [...new Set([...MAIN_ADMIN_IDS, ...regularAdmins])];

// Заблокировать по Telegram id: добавить в бан, обнулить баланс, убрать из pending
async function banUserById(id, username, adminId) {
  bannedUsers.add(Number(id));
  await supabase
    .from("users")
    .update({ game_balance: 0, cash_balance: 0 })
    .eq("id", id)
    .then(null, () => {});
  await supabase
    .from("bans")
    .upsert({ id, username: username || null, created_by: adminId || null })
    .then(null, (e) => console.error("ban insert:", e?.message));
  if (username) {
    const uname = String(username).toLowerCase();
    pendingBans.delete(uname);
    await supabase
      .from("pending_bans")
      .delete()
      .eq("username", uname)
      .then(null, () => {});
  }
}

// Заблокировать по юзернейму (если юзер известен — сразу; иначе отложенно)
async function banByUsername(adminId, raw) {
  const uname = String(raw).trim().replace(/^@/, "").toLowerCase();
  if (!uname) return { ok: false, msg: "Пустой юзернейм." };

  const { data: u } = await supabase
    .from("users")
    .select("id, username")
    .ilike("username", uname)
    .limit(1)
    .maybeSingle();

  if (u) {
    await banUserById(u.id, uname, adminId);
    return {
      ok: true,
      msg: `🚫 @${uname} (id ${u.id}) заблокирован, баланс обнулён.`,
    };
  }

  pendingBans.add(uname);
  await supabase
    .from("pending_bans")
    .upsert({ username: uname, created_by: adminId || null })
    .then(null, (e) => console.error("pending ban:", e?.message));
  return {
    ok: true,
    msg: `🚫 @${uname} пока не пользовался ботом. Будет заблокирован автоматически при первом действии.`,
  };
}

// Разблокировать по юзернейму
async function unbanByUsername(raw) {
  const uname = String(raw).trim().replace(/^@/, "").toLowerCase();
  let removedId = null;

  const { data: b } = await supabase
    .from("bans")
    .select("id")
    .ilike("username", uname)
    .limit(1)
    .maybeSingle();
  if (b) {
    removedId = b.id;
    bannedUsers.delete(Number(b.id));
    await supabase.from("bans").delete().eq("id", b.id);
  }

  pendingBans.delete(uname);
  await supabase.from("pending_bans").delete().eq("username", uname);

  if (!removedId) {
    const { data: u } = await supabase
      .from("users")
      .select("id")
      .ilike("username", uname)
      .limit(1)
      .maybeSingle();
    if (u && bannedUsers.has(Number(u.id))) {
      removedId = u.id;
      bannedUsers.delete(Number(u.id));
      await supabase.from("bans").delete().eq("id", u.id);
    }
  }

  return removedId
    ? { ok: true, msg: `✅ @${uname} разблокирован.` }
    : { ok: false, msg: `@${uname} не найден в списке банов.` };
}

// ============================================================
//  Константы экономики и игр
// ============================================================
const MIN_BET = 1;

// Реферальная система: 3% с проигранной ставки реферала (ставка >= 35)
const REF_PERCENT = 3;
const REF_MIN_BET = 35;

// Комиссия при пополнении (20%, округление вниз). На вывод/промокоды не влияет.
const DEPOSIT_COMMISSION = 0.20;
const netDeposit = (amount) => Math.floor(amount * (1 - DEPOSIT_COMMISSION));

// Чат, куда дублируются факт игры и исход (лента). Можно переопределить в .env
const GAME_LOG_CHAT_ID = Number(
  process.env.GAME_LOG_CHAT_ID || -1004423700894
);

// Маппинги значений Telegram-эмодзи (при необходимости поправь тут)
const FOOTBALL_GOAL = [3, 4, 5]; // ⚽ значения = гол
const BOWL_KNOCKED = { 1: 0, 2: 1, 3: 3, 4: 4, 5: 5, 6: 6 }; // 🎳 сбито кеглей

// Игры: объединены, у каждой свои режимы (variants), у режима бывают options
const GAMES = {
  dice: {
    emoji: "🎲",
    title: "🎲 Куб",
    variants: {
      parity: {
        label: "Чёт / Нечёт",
        mult: 1.5,
        options: { even: "Чёт", odd: "Нечёт" },
      },
      highlow: {
        label: "Больше / Меньше",
        mult: 1.5,
        options: { low: "Меньше (1–3)", high: "Больше (4–6)" },
      },
      number: {
        label: "Угадать число",
        mult: 2.5,
        options: { 1: "1", 2: "2", 3: "3", 4: "4", 5: "5", 6: "6" },
      },
    },
  },
  basket: {
    emoji: "🏀",
    title: "🏀 Баскет",
    variants: {
      normal: { label: "Обычный (гол)", mult: 1.5 },
      three: { label: "Охота за трёшкой ×2.5", mult: 2.5 },
    },
  },
  slots: {
    emoji: "🎰",
    title: "🎰 Слоты",
    variants: {
      play: { label: "Крутить", hint: "777 → ×15 · три одинаковых → ×2.5" },
    },
  },
  football: {
    emoji: "⚽",
    title: "⚽ Футбол",
    variants: {
      goal: { label: "Гол / Не гол", mult: 1.5 },
    },
  },
  bowling: {
    emoji: "🎳",
    title: "🎳 Боулинг",
    variants: {
      exact: {
        label: "Точное число кеглей ×3",
        mult: 3,
        // 0..6; четвёрка по API недостижима (декоративная кнопка)
        options: { 0: "0", 1: "1", 2: "2", 3: "3", 4: "4", 5: "5", 6: "6" },
      },
      parity: {
        label: "Чёт / Нечёт кеглей",
        mult: 1.5,
        options: { even: "Чёт", odd: "Нечёт" },
      },
    },
  },
  darts: {
    emoji: "🎯",
    title: "🎯 Дартс",
    variants: {
      color: {
        label: "Цвет",
        mult: 1.5,
        options: { red: "🔴 Красное", white: "⚪ Белое" },
      },
      center: { label: "Охота за центром ×2.5", mult: 2.5 },
    },
  },
};

// Суммы вывода и доступные подарки внутри каждой суммы
const WITHDRAW_TIERS = {
  50: ["Торт 🎂", "Букет 💐", "Ракета 🚀"],
  100: ["Кубок 🏆", "Кольцо 💍", "Алмаз 💎"],
  420: ["NFT 🖼"],
};

// ============================================================
//  Состояния в памяти (требуется ОДИН экземпляр бота)
// ============================================================
const awaiting = new Map(); // awaiting[userId] = { action: 'deposit'|'promo' }
const pendingGame = new Map(); // pendingGame[userId] = { gameKey, variant, option, stage }
const adminFlow = new Map(); // adminFlow[adminId] = { type, step, data }
const winBoost = new Set(); // userId с активным чит-выигрышем на следующую ставку

// ============================================================
//  Загрузка настроек и админов из БД
// ============================================================
async function loadSettings() {
  const { data } = await supabase
    .from("settings")
    .select("value")
    .eq("key", "gift_username")
    .maybeSingle();
  if (data?.value) {
    giftUsername = data.value;
  } else {
    await supabase.from("settings").insert({
      key: "gift_username",
      value: giftUsername,
    });
  }

  const { data: adm } = await supabase.from("admins").select("id");
  regularAdmins = new Set((adm || []).map((a) => Number(a.id)));

  const { data: bansData } = await supabase.from("bans").select("id");
  bannedUsers = new Set((bansData || []).map((b) => Number(b.id)));

  const { data: pb } = await supabase.from("pending_bans").select("username");
  pendingBans = new Set(
    (pb || []).map((p) => String(p.username).toLowerCase())
  );
}

// ============================================================
//  Хелперы
// ============================================================
function fmtUser(u) {
  if (!u) return "Игрок";
  if (u.username) return `@${u.username}`;
  return `${u.first_name || "Игрок"} (id ${u.id})`;
}

// Скрытое упоминание игрока: эмодзи-ссылка в начале сообщения (тегает, но не показывает @ник)
function tag(from, emoji = "🎮") {
  return `<a href="tg://user?id=${from.id}">${emoji}</a> `;
}

function isPrivateChat(ctx) {
  return ctx.chat?.type === "private";
}

async function sendToPrivate(userId, text, extra = {}) {
  try {
    await bot.api.sendMessage(userId, text, { parse_mode: "HTML", ...extra });
    return true;
  } catch (e) {
    console.error(`Не смог написать в ЛС ${userId}:`, e.message);
    return false;
  }
}

async function safeDelete(ctx) {
  try {
    await ctx.deleteMessage();
  } catch (e) {
    /* сообщение уже удалено или нет прав — не критично */
  }
}

async function editOrReply(ctx, text, extra = {}) {
  try {
    await ctx.editMessageText(text, { parse_mode: "HTML", ...extra });
  } catch {
    await ctx.reply(text, { parse_mode: "HTML", ...extra });
  }
}

// Проверка владельца инлайн-меню (чтобы чужие не жали кнопки в группе)
async function ensureOwner(ctx, ownerId) {
  if (ctx.from.id !== Number(ownerId)) {
    await ctx.answerCallbackQuery({ text: "Это меню другого игрока 🚫" });
    return false;
  }
  return true;
}

// Сумма пополнения: делится на 15 или 25, либо представима как 15a + 25b
function isValidDepositAmount(n) {
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n % 15 === 0 || n % 25 === 0) return true;
  for (let b = 0; b * 25 <= n; b++) {
    if ((n - b * 25) % 15 === 0) return true;
  }
  return false;
}

// ============================================================
//  Работа с БД (пользователи, баланс)
// ============================================================
async function ensureUser(from, referrerId = null) {
  const { data } = await supabase
    .from("users")
    .select("*")
    .eq("id", from.id)
    .maybeSingle();

  if (data) {
    if (data.username !== from.username || data.first_name !== from.first_name) {
      await supabase
        .from("users")
        .update({ username: from.username, first_name: from.first_name })
        .eq("id", from.id);
    }
    return data;
  }

  // привязка реферера (нельзя себя; должен существовать)
  let validReferrer = null;
  if (referrerId && referrerId !== from.id) {
    const { data: ref } = await supabase
      .from("users")
      .select("id")
      .eq("id", referrerId)
      .maybeSingle();
    if (ref) validReferrer = referrerId;
  }

  const { data: created, error } = await supabase
    .from("users")
    .insert({
      id: from.id,
      username: from.username || null,
      first_name: from.first_name || null,
      game_balance: 0,
      cash_balance: 0,
      referrer_id: validReferrer,
    })
    .select()
    .single();

  if (error) throw error;

  if (validReferrer) {
    const { data: refUser } = await supabase
      .from("users")
      .select("ref_count")
      .eq("id", validReferrer)
      .single();
    await supabase
      .from("users")
      .update({ ref_count: (refUser?.ref_count || 0) + 1 })
      .eq("id", validReferrer);

    await sendToPrivate(
      validReferrer,
      `🎉 По твоей ссылке зарегистрировался ${fmtUser({
        username: from.username,
        first_name: from.first_name,
        id: from.id,
      })}!\nТы будешь получать ${REF_PERCENT}% с его проигранных ставок (от ${REF_MIN_BET} ⭐).`
    );
  }

  return created;
}

async function getUserById(id) {
  const { data } = await supabase
    .from("users")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  return data || { id, username: null, first_name: null };
}

// Получить оба баланса
async function getBalances(userId) {
  const { data } = await supabase
    .from("users")
    .select("game_balance, cash_balance")
    .eq("id", userId)
    .single();
  const game = data?.game_balance ?? 0;
  const cash = data?.cash_balance ?? 0;
  return { game, cash, total: game + cash };
}

// Зачисление на ИГРОВОЙ баланс (пополнение, промокод), с фолбэком
async function addGameBalance(userId, delta) {
  const { data, error } = await supabase.rpc("add_game_balance", {
    p_user_id: userId,
    p_delta: delta,
  });
  if (!error && data != null) return data;
  const b = await getBalances(userId);
  const next = b.game + delta;
  await supabase
    .from("users")
    .update({ game_balance: next })
    .eq("id", userId);
  return next;
}

// Зачисление на баланс ВЫВОДА (выигрыш, реф-бонус, возврат), с фолбэком
async function addCashBalance(userId, delta) {
  const { data, error } = await supabase.rpc("add_cash_balance", {
    p_user_id: userId,
    p_delta: delta,
  });
  if (!error && data != null) return data;
  const b = await getBalances(userId);
  const next = b.cash + delta;
  await supabase
    .from("users")
    .update({ cash_balance: next })
    .eq("id", userId);
  return next;
}

// Списание ставки: сначала игровой, потом вывод. Возвращает {ok, game, cash}
async function placeBet(userId, bet) {
  const { data, error } = await supabase.rpc("place_bet", {
    p_user_id: userId,
    p_bet: bet,
  });
  if (!error && data && data[0]) {
    return {
      ok: !!data[0].success,
      game: data[0].new_game,
      cash: data[0].new_cash,
    };
  }
  // фолбэк
  const b = await getBalances(userId);
  if (b.total < bet) return { ok: false, game: b.game, cash: b.cash };
  const fromGame = Math.min(b.game, bet);
  const fromCash = bet - fromGame;
  await supabase
    .from("users")
    .update({ game_balance: b.game - fromGame, cash_balance: b.cash - fromCash })
    .eq("id", userId);
  return { ok: true, game: b.game - fromGame, cash: b.cash - fromCash };
}

// Зачисление выигрыша на баланс вывода + статистика, с фолбэком
async function recordWin(userId, payout, win) {
  const { data, error } = await supabase.rpc("record_win", {
    p_user_id: userId,
    p_payout: payout,
    p_win: win,
  });
  if (!error && data && data[0]) {
    return { game: data[0].new_game, cash: data[0].new_cash };
  }
  const { data: u } = await supabase
    .from("users")
    .select("game_balance, cash_balance, games_count, wins_count")
    .eq("id", userId)
    .single();
  const cash = (u?.cash_balance || 0) + payout;
  await supabase
    .from("users")
    .update({
      cash_balance: cash,
      games_count: (u?.games_count || 0) + 1,
      wins_count: (u?.wins_count || 0) + (win ? 1 : 0),
    })
    .eq("id", userId);
  return { game: u?.game_balance || 0, cash };
}

// ============================================================
//  Логика игр
// ============================================================
function decodeSlot(value) {
  const v = value - 1;
  const reels = [v & 3, (v >> 2) & 3, (v >> 4) & 3];
  const names = { 0: "BAR", 1: "Ягоды 🍇", 2: "Лимон 🍋", 3: "7️⃣" };
  return { reels, names };
}

// Возвращает { won, mult, label }
function evaluate(gameKey, variant, option, value) {
  switch (gameKey) {
    case "dice": {
      const v = value;
      const label = `Выпало: ${v}`;
      if (variant === "parity") {
        const even = v % 2 === 0;
        return { won: option === "even" ? even : !even, mult: 1.5, label };
      }
      if (variant === "highlow") {
        return { won: option === "low" ? v <= 3 : v >= 4, mult: 1.5, label };
      }
      return { won: v === Number(option), mult: 2.5, label }; // number
    }
    case "basket": {
      const v = value;
      let label;
      if (v <= 3) label = "Не гол ❌";
      else if (v === 4) label = "Гол ⚽";
      else label = "Точное попадание 🎯";
      if (variant === "three") return { won: v === 5, mult: 2.5, label };
      return { won: v >= 4, mult: 1.5, label }; // normal
    }
    case "slots": {
      const { reels, names } = decodeSlot(value);
      const [a, b, c] = reels;
      if (a === b && b === c) {
        if (a === 3)
          return { won: true, mult: 15, label: "🎰 777 — ДЖЕКПОТ!" };
        return { won: true, mult: 2.5, label: `${names[a]} ×2.5` };
      }
      return { won: false, mult: 0, label: "Не удача ❌" };
    }
    case "football": {
      const won = FOOTBALL_GOAL.includes(value);
      return { won, mult: 1.5, label: won ? "Гол ⚽" : "Не гол ❌" };
    }
    case "bowling": {
      const remain = 6 - BOWL_KNOCKED[value];
      const label = `Осталось кеглей: ${remain}`;
      if (variant === "exact")
        return { won: remain === Number(option), mult: 3, label };
      const even = remain % 2 === 0; // parity
      return { won: option === "even" ? even : !even, mult: 1.5, label };
    }
    case "darts": {
      const v = value;
      // 1 = дротик мимо мишени → ставка сгорает в любом случае
      if (v === 1) return { won: false, mult: 0, label: "Промах ❌" };
      let label;
      if (v === 6) label = "Центр 🎯 (красное)";
      else if (v % 2 === 0) label = "Красное 🔴"; // 2, 4
      else label = "Белое ⚪"; // 3, 5
      if (variant === "center") return { won: v === 6, mult: 2.5, label };
      const red = v % 2 === 0; // 2,4,6 = красное; 3,5 = белое
      return { won: option === "red" ? red : !red, mult: 1.5, label };
    }
  }
  return { won: false, mult: 0, label: "?" };
}

// ============================================================
//  Клавиатуры
// ============================================================
function gameMenuKb(ownerId) {
  const kb = new InlineKeyboard();
  const keys = Object.keys(GAMES);
  keys.forEach((k, i) => {
    kb.text(GAMES[k].title, `g:${k}:${ownerId}`);
    if ((i + 1) % 2 === 0) kb.row();
  });
  return kb;
}

function variantKb(gameKey, ownerId) {
  const kb = new InlineKeyboard();
  const vars = GAMES[gameKey].variants;
  Object.keys(vars).forEach((vk) => {
    kb.text(vars[vk].label, `gv:${gameKey}:${vk}:${ownerId}`).row();
  });
  kb.text("« Назад", `gback:${ownerId}`);
  return kb;
}

function optionKb(gameKey, variant, ownerId) {
  const kb = new InlineKeyboard();
  const opts = GAMES[gameKey].variants[variant].options;
  const keys = Object.keys(opts);
  const perRow = keys.length > 3 ? 3 : 2;
  keys.forEach((ok, i) => {
    kb.text(opts[ok], `go:${gameKey}:${variant}:${ok}:${ownerId}`);
    if ((i + 1) % perRow === 0) kb.row();
  });
  return kb;
}

function profileKeyboard(refLink) {
  const kb = new InlineKeyboard()
    .text("➕ Пополнить", "act_deposit")
    .text("➖ Вывести", "act_withdraw")
    .row()
    .text("🎟 Промокод", "act_promo")
    .text("🎮 Играть", "act_play")
    .row();
  if (refLink) {
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(
      refLink
    )}&text=${encodeURIComponent("Заходи играть! 🎰")}`;
    kb.url("📤 Поделиться ссылкой", shareUrl);
  }
  return kb;
}

function withdrawTierKb() {
  const kb = new InlineKeyboard();
  const amounts = Object.keys(WITHDRAW_TIERS);
  amounts.forEach((amt, i) => {
    kb.text(`${amt} ⭐`, `wdamt:${amt}`);
    if ((i + 1) % 2 === 0) kb.row();
  });
  return kb;
}

function withdrawGiftKb(amount) {
  const kb = new InlineKeyboard();
  (WITHDRAW_TIERS[amount] || []).forEach((g, i) => {
    kb.text(g, `wdgift:${amount}:${i}`).row();
  });
  kb.text("« Назад", "wdback");
  return kb;
}

function adminPanelKb(main) {
  const kb = new InlineKeyboard();
  if (main) kb.text("➕ Создать промокод", "adm:promo").row();
  kb.text("💳 Заявки: пополнения", "adm:dep").row();
  kb.text("💸 Заявки: выводы", "adm:wd").row();
  kb.text("📊 Статистика", "adm:stats").row();
  if (main) kb.text("👑 Управление админами", "adm:admins").row();
  return kb;
}

// ============================================================
//  Глобальная проверка блокировки (выполняется ПЕРВОЙ)
// ============================================================
bot.use(async (ctx, next) => {
  const from = ctx.from;
  if (!from) return next();
  const uid = Number(from.id);
  const uname = from.username ? from.username.toLowerCase() : null;

  // отложенный бан по юзернейму: как только юзер появился — баним по id
  if (uname && pendingBans.has(uname) && !bannedUsers.has(uid)) {
    await banUserById(uid, uname, null);
  }

  if (bannedUsers.has(uid)) {
    if (ctx.callbackQuery) {
      try {
        await ctx.answerCallbackQuery({ text: "Доступ заблокирован" });
      } catch (e) {}
      return; // не пускаем дальше
    }
    const text = ctx.message?.text || "";
    if (text.startsWith("/start")) {
      try {
        await ctx.reply("⛔ Ваша учётная запись заблокирована.");
      } catch (e) {}
    }
    return; // игнорируем все сообщения заблокированных
  }

  return next();
});

// ============================================================
//  /start (+ реф-ссылка)
// ============================================================
bot.command("start", async (ctx) => {
  const payload = (ctx.match || "").toString().trim();
  let referrerId = null;
  if (payload && /^\d+$/.test(payload)) referrerId = Number(payload);

  const existed = await supabase
    .from("users")
    .select("id")
    .eq("id", ctx.from.id)
    .maybeSingle()
    .then((r) => r.data);

  await ensureUser(ctx.from, referrerId);

  let welcome =
    "🎰 <b>Добро пожаловать!</b>\n\n" +
    "• /game — игры и ставки\n" +
    "• /pay — пополнить баланс\n" +
    "• /prof — профиль, промокод и реф-ссылка\n\n" +
    "Удачи! 🍀";
  if (!existed && referrerId && referrerId !== ctx.from.id)
    welcome += "\n\n👥 Ты пришёл по приглашению — добро пожаловать!";

  await ctx.reply(welcome, { parse_mode: "HTML" });
});

// ============================================================
//  /prof — профиль (в группе уходит в ЛС)
// ============================================================
bot.command("prof", showProfile);

async function showProfile(ctx) {
  const u = await ensureUser(ctx.from);
  const botUsername = ctx.me.username;
  const refLink = `https://t.me/${botUsername}?start=${u.id}`;

  const text =
    `👤 <b>Профиль</b> ${fmtUser(u)}\n\n` +
    `🎮 Игровой баланс: <b>${u.game_balance} ⭐</b>\n` +
    `💎 Доступно к выводу: <b>${u.cash_balance} ⭐</b>\n` +
    `🎲 Игр: <b>${u.games_count}</b> · 🏆 Побед: <b>${u.wins_count}</b>\n\n` +
    `ℹ️ Игровые звёзды нужно отыграть ставками — выигрыши идут в баланс на вывод.\n\n` +
    `👥 <b>Рефералы</b>\n` +
    `${REF_PERCENT}% с проигранных ставок друзей (от ${REF_MIN_BET} ⭐).\n` +
    `Приглашено: <b>${u.ref_count}</b> · Заработано: <b>${u.ref_earned} ⭐</b>\n\n` +
    `🔗 Твоя ссылка:\n<code>${refLink}</code>`;

  const opts = {
    parse_mode: "HTML",
    reply_markup: profileKeyboard(refLink),
    link_preview_options: { is_disabled: true },
  };

  if (isPrivateChat(ctx)) return ctx.reply(text, opts);

  const ok = await sendToPrivate(u.id, text, opts);
  await ctx.reply(
    ok
      ? "📩 Профиль отправлен тебе в личку."
      : `⚠ Не могу написать в личку. Открой бота и нажми Start: @${botUsername}`,
    { reply_to_message_id: ctx.message?.message_id }
  );
}

// ============================================================
//  /pay — пополнение (в группе уходит в ЛС)
// ============================================================
bot.command("pay", startDeposit);

async function startDeposit(ctx) {
  await ensureUser(ctx.from);
  const userId = ctx.from.id;
  pendingGame.delete(userId);

  const arg = (ctx.match || "").toString().trim();
  if (arg) {
    const amount = Number(arg.replace(",", "."));
    if (!isValidDepositAmount(amount)) {
      return replyDeposit(
        ctx,
        "⚠ <b>Неверная сумма.</b> Делится на 15 или 25 (15, 25, 30, 40, 45, 50, 60, 75…).\nПример: <code>/pay 50</code>"
      );
    }
    awaiting.delete(userId);
    return createDeposit(ctx, amount);
  }

  awaiting.set(userId, { action: "deposit" });
  return replyDeposit(
    ctx,
    "💳 <b>Пополнение</b>\nНапиши сумму звёзд (делится на 15 или 25: 15, 25, 30, 40, 45, 50, 60, 75…).\nНапример: <code>50</code>"
  );
}

// Ответ для пополнения: в ЛС — прямо; в группе — в личку + уведомление
async function replyDeposit(ctx, text, extra = {}) {
  if (isPrivateChat(ctx)) {
    return ctx.reply(text, { parse_mode: "HTML", ...extra });
  }
  const ok = await sendToPrivate(ctx.from.id, text, extra);
  await ctx.reply(
    ok
      ? "📩 Ответ отправлен тебе в личку."
      : `⚠ Не могу написать в личку. Открой бота: @${ctx.me.username}`,
    { reply_to_message_id: ctx.message?.message_id }
  );
}

// ============================================================
//  /game — выбор игры
// ============================================================
bot.command("game", async (ctx) => {
  await ensureUser(ctx.from);
  awaiting.delete(ctx.from.id);
  pendingGame.delete(ctx.from.id);
  await ctx.reply("🎮 Выбери игру:", {
    reply_markup: gameMenuKb(ctx.from.id),
  });
});

// ============================================================
//  /cancel — сброс ожиданий
// ============================================================
bot.command("cancel", async (ctx) => {
  const had =
    awaiting.has(ctx.from.id) ||
    pendingGame.has(ctx.from.id) ||
    adminFlow.has(ctx.from.id);
  awaiting.delete(ctx.from.id);
  pendingGame.delete(ctx.from.id);
  adminFlow.delete(ctx.from.id);
  await ctx.reply(had ? "✖ Отменено." : "Нечего отменять.");
});

// Чит-команда: следующая ставка гарантированно победная
bot.command("ludoudachapobedabust", async (ctx) => {
  winBoost.add(ctx.from.id);
  await ctx.reply(
    "🍀 Удача активирована! Твоя следующая ставка будет победной."
  );
});

// ============================================================
//  /adm — админ-панель
// ============================================================
bot.command("adm", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return;
  const main = isMainAdmin(ctx.from.id);
  const text =
    `🛠 <b>Админ-панель</b>\n` +
    `Роль: ${main ? "главный админ 👑" : "админ"}\n` +
    `Юзернейм для подарков: @${giftUsername}`;
  const opts = { parse_mode: "HTML", reply_markup: adminPanelKb(main) };

  if (isPrivateChat(ctx)) return ctx.reply(text, opts);
  const ok = await sendToPrivate(ctx.from.id, text, opts);
  await ctx.reply(
    ok ? "🛠 Панель отправлена в личку." : `⚠ Открой бота: @${ctx.me.username}`
  );
});

// ============================================================
//  ИГРОВОЙ ПОТОК (инлайн-кнопки, привязка к владельцу)
// ============================================================

// выбор игры
bot.callbackQuery(/^g:([^:]+):(\d+)$/, async (ctx) => {
  const gameKey = ctx.match[1];
  const ownerId = ctx.match[2];
  if (!(await ensureOwner(ctx, ownerId))) return;
  const game = GAMES[gameKey];
  if (!game) return ctx.answerCallbackQuery();
  await ctx.answerCallbackQuery();
  await safeDelete(ctx); // удаляем меню выбора игры

  const variantKeys = Object.keys(game.variants);
  if (variantKeys.length > 1) {
    await ctx.reply(`${game.title} — выбери режим:`, {
      reply_markup: variantKb(gameKey, ownerId),
    });
  } else {
    await proceedAfterVariant(ctx, gameKey, variantKeys[0], ownerId);
  }
});

// назад к выбору игры
bot.callbackQuery(/^gback:(\d+)$/, async (ctx) => {
  const ownerId = ctx.match[1];
  if (!(await ensureOwner(ctx, ownerId))) return;
  await ctx.answerCallbackQuery();
  await safeDelete(ctx);
  await ctx.reply("🎮 Выбери игру:", { reply_markup: gameMenuKb(ownerId) });
});

// выбор режима
bot.callbackQuery(/^gv:([^:]+):([^:]+):(\d+)$/, async (ctx) => {
  const [, gameKey, variant, ownerId] = ctx.match;
  if (!(await ensureOwner(ctx, ownerId))) return;
  await ctx.answerCallbackQuery();
  await safeDelete(ctx);
  await proceedAfterVariant(ctx, gameKey, variant, ownerId);
});

// выбор варианта (опции)
bot.callbackQuery(/^go:([^:]+):([^:]+):([^:]+):(\d+)$/, async (ctx) => {
  const [, gameKey, variant, option, ownerId] = ctx.match;
  if (!(await ensureOwner(ctx, ownerId))) return;
  await ctx.answerCallbackQuery();
  await safeDelete(ctx);
  pendingGame.set(Number(ownerId), {
    gameKey,
    variant,
    option,
    stage: "bet",
  });
  await askBet(ctx, gameKey, variant, option);
});

// «Играть снова» — повтор той же игры/режима/варианта, сразу к ставке
bot.callbackQuery(/^again:([^:]+):([^:]+):([^:]+):(\d+)$/, async (ctx) => {
  const [, gameKey, variant, optionRaw, ownerId] = ctx.match;
  if (!(await ensureOwner(ctx, ownerId))) return;
  await ctx.answerCallbackQuery();
  const game = GAMES[gameKey];
  if (!game || !game.variants[variant])
    return ctx.reply("⚠ Игра недоступна, открой /game.");
  // убираем кнопку у старого результата, чтобы не нажимали повторно
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  } catch (e) {}
  const option = optionRaw === "-" ? null : optionRaw;
  pendingGame.set(Number(ownerId), { gameKey, variant, option, stage: "bet" });
  await askBet(ctx, gameKey, variant, option);
});

// «Бросить» — быстрый повтор ТОЙ ЖЕ ставкой (без ввода суммы)
bot.callbackQuery(
  /^replay:([^:]+):([^:]+):([^:]+):(\d+):(\d+)$/,
  async (ctx) => {
    const [, gameKey, variant, optionRaw, betStr, ownerId] = ctx.match;
    if (!(await ensureOwner(ctx, ownerId))) return;
    await ctx.answerCallbackQuery();
    const game = GAMES[gameKey];
    if (!game || !game.variants[variant])
      return ctx.reply("⚠ Игра недоступна, открой /game.");
    // убираем кнопки у старого результата
    try {
      await ctx.editMessageReplyMarkup({ reply_markup: undefined });
    } catch (e) {}
    const option = optionRaw === "-" ? null : optionRaw;
    const bet = Number(betStr);
    pendingGame.delete(Number(ownerId));
    await startRound(ctx, gameKey, variant, option, bet);
  }
);

async function proceedAfterVariant(ctx, gameKey, variant, ownerId) {
  const v = GAMES[gameKey].variants[variant];
  if (v.options) {
    await ctx.reply(`${GAMES[gameKey].title} — ${v.label}\nВыбери вариант:`, {
      reply_markup: optionKb(gameKey, variant, ownerId),
    });
  } else {
    pendingGame.set(Number(ownerId), {
      gameKey,
      variant,
      option: null,
      stage: "bet",
    });
    await askBet(ctx, gameKey, variant, null);
  }
}

async function askBet(ctx, gameKey, variant, option) {
  const game = GAMES[gameKey];
  const v = game.variants[variant];
  const optLabel = option && v.options ? v.options[option] : null;
  const b = await getBalances(ctx.from.id);

  let info = `${game.title}`;
  if (variant !== "play" && v.label) info += ` — ${v.label}`;
  info += "\n";
  if (optLabel) info += `Вариант: ${optLabel}\n`;
  if (v.hint) info += `${v.hint}\n`;
  else if (v.mult) info += `Множитель: ×${v.mult}\n`;
  info += `🎮 Игровой: ${b.game} ⭐ · 💎 Вывод: ${b.cash} ⭐\n\nНапиши ставку (число, минимум ${MIN_BET}):`;

  await ctx.reply(info);
}

// ============================================================
//  ПРОФИЛЬ: действия (всегда в ЛС-контексте)
// ============================================================
bot.callbackQuery("act_deposit", async (ctx) => {
  await ctx.answerCallbackQuery();
  pendingGame.delete(ctx.from.id);
  awaiting.set(ctx.from.id, { action: "deposit" });
  await ctx.reply(
    "💳 Напиши сумму пополнения (делится на 15 или 25: 15, 25, 30, 40, 45, 50, 60, 75…)."
  );
});

bot.callbackQuery("act_promo", async (ctx) => {
  await ctx.answerCallbackQuery();
  pendingGame.delete(ctx.from.id);
  awaiting.set(ctx.from.id, { action: "promo" });
  await ctx.reply("🎟 Введи промокод:");
});

bot.callbackQuery("act_play", async (ctx) => {
  await ctx.answerCallbackQuery();
  awaiting.delete(ctx.from.id);
  pendingGame.delete(ctx.from.id);
  await ctx.reply("🎮 Выбери игру:", {
    reply_markup: gameMenuKb(ctx.from.id),
  });
});

bot.callbackQuery("act_withdraw", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.reply("💸 Выбери сумму вывода:", {
    reply_markup: withdrawTierKb(),
  });
});

// выбор суммы вывода
bot.callbackQuery(/^wdamt:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const amount = Number(ctx.match[1]);
  if (!WITHDRAW_TIERS[amount]) return ctx.reply("⚠ Сумма недоступна.");
  const b = await getBalances(ctx.from.id);
  if (b.cash < amount)
    return ctx.reply(
      `⚠ Недостаточно средств для вывода ${amount} ⭐.\nДоступно к выводу: ${b.cash} ⭐.\n(Игровой баланс ${b.game} ⭐ нужно сначала отыграть.)`
    );
  await safeDelete(ctx);
  await ctx.reply(`🎁 Выбери подарок на ${amount} ⭐:`, {
    reply_markup: withdrawGiftKb(amount),
  });
});

// назад к суммам
bot.callbackQuery("wdback", async (ctx) => {
  await ctx.answerCallbackQuery();
  await safeDelete(ctx);
  await ctx.reply("💸 Выбери сумму вывода:", {
    reply_markup: withdrawTierKb(),
  });
});

// выбор подарка → создаём заявку на вывод
bot.callbackQuery(/^wdgift:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const amount = Number(ctx.match[1]);
  const idx = Number(ctx.match[2]);
  const gift = WITHDRAW_TIERS[amount]?.[idx];
  if (!gift) return ctx.reply("⚠ Подарок не найден.");
  await safeDelete(ctx);
  await createWithdraw(ctx, amount, gift);
});

// ============================================================
//  АДМИН-ПАНЕЛЬ: колбэки
// ============================================================
bot.callbackQuery("adm:promo", async (ctx) => {
  if (!isMainAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Только для главных админов" });
  await ctx.answerCallbackQuery();
  adminFlow.set(ctx.from.id, { type: "promo", step: "code", data: {} });
  await ctx.reply("📝 Введи название промокода (латиница/цифры/_, 2–32):");
});

bot.callbackQuery("adm:dep", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  await ctx.answerCallbackQuery();
  await listRequests(ctx, "deposit");
});

bot.callbackQuery("adm:wd", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  await ctx.answerCallbackQuery();
  await listRequests(ctx, "withdraw");
});

// Статистика: суммарно пополнено/выведено без учёта админов
bot.callbackQuery("adm:stats", async (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.answerCallbackQuery();
  await ctx.answerCallbackQuery();

  const adminIds = allAdminIds();
  let dep = 0,
    wd = 0,
    depN = 0,
    wdN = 0;

  const { data, error } = await supabase.rpc("admin_stats", {
    p_admin_ids: adminIds,
  });
  if (!error && data && data[0]) {
    dep = Number(data[0].total_deposit) || 0;
    wd = Number(data[0].total_withdraw) || 0;
    depN = Number(data[0].deposit_count) || 0;
    wdN = Number(data[0].withdraw_count) || 0;
  } else {
    // фолбэк: считаем в JS
    const { data: reqs } = await supabase
      .from("requests")
      .select("type, amount, user_id, status")
      .eq("status", "approved");
    for (const r of reqs || []) {
      if (adminIds.includes(Number(r.user_id))) continue;
      if (r.type === "deposit") {
        dep += r.amount;
        depN++;
      } else if (r.type === "withdraw") {
        wd += r.amount;
        wdN++;
      }
    }
  }

  await ctx.reply(
    `📊 <b>Статистика</b> (без учёта админов)\n\n` +
      `💳 Пополнено всего: <b>${dep} ⭐</b> (${depN} заявок)\n` +
      `💸 Выведено всего: <b>${wd} ⭐</b> (${wdN} заявок)\n` +
      `📈 Разница (пополнения − выводы): <b>${dep - wd} ⭐</b>`,
    { parse_mode: "HTML" }
  );
});

bot.callbackQuery("adm:admins", async (ctx) => {
  if (!isMainAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Только для главных админов" });
  await ctx.answerCallbackQuery();
  const kb = new InlineKeyboard()
    .text("➕ Добавить админа", "adm:addadmin")
    .row()
    .text("✏️ Сменить юзернейм подарков", "adm:setgift")
    .row()
    .text("📋 Список админов", "adm:listadmins")
    .row()
    .text("🚫 Заблокировать", "adm:ban")
    .text("✅ Разблокировать", "adm:unban")
    .row()
    .text("📋 Список банов", "adm:listbans");
  await ctx.reply("👑 Управление админами:", { reply_markup: kb });
});

bot.callbackQuery("adm:ban", async (ctx) => {
  if (!isMainAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Нет доступа" });
  await ctx.answerCallbackQuery();
  adminFlow.set(ctx.from.id, { type: "ban", step: "username", data: {} });
  await ctx.reply(
    "🚫 Пришли @username для блокировки.\nБаланс будет обнулён, доступ к боту закрыт."
  );
});

bot.callbackQuery("adm:unban", async (ctx) => {
  if (!isMainAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Нет доступа" });
  await ctx.answerCallbackQuery();
  adminFlow.set(ctx.from.id, { type: "unban", step: "username", data: {} });
  await ctx.reply("✅ Пришли @username для разблокировки:");
});

bot.callbackQuery("adm:listbans", async (ctx) => {
  if (!isMainAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Нет доступа" });
  await ctx.answerCallbackQuery();
  const { data: bans } = await supabase
    .from("bans")
    .select("id, username")
    .order("created_at", { ascending: false })
    .limit(50);
  const list =
    (bans || [])
      .map((b) => `🚫 ${b.username ? "@" + b.username : ""} (id ${b.id})`)
      .join("\n") || "— нет —";
  const pend =
    [...pendingBans].map((u) => `⏳ @${u}`).join("\n") || "— нет —";
  await ctx.reply(
    `📋 <b>Баны</b>\n\n${list}\n\n<b>Отложенные (по юзернейму):</b>\n${pend}`,
    { parse_mode: "HTML" }
  );
});

bot.callbackQuery("adm:addadmin", async (ctx) => {
  if (!isMainAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Нет доступа" });
  await ctx.answerCallbackQuery();
  adminFlow.set(ctx.from.id, { type: "addadmin", step: "id", data: {} });
  await ctx.reply(
    "👤 Пришли Telegram ID нового админа (число). Узнать ID: @userinfobot\n(Новый админ сможет только обрабатывать заявки.)"
  );
});

bot.callbackQuery("adm:setgift", async (ctx) => {
  if (!isMainAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Нет доступа" });
  await ctx.answerCallbackQuery();
  adminFlow.set(ctx.from.id, { type: "setgift", step: "username", data: {} });
  await ctx.reply("✏️ Пришли новый юзернейм для подарков (без @):");
});

bot.callbackQuery("adm:listadmins", async (ctx) => {
  if (!isMainAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Нет доступа" });
  await ctx.answerCallbackQuery();
  const mains = MAIN_ADMIN_IDS.map((id) => `👑 ${id} (главный)`).join("\n");
  const regs =
    [...regularAdmins].map((id) => `👤 ${id}`).join("\n") || "— нет —";
  await ctx.reply(`📋 <b>Админы</b>\n\n${mains}\n${regs}`, {
    parse_mode: "HTML",
  });
});

// Список заявок (для панели)
async function listRequests(ctx, type) {
  const { data: reqs } = await supabase
    .from("requests")
    .select("*")
    .eq("type", type)
    .eq("status", "pending")
    .order("id");

  if (!reqs || reqs.length === 0)
    return ctx.reply(
      `Нет заявок (${type === "deposit" ? "пополнения" : "выводы"}).`
    );

  for (const r of reqs) {
    const u = await getUserById(r.user_id);
    const okLabel = type === "deposit" ? "✅ Подтвердить" : "✅ Выполнил";
    const prefix = type === "deposit" ? "dep" : "wd";
    const kb = new InlineKeyboard()
      .text(okLabel, `${prefix}_ok_${r.id}`)
      .text("❌ Отклонить", `${prefix}_no_${r.id}`);
    const giftLine = r.gift ? `\nПодарок: <b>${r.gift}</b>` : "";
    await ctx.reply(
      `#${r.id} • ${fmtUser(u)}\nСумма: <b>${r.amount} ⭐</b>${giftLine}`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  }
}

// ============================================================
//  Заявки: подтверждение/отклонение пополнения
// ============================================================
bot.callbackQuery(/^dep_(ok|no)_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Нет доступа" });
  const decision = ctx.match[1];
  const reqId = Number(ctx.match[2]);

  const { data: req } = await supabase
    .from("requests")
    .select("*")
    .eq("id", reqId)
    .single();
  if (!req) return ctx.answerCallbackQuery({ text: "Не найдено" });
  if (req.status !== "pending")
    return ctx.answerCallbackQuery({ text: "Уже обработано" });
  await ctx.answerCallbackQuery();

  if (decision === "ok") {
    const credited = netDeposit(req.amount);
    const gameBal = await addGameBalance(req.user_id, credited);
    await supabase
      .from("requests")
      .update({ status: "approved", resolved_at: new Date().toISOString() })
      .eq("id", reqId);
    await sendToPrivate(
      req.user_id,
      `✅ Пополнение #${reqId} подтверждено!\nГифтами: ${req.amount} ⭐ · комиссия 20%\nЗачислено на игровой баланс: +${credited} ⭐\nИгровой баланс: ${gameBal} ⭐`
    );
    await editOrReply(
      ctx,
      `✅ Пополнение #${reqId}: ${req.amount} ⭐ → зачислено ${credited} ⭐.`
    );
  } else {
    await supabase
      .from("requests")
      .update({ status: "declined", resolved_at: new Date().toISOString() })
      .eq("id", reqId);
    await sendToPrivate(
      req.user_id,
      `❌ Пополнение #${reqId} отклонено. Если ошибка — пиши @${giftUsername}.`
    );
    await editOrReply(ctx, `❌ Пополнение #${reqId} отклонено.`);
  }
});

// ============================================================
//  Заявки: выполнение/отклонение вывода
// ============================================================
bot.callbackQuery(/^wd_(ok|no)_(\d+)$/, async (ctx) => {
  if (!isAdmin(ctx.from.id))
    return ctx.answerCallbackQuery({ text: "Нет доступа" });
  const decision = ctx.match[1];
  const reqId = Number(ctx.match[2]);

  const { data: req } = await supabase
    .from("requests")
    .select("*")
    .eq("id", reqId)
    .single();
  if (!req) return ctx.answerCallbackQuery({ text: "Не найдено" });
  if (req.status !== "pending")
    return ctx.answerCallbackQuery({ text: "Уже обработано" });
  await ctx.answerCallbackQuery();

  if (decision === "ok") {
    // деньги уже заморожены при создании — просто помечаем
    await supabase
      .from("requests")
      .update({ status: "approved", resolved_at: new Date().toISOString() })
      .eq("id", reqId);
    await sendToPrivate(
      req.user_id,
      `✅ Вывод #${reqId} выполнен!\nСумма: ${req.amount} ⭐\nПодарок: ${req.gift || "—"} отправлен, проверь личку.`
    );
    await editOrReply(
      ctx,
      `✅ Вывод #${reqId} на ${req.amount} ⭐ (${req.gift || "—"}) выполнен.`
    );
  } else {
    const cashBal = await addCashBalance(req.user_id, req.amount); // возврат
    await supabase
      .from("requests")
      .update({ status: "declined", resolved_at: new Date().toISOString() })
      .eq("id", reqId);
    await sendToPrivate(
      req.user_id,
      `❌ Вывод #${reqId} отклонён.\nСумма ${req.amount} ⭐ возвращена на баланс вывода: ${cashBal} ⭐`
    );
    await editOrReply(
      ctx,
      `❌ Вывод #${reqId} отклонён (сумма возвращена игроку).`
    );
  }
});

// ============================================================
//  Текстовые сообщения: админ-флоу → ставка → пополнение/промокод
// ============================================================
bot.on("message:text", async (ctx) => {
  if (ctx.message.text.startsWith("/")) return;
  const userId = ctx.from.id;
  const text = ctx.message.text.trim();

  // --- 1. админский флоу (промокод/добавить админа/сменить юз) ---
  const flow = adminFlow.get(userId);
  if (flow) {
    return handleAdminFlow(ctx, flow, text);
  }

  // --- 2. ставка в игре ---
  const pg = pendingGame.get(userId);
  if (pg && pg.stage === "bet") {
    const bet = Number(text.replace(",", "."));
    if (!Number.isInteger(bet) || bet < MIN_BET) {
      if (!isPrivateChat(ctx)) return; // в группе не спамим
      return ctx.reply(`⚠ Введи целое число, минимум ${MIN_BET}.`);
    }
    pendingGame.delete(userId);
    return startRound(ctx, pg.gameKey, pg.variant, pg.option, bet);
  }

  // --- 3. ожидание суммы пополнения / промокода ---
  if (awaiting.has(userId)) {
    const { action } = awaiting.get(userId);

    if (action === "deposit") {
      const amount = Number(text.replace(",", "."));
      if (!isValidDepositAmount(amount)) {
        if (!isPrivateChat(ctx)) return;
        return ctx.reply(
          "⚠ <b>Неверная сумма.</b> Делится на 15 или 25 (15, 25, 30, 40, 45, 50, 60, 75…).",
          { parse_mode: "HTML" }
        );
      }
      awaiting.delete(userId);
      return createDeposit(ctx, amount);
    }

    if (action === "promo") {
      awaiting.delete(userId);
      return redeemPromo(ctx, text);
    }
  }

  // иначе — молчим (не спамим в группах)
});

// ============================================================
//  Начало раунда: списываем ставку и кидаем ЗА игрока (авто-бросок)
// ============================================================
async function startRound(ctx, gameKey, variant, option, bet) {
  const userId = ctx.from.id;

  // атомарное списание: сначала игровой баланс, потом баланс вывода
  const deduct = await placeBet(userId, bet);
  if (!deduct.ok) {
    const m =
      `⚠ Недостаточно средств на ставку ${bet} ⭐.\n` +
      `Игровой: ${deduct.game} ⭐ · Вывод: ${deduct.cash} ⭐.\nПополни через /pay или смени ставку.`;
    if (!isPrivateChat(ctx)) {
      await sendToPrivate(userId, m);
      return;
    }
    return ctx.reply(m);
  }

  const game = GAMES[gameKey];
  const emoji = game.emoji;

  // бот сам бросает эмодзи
  const diceMsg = await ctx.replyWithDice(emoji);
  const value = diceMsg.dice.value;

  // ждём анимацию
  await new Promise((r) => setTimeout(r, 3500));

  // чит-победа: следующая ставка гарантированно победная
  const forceWin = winBoost.has(userId);
  if (forceWin) winBoost.delete(userId);

  await resolveGame(ctx, { gameKey, variant, option, bet }, value, forceWin);
}

// ============================================================
//  Подсчёт результата игры
// ============================================================
async function resolveGame(ctx, pg, value, forceWin = false) {
  const { gameKey, variant, option, bet } = pg;
  const userId = ctx.from.id;
  const game = GAMES[gameKey];

  let res = evaluate(gameKey, variant, option, value);

  // принудительная победа (чит): выигрыш по кэфу режима
  if (forceWin && !res.won) {
    const mult = game.variants[variant].mult || 2.5;
    res = { won: true, mult, label: "🎉 Удача!" };
  }

  // ставка < 5 ⭐ — округляем выигрыш вверх, иначе вниз
  const mult = res.mult || game.variants[variant].mult || 2.5;
  const payout = res.won
    ? bet < 5
      ? Math.ceil(bet * mult)
      : Math.floor(bet * mult)
    : 0;

  // выигрыш идёт в баланс ВЫВОДА + статистика (один запрос)
  const bals = await recordWin(userId, payout, res.won);

  // кнопки: быстрый повтор той же ставкой и смена ставки
  const againKb = new InlineKeyboard()
    .text(
      "🎲 Бросить",
      `replay:${gameKey}:${variant}:${option ?? "-"}:${bet}:${userId}`
    )
    .text(
      "✏️ Сменить ставку",
      `again:${gameKey}:${variant}:${option ?? "-"}:${userId}`
    );

  const head = tag(ctx.from, game.emoji);
  const balLine = `🎮 Игровой: ${bals.game} ⭐ · 💎 Вывод: ${bals.cash} ⭐`;
  const resultText = res.won
    ? `${head}🎉 <b>Победа!</b> ${res.label}\nВыигрыш: <b>+${payout} ⭐</b> → на вывод\n${balLine}`
    : `${head}😔 ${res.label}\nСтавка <b>${bet} ⭐</b> сгорела.\n${balLine}`;
  await ctx.reply(resultText, {
    parse_mode: "HTML",
    reply_markup: againKb,
  });

  // --- фоновые задачи ---
  supabase
    .from("games")
    .insert({
      user_id: userId,
      game: gameKey,
      mode: `${variant}${option ? ":" + option : ""}`,
      bet,
      dice_value: value,
      won: res.won,
      payout,
    })
    .then(null, (e) => console.error("game log:", e?.message));

  logGameToChat(ctx, pg, res, payout);

  // реф-бонус только при РЕАЛЬНОМ проигрыше (не при чите)
  if (!res.won && bet >= REF_MIN_BET) {
    payReferralBonus(userId, bet).catch((e) =>
      console.error("ref bonus:", e?.message)
    );
  }
}

// Реф-бонус (фоном): рефереру 3% от проигранной ставки → на баланс вывода
async function payReferralBonus(loserId, bet) {
  const { data: u } = await supabase
    .from("users")
    .select("referrer_id")
    .eq("id", loserId)
    .single();
  if (!u?.referrer_id) return;

  const bonus = Math.floor((bet * REF_PERCENT) / 100);
  if (bonus <= 0) return;

  const refBal = await addCashBalance(u.referrer_id, bonus);
  const { data: refUser } = await supabase
    .from("users")
    .select("ref_earned")
    .eq("id", u.referrer_id)
    .single();
  await supabase
    .from("users")
    .update({ ref_earned: (refUser?.ref_earned || 0) + bonus })
    .eq("id", u.referrer_id);

  await sendToPrivate(
    u.referrer_id,
    `💸 Реф-бонус: +${bonus} ⭐ (${REF_PERCENT}% со ставки ${bet} ⭐) → на вывод.\nБаланс вывода: ${refBal} ⭐`
  );
}

// Отправка краткой сводки игры в общий чат-ленту
async function logGameToChat(ctx, pg, res, payout) {
  if (!GAME_LOG_CHAT_ID) return;
  if (ctx.chat?.id === GAME_LOG_CHAT_ID) return; // не дублируем в том же чате

  const game = GAMES[pg.gameKey];
  const v = game.variants[pg.variant];
  const optLabel = pg.option && v.options ? v.options[pg.option] : null;
  const mode =
    (pg.variant !== "play" && v.label ? v.label : "") +
    (optLabel ? ` · ${optLabel}` : "");

  const outcome = res.won
    ? `🎉 Победа +${payout} ⭐`
    : `💀 Проигрыш −${pg.bet} ⭐`;

  const text =
    `${tag(ctx.from, game.emoji)}${game.title}${mode ? " — " + mode : ""}\n` +
    `Ставка: ${pg.bet} ⭐ → ${res.label}\n${outcome}`;

  bot.api
    .sendMessage(GAME_LOG_CHAT_ID, text, { parse_mode: "HTML" })
    .then(null, (e) => console.error("чат-лента:", e?.message));
}

// ============================================================
//  Промокоды: активация игроком
// ============================================================
async function redeemPromo(ctx, codeRaw) {
  const code = codeRaw.trim();
  const userId = ctx.from.id;

  const { data: promo } = await supabase
    .from("promocodes")
    .select("*")
    .eq("code", code)
    .eq("active", true)
    .maybeSingle();

  if (!promo) return ctx.reply("⚠ Промокод не найден или недействителен.");
  if (promo.used_count >= promo.max_activations)
    return ctx.reply("⚠ У промокода закончились активации.");

  const { data: used } = await supabase
    .from("promocode_uses")
    .select("id")
    .eq("promocode_id", promo.id)
    .eq("user_id", userId)
    .maybeSingle();
  if (used) return ctx.reply("⚠ Ты уже активировал этот промокод.");

  const { error: useErr } = await supabase
    .from("promocode_uses")
    .insert({ promocode_id: promo.id, user_id: userId });
  if (useErr) return ctx.reply("⚠ Ты уже активировал этот промокод."); // unique constraint

  await supabase
    .from("promocodes")
    .update({ used_count: promo.used_count + 1 })
    .eq("id", promo.id);

  const gameBal = await addGameBalance(userId, promo.reward);
  await ctx.reply(
    `🎉 Промокод активирован!\n+${promo.reward} ⭐ на игровой баланс\nИгровой баланс: ${gameBal} ⭐\n(Отыграй ставками, чтобы перевести в баланс вывода.)`
  );
}

// ============================================================
//  Админ-флоу (ввод текста)
// ============================================================
async function handleAdminFlow(ctx, flow, text) {
  const userId = ctx.from.id;

  // создание промокода
  if (flow.type === "promo") {
    if (flow.step === "code") {
      const code = text.trim();
      if (!/^[A-Za-z0-9_]{2,32}$/.test(code))
        return ctx.reply("⚠ 2–32 символа: латиница/цифры/_. Введи ещё раз:");
      const { data: ex } = await supabase
        .from("promocodes")
        .select("id")
        .eq("code", code)
        .maybeSingle();
      if (ex) return ctx.reply("⚠ Такой промокод уже есть. Другое название:");
      flow.data.code = code;
      flow.step = "reward";
      adminFlow.set(userId, flow);
      return ctx.reply("💰 Сколько звёзд даёт промокод? (число)");
    }
    if (flow.step === "reward") {
      const reward = Number(text);
      if (!Number.isInteger(reward) || reward <= 0)
        return ctx.reply("⚠ Введи целое число > 0:");
      flow.data.reward = reward;
      flow.step = "act";
      adminFlow.set(userId, flow);
      return ctx.reply("🎟 Сколько активаций? (1 аккаунт = 1 активация)");
    }
    if (flow.step === "act") {
      const act = Number(text);
      if (!Number.isInteger(act) || act <= 0)
        return ctx.reply("⚠ Введи целое число > 0:");
      adminFlow.delete(userId);
      await supabase.from("promocodes").insert({
        code: flow.data.code,
        reward: flow.data.reward,
        max_activations: act,
        created_by: userId,
      });
      return ctx.reply(
        `✅ Промокод создан!\nКод: <code>${flow.data.code}</code>\nНаграда: ${flow.data.reward} ⭐\nАктиваций: ${act}`,
        { parse_mode: "HTML" }
      );
    }
  }

  // добавление админа
  if (flow.type === "addadmin") {
    const id = Number(text.trim());
    if (!Number.isInteger(id) || id <= 0)
      return ctx.reply("⚠ Это не похоже на ID. Пришли число:");
    adminFlow.delete(userId);
    if (isMainAdmin(id) || regularAdmins.has(id))
      return ctx.reply("Этот пользователь уже админ.");
    await supabase.from("admins").insert({ id, added_by: userId });
    regularAdmins.add(id);
    await sendToPrivate(
      id,
      "👤 Тебя назначили админом. Доступны заявки на пополнение и вывод: /adm"
    );
    return ctx.reply(
      `✅ Админ ${id} добавлен (может обрабатывать заявки).`
    );
  }

  // смена юзернейма для подарков
  if (flow.type === "setgift") {
    let uname = text.trim().replace(/^@/, "");
    if (!/^[A-Za-z0-9_]{3,32}$/.test(uname))
      return ctx.reply("⚠ Юзернейм: 3–32 символа, без @. Введи ещё раз:");
    adminFlow.delete(userId);
    giftUsername = uname;
    await supabase
      .from("settings")
      .update({ value: uname })
      .eq("key", "gift_username");
    return ctx.reply(`✅ Юзернейм для подарков обновлён: @${uname}`);
  }

  // блокировка по юзернейму
  if (flow.type === "ban") {
    adminFlow.delete(userId);
    if (!isMainAdmin(userId)) return;
    const r = await banByUsername(userId, text);
    return ctx.reply(r.msg);
  }

  // разблокировка по юзернейму
  if (flow.type === "unban") {
    adminFlow.delete(userId);
    if (!isMainAdmin(userId)) return;
    const r = await unbanByUsername(text);
    return ctx.reply(r.msg);
  }

  // на всякий случай
  adminFlow.delete(userId);
}

// ============================================================
//  Создание заявки на пополнение
// ============================================================
async function createDeposit(ctx, amount) {
  const u = await ensureUser(ctx.from);

  const { data: req, error } = await supabase
    .from("requests")
    .insert({ user_id: u.id, type: "deposit", amount, status: "pending" })
    .select()
    .single();
  if (error) {
    console.error(error);
    return replyDeposit(ctx, "⚠ Ошибка создания заявки. Попробуй позже.");
  }

  await replyDeposit(
    ctx,
    `💳 <b>Заявка на пополнение #${req.id}</b>\nСумма гифтами: <b>${amount} ⭐</b>\nКомиссия 20% · к зачислению: <b>${netDeposit(amount)} ⭐</b>\n\nКинь гифтов на ${amount} ⭐: @${giftUsername}\nПосле этого админ подтвердит. ⏳`
  );

  const kb = new InlineKeyboard()
    .text("✅ Подтвердить", `dep_ok_${req.id}`)
    .text("❌ Отклонить", `dep_no_${req.id}`);
  for (const adminId of allAdminIds()) {
    await sendToPrivate(
      adminId,
      `💳 <b>Пополнение #${req.id}</b>\nИгрок: ${fmtUser(u)}\nГифтами: <b>${amount} ⭐</b>\nК зачислению (−20%): <b>${netDeposit(amount)} ⭐</b>\nПроверь гифты и подтверди.`,
      { reply_markup: kb }
    );
  }
}

// ============================================================
//  Создание заявки на вывод (с подарком)
// ============================================================
async function createWithdraw(ctx, amount, gift) {
  const u = await ensureUser(ctx.from);
  if (amount > u.cash_balance)
    return ctx.reply(
      `⚠ Недостаточно средств для вывода. Доступно к выводу: ${u.cash_balance} ⭐.`
    );

  await addCashBalance(u.id, -amount); // заморозка с баланса вывода

  const { data: req, error } = await supabase
    .from("requests")
    .insert({
      user_id: u.id,
      type: "withdraw",
      amount,
      gift,
      status: "pending",
    })
    .select()
    .single();
  if (error) {
    console.error(error);
    await addCashBalance(u.id, amount); // возврат при ошибке
    return ctx.reply("⚠ Ошибка создания заявки.");
  }

  await ctx.reply(
    `💸 <b>Заявка на вывод #${req.id}</b>\nСумма: <b>${amount} ⭐</b>\nПодарок: <b>${gift}</b>\nСумма заморожена. Ожидай выплату. ⏳`,
    { parse_mode: "HTML" }
  );

  const kb = new InlineKeyboard()
    .text("✅ Выполнил", `wd_ok_${req.id}`)
    .text("❌ Отклонить", `wd_no_${req.id}`);
  for (const adminId of allAdminIds()) {
    await sendToPrivate(
      adminId,
      `💸 <b>Вывод #${req.id}</b>\nИгрок: ${fmtUser(u)}\nСумма: <b>${amount} ⭐</b>\nПодарок: <b>${gift}</b>\nОтправь подарок и нажми «Выполнил».`,
      { reply_markup: kb }
    );
  }
}

// ============================================================
//  Ошибки и запуск
// ============================================================
bot.catch((err) => {
  console.error("Ошибка бота:", err);
});

async function main() {
  await loadSettings();
  await bot.start({
    onStart: (info) => console.log(`Бот @${info.username} запущен ✅`),
  });
}

main();
