// WaxyBot: the Waxys Phantoms Twitch chat bot. Serverless: Twitch sends each chat message to
// /api/bot/eventsub, and the bot answers through Twitch's Send Chat Message API. It reads the same
// data and the same ranking.js as the site, so chat and waxysplash.com never disagree.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { redis } from "./shared.js";
import * as queue from "./queue.js";
import { testAlert, pushAlert } from "./alerts.js";
import { channelClips, state as cotwState } from "./cotw.js";

const RAW = process.env.DATA_URL || "https://raw.githubusercontent.com/Waxysplash/waxydor/main/";
const CLIENT_ID = () => process.env.BOT_CLIENT_ID;
const CLIENT_SECRET = () => process.env.BOT_CLIENT_SECRET;

// ---------- Twitch ----------
export async function appToken() {
  const cached = await redis("GET", "bot:apptoken");
  if (cached) return cached;
  const r = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: CLIENT_ID(), client_secret: CLIENT_SECRET(), grant_type: "client_credentials" }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("app token: " + JSON.stringify(j));
  await redis("SET", "bot:apptoken", j.access_token, "EX", Math.max(60, (j.expires_in || 3600) - 300));
  return j.access_token;
}

export async function helix(method, path, body) {
  const r = await fetch("https://api.twitch.tv/helix/" + path, {
    method,
    headers: { Authorization: `Bearer ${await appToken()}`, "Client-Id": CLIENT_ID(), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  const j = text ? JSON.parse(text) : {};
  if (!r.ok) throw new Error(`helix ${method} ${path} ${r.status}: ${text.slice(0, 300)}`);
  return j;
}

// Every command and what the bot did with it, newest first, so problems can be traced after the fact.
export async function logEvent(entry) {
  try {
    await redis("LPUSH", "bot:log", JSON.stringify({ t: new Date().toISOString(), ...entry }));
    await redis("LTRIM", "bot:log", 0, 499);
  } catch (e) { console.error("log failed", e); }
}

// User tokens, refreshed as needed, for things an app token can't do: the bot account's (!followage)
// and the channel owner's (clips, so they are credited to the channel).
const USER_KEYS = { bot: ["bot:refresh", "bot:usertoken"], broadcaster: ["bot:bcrefresh", "bot:bctoken"] };
async function userToken(who) {
  const [refreshKey, tokenKey] = USER_KEYS[who];
  const cached = await redis("GET", tokenKey);
  if (cached) return cached;
  const refresh = await redis("GET", refreshKey);
  if (!refresh) return null;
  const r = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: CLIENT_ID(), client_secret: CLIENT_SECRET(), grant_type: "refresh_token", refresh_token: refresh }),
  });
  const j = await r.json();
  if (!j.access_token) { console.error(who + " token refresh failed", j); return null; }
  await redis("SET", refreshKey, j.refresh_token);
  await redis("SET", tokenKey, j.access_token, "EX", Math.max(60, (j.expires_in || 3600) - 300));
  return j.access_token;
}
const botUserToken = () => userToken("bot");

// Clips the last 30 seconds of the live stream as the channel owner. Returns the clip's public link.
// Every clip is also kept in bot:clips (newest first) so the clip agent on the stream PC can save the
// full-res vertical copy and cut it into a TikTok draft. source: chat | auto | obs | voice.
export async function createClip(source = "chat", by = "") {
  const url = await twitchClip();
  try {
    await redis("LPUSH", "bot:clips", JSON.stringify({ url, at: new Date().toISOString(), source, by }));
    await redis("LTRIM", "bot:clips", 0, 49);
  } catch (e) { console.error("clip record failed", e); }
  return url;
}

async function twitchClip() {
  const { broadcaster } = await ids();
  const token = await userToken("broadcaster");
  if (!token) throw new Error("clips need the channel owner to reconnect WaxyBot (?as=broadcaster)");
  const r = await fetch(`https://api.twitch.tv/helix/clips?broadcaster_id=${broadcaster.id}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Client-Id": CLIENT_ID() },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`clip ${r.status}: ${text.slice(0, 200)}`);
  return "https://clips.twitch.tv/" + JSON.parse(text).data[0].id;
}

function since(date, now = new Date()) {
  const a = new Date(date), b = new Date(now);
  // Whole calendar months first (a 31 Jan follow is "1 month" on 28/29 Feb), then the leftover days.
  const addMonths = (n) => {
    const y = a.getUTCFullYear(), m = a.getUTCMonth() + n;
    const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return new Date(Date.UTC(y, m, Math.min(a.getUTCDate(), last), a.getUTCHours(), a.getUTCMinutes()));
  };
  let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (addMonths(months) > b) months--;
  const days = Math.floor((b - addMonths(months)) / 864e5);
  const part = (n, w) => (n ? `${n} ${w}${n === 1 ? "" : "s"}` : "");
  return [part(Math.floor(months / 12), "year"), part(months % 12, "month"), part(days, "day")].filter(Boolean).join(", ") || "less than a day";
}

export { since };

async function followedAt(userId) {
  const { broadcaster } = await ids();
  const token = await botUserToken();
  if (!token) return undefined;
  const r = await fetch(`https://api.twitch.tv/helix/channels/followers?broadcaster_id=${broadcaster.id}&user_id=${userId}`, {
    headers: { Authorization: `Bearer ${token}`, "Client-Id": CLIENT_ID() },
  });
  if (!r.ok) { console.error("followers", r.status, await r.text()); return undefined; }
  return (await r.json()).data?.[0]?.followed_at || null;
}

// Health check for /api/bot/status: can the bot read the channel's followers right now?
export async function followCheck() {
  const { broadcaster } = await ids();
  const token = await botUserToken();
  if (!token) return "no bot token";
  const r = await fetch(`https://api.twitch.tv/helix/channels/followers?broadcaster_id=${broadcaster.id}&first=1`, {
    headers: { Authorization: `Bearer ${token}`, "Client-Id": CLIENT_ID() },
  });
  if (r.ok) return "ok";
  const j = await r.json().catch(() => ({}));
  return /permission/i.test(j.message || "") ? "bot is not a mod" : `twitch ${r.status}`;
}

// For the queue's followers-only rule. If Twitch can't be asked, let the viewer in rather than block them.
async function isFollower(userId) {
  const { broadcaster } = await ids();
  if (userId === broadcaster.id) return true;
  const at = await followedAt(userId);
  return at !== null;
}

async function followage(login, name) {
  const { bot, broadcaster } = await ids();
  if (login.toLowerCase() === broadcaster.login.toLowerCase()) return `${name} is the captain. Following since day one.`;
  const token = await botUserToken();
  if (!token) return "!followage isn't set up yet.";
  const u = await helix("GET", `users?login=${encodeURIComponent(login)}`);
  const user = u.data?.[0];
  if (!user) return `Can't find a Twitch user called ${login}.`;
  const r = await fetch(`https://api.twitch.tv/helix/channels/followers?broadcaster_id=${broadcaster.id}&user_id=${user.id}`, {
    headers: { Authorization: `Bearer ${token}`, "Client-Id": CLIENT_ID() },
  });
  if (!r.ok) { console.error("followage", r.status, await r.text()); return `!followage needs ${bot.login} to be a mod in the channel.`; }
  const f = (await r.json()).data?.[0];
  if (!f) return `${user.display_name} isn't following ${broadcaster.login} yet. Hit that follow button!`;
  return `${user.display_name} has been following ${broadcaster.login} for ${since(f.followed_at)} (since ${new Date(f.followed_at).toUTCString().slice(5, 16)}).`;
}

export async function ids() {
  const [bot, broadcaster] = await Promise.all([redis("GET", "bot:bot"), redis("GET", "bot:broadcaster")]);
  return { bot: bot && JSON.parse(bot), broadcaster: broadcaster && JSON.parse(broadcaster) };
}

// The site moved to waxysplash.com (Nov 2026). Anything still carrying the old GitHub Pages address
// (commands added from chat with !addcom, old quotes) goes out with the new one.
const newDomain = (m) => String(m).replace(/https?:\/\/waxysplash\.github\.io\/waxydor\/?/gi, "https://waxysplash.com/");

export async function say(message, replyTo) {
  const { bot, broadcaster } = await ids();
  if (!bot || !broadcaster) throw new Error("bot not connected");
  return helix("POST", "chat/messages", {
    broadcaster_id: broadcaster.id, sender_id: bot.id, message: newDomain(message).slice(0, 500),
    ...(replyTo ? { reply_parent_message_id: replyTo } : {}),
  });
}

export async function isLive() {
  const { broadcaster } = await ids();
  const j = await helix("GET", `streams?user_id=${broadcaster.id}`);
  return (j.data || []).length > 0;
}

// The webhook secret is generated and kept by the server itself; nobody has to copy it anywhere.
export async function webhookSecret() {
  let s = await redis("GET", "bot:whsecret");
  if (!s) { s = randomBytes(24).toString("hex"); await redis("SET", "bot:whsecret", s); }
  return s;
}

export function verifySignature(secret, headers, raw) {
  const id = headers["twitch-eventsub-message-id"], ts = headers["twitch-eventsub-message-timestamp"];
  const sig = headers["twitch-eventsub-message-signature"] || "";
  const want = "sha256=" + createHmac("sha256", secret).update(id + ts + raw).digest("hex");
  const a = Buffer.from(sig), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b) && Math.abs(Date.now() - new Date(ts).getTime()) < 10 * 60_000;
}

export async function subscribeChat(callback) {
  const { bot, broadcaster } = await ids();
  const existing = await helix("GET", "eventsub/subscriptions?type=channel.chat.message");
  for (const s of existing.data || []) await helix("DELETE", `eventsub/subscriptions?id=${s.id}`);
  return helix("POST", "eventsub/subscriptions", {
    type: "channel.chat.message", version: "1",
    condition: { broadcaster_user_id: broadcaster.id, user_id: bot.id },
    transport: { method: "webhook", callback, secret: await webhookSecret() },
  });
}

// ---------- settings (data/config.json), cached for a minute ----------
let cfgCache = { at: 0, c: null };
export async function loadConfig() {
  if (cfgCache.c && Date.now() - cfgCache.at < 60_000) return cfgCache.c;
  const r = await fetch(RAW + "data/config.json?t=" + Math.floor(Date.now() / 60_000));
  if (!r.ok) { if (cfgCache.c) return cfgCache.c; throw new Error("config " + r.status); }
  cfgCache = { at: Date.now(), c: await r.json() };
  return cfgCache.c;
}

// Commands added from chat (!addcom) live in Redis and win over the ones in config.bot.commands.
async function customCommand(c, config) {
  const fromChat = await redis("HGET", "bot:cmds", c);
  if (fromChat) return JSON.parse(fromChat);
  const def = (config.bot?.commands || {})[c];
  return def ? (typeof def === "string" ? { text: def } : def) : null;
}

// ---------- club data (same files and ranking code as the site) ----------
let cache = { at: 0, d: null };
export async function loadData() {
  if (cache.d && Date.now() - cache.at < 60_000) return cache.d;
  const t = "?t=" + Math.floor(Date.now() / 60_000);
  const get = (f) => fetch(RAW + f + t).then((r) => { if (!r.ok) throw new Error(f + " " + r.status); return f.endsWith(".js") ? r.text() : r.json(); });
  const [config, members, store, club, rankingSrc] = await Promise.all([
    get("data/config.json"), get("data/members.json"), get("data/matches.json"), get("data/club.json"), get("ranking.js"),
  ]);
  const now = new Date();
  const season = config.seasons.find((s) => new Date(s.start) <= now && now <= new Date(s.end)) || config.seasons.at(-1);
  let snapshot = { members: [] };
  try { snapshot = await get(`data/snapshots/${season.id}-start.json`); } catch (e) {}
  const mod = { exports: {} };
  new Function("module", "exports", rankingSrc)(mod, mod.exports);
  const R = mod.exports.rank({ config, members, matches: store.matches, snapshot, season });
  cache = { at: Date.now(), d: { config, club, season, matches: store.matches, R } };
  return cache.d;
}

// ---------- commands ----------
const norm = (s) => String(s || "").toLowerCase().replace(/^ttv[\s_-]*/, "").replace(/[^a-z0-9]/g, "");
const pos = { forward: "FWD", midfielder: "MID", defender: "DEF", goalkeeper: "GK" };
const LABEL = { contribution: "contribution", appearances: "appearances", rating: "rating", passAccuracy: "pass accuracy", winRate: "win rate", motm: "MOTM", accuracy: "accuracy", pointsEarned: "points earned" };

function findPlayer(d, query) {
  const all = [...d.R.rows, ...(d.R.legends || []), ...(d.R.gaffer ? [d.R.gaffer] : [])];
  const q = norm(query);
  if (!q) return null;
  return all.find((r) => norm(r.name) === q) || all.find((r) => norm(r.name).startsWith(q)) || all.find((r) => norm(r.name).includes(q)) || null;
}

function playerLine(d, r) {
  if (r.legend) return `${r.name} (club legend, not in the race): ${r.gp} apps · ${r.g}G ${r.a}A · rating ${r.rating.toFixed(1)}`;
  if (r.gaffer) return `${r.name} (the gaffer, not in the race): ${r.gp} apps · ${r.g}G ${r.a}A · rating ${r.rating.toFixed(1)}`;
  const C = d.config.index, W = (d.season && d.season.weights) || C.weights;
  const rank = d.R.ranked.indexOf(r);
  const head = r.qualified ? `#${rank + 1} · index ${r.index}` : r.index != null ? `provisional ${r.index} (needs ${C.minGames - r.gp} more app${C.minGames - r.gp === 1 ? "" : "s"})` : `needs ${C.minGames - r.gp} more apps for an index`;
  let weak = "";
  if (r.index != null) {
    const [k] = Object.entries(r.parts).map(([k, v]) => [k, v / W[k]]).sort((a, b) => a[1] - b[1])[0];
    weak = ` · weakest: ${LABEL[k]} ${r.parts[k]}/${W[k]}`;
  }
  return `${r.name} (${pos[r.pos] || r.pos}) ${head} · ${r.gp} apps · ${r.g}G ${r.a}A · rating ${r.rating.toFixed(1)} · pass ${r.passPct}%${weak}`;
}

export function matchLine(d, m) {
  const t = (m.timestamp || 0) * 1000;
  const inWindow = (d.config.bigGameWindows || []).some((w) => t >= new Date(w.from).getTime() && t <= new Date(w.to).getTime());
  const big = inWindow || (d.config.bigGames || []).some((b) => String(b.matchId) === String(m.matchId)) || (d.config.index.playoffsAreBigGames && m.matchType === "playoffMatch");
  const scorers = m.players.filter((p) => p.goals || p.assists).sort((a, b) => b.goals - a.goals || b.assists - a.assists)
    .map((p) => `${p.name}${p.goals ? " " + p.goals + "⚽" : ""}${p.assists ? " " + p.assists + "🅰️" : ""}`).join(", ");
  const motm = m.players.find((p) => p.mom);
  return `FT: ${d.club.name || "Waxys Phantoms"} ${m.goalsFor}-${m.goalsAgainst} ${m.opponent}${m.matchType === "playoffMatch" ? " (playoff)" : ""}${big ? " ★ Big game" : ""}` +
    (scorers ? ` · ${scorers}` : "") + (motm ? ` · MOTM ${motm.name}` : "");
}

// Timers (Nightbot/StreamElements-style): a message every N minutes, but only after M chat lines since the
// last time, so the bot never talks to an empty room. "whenQueueOpen" timers only run while the queue is open.
// At most one timer goes out per check, and never within config.bot.timerGapMinutes (default 6) of the last
// one, so they don't all land at once (e.g. when the stream starts). The one that has waited longest goes first.
export async function runTimers(config) {
  const timers = config.bot?.timers || [];
  if (!timers.length) return;
  let queueOpen = null;
  const due = [];
  for (const t of timers) {
    if (t.rtg && !rtgLine(config)) continue;
    const lines = await redis("INCR", "bot:timerlines:" + t.name);
    if (lines < (t.minLines || 5)) continue;
    if (t.whenQueueOpen) { queueOpen ??= (await queue.load()).open; if (!queueOpen) continue; }
    if (await redis("EXISTS", "bot:timer:" + t.name)) continue;
    due.push({ t, last: +(await redis("GET", "bot:timerlast:" + t.name)) || 0 });
  }
  if (!due.length) return;
  const gap = (config.bot?.timerGapMinutes ?? 6) * 60;
  if (gap > 0 && !(await redis("SET", "bot:timer:gap", "1", "NX", "EX", gap))) return;
  const { t } = due.sort((a, b) => a.last - b.last)[0];
  await redis("SET", "bot:timer:" + t.name, "1", "EX", (t.minutes || 15) * 60);
  await redis("SET", "bot:timerlines:" + t.name, 0);
  await redis("SET", "bot:timerlast:" + t.name, Date.now());
  await say(t.rtg ? rtgLine(config) : t.text);
  await logEvent({ timer: t.name });
}

// The newest Morocco Road to Glory episode on TikTok, for the "rtg" timer and !rtg. Set by hand in
// config.bot.rtgLatest { ep, hook, tiktok } each time an episode posts; empty means nothing to promote.
export function rtgLine(config) {
  const r = config.bot?.rtgLatest;
  if (!r?.tiktok) return "";
  return `🇲🇦 New Morocco Road to Glory${r.ep ? `: Ep ${r.ep}` : ""} is out on TikTok!${r.hook ? ` ${r.hook}` : ""} Watch, like and tell me what to change 👉 ${r.tiktok}`;
}

// Auto clip: when chat pops off (a burst of lines from several people, or a few people typing "clip it"),
// WaxyBot clips the last 30 seconds by itself. Settings in config.bot.autoclip. Offline chat never clips.
export async function hypeCheck(e, config) {
  const a = config.bot?.autoclip;
  if (!a?.on) return;
  const text = (e.message?.text || "").toLowerCase();
  const now = Date.now(), since = now - (a.seconds || 12) * 1000;
  const keyword = (a.keywords || []).some((k) => text.includes(k));
  const member = `${e.chatter_user_id}:${e.message_id}`;
  await redis("ZADD", "bot:hype", now, member);
  if (keyword) await redis("ZADD", "bot:hypekw", now, member);
  for (const k of ["bot:hype", "bot:hypekw"]) { await redis("ZREMRANGEBYSCORE", k, 0, since); await redis("EXPIRE", k, 120); }
  const people = async (k) => {
    const m = (await redis("ZRANGE", k, 0, -1)) || [];
    return { lines: m.length, chatters: new Set(m.map((x) => x.split(":")[0])).size };
  };
  const all = await people("bot:hype"), kw = await people("bot:hypekw");
  const burst = all.lines >= (a.messages || 6) && all.chatters >= (a.chatters || 3);
  const asked = kw.chatters >= (a.keywordChatters || 2);
  if (!burst && !asked) return;
  // A chat !clip in the last 30 s counts, so a "!clip" plus the hype around it make one clip, not two.
  if (await redis("EXISTS", "bot:chatclipcd")) return;
  if (!(await redis("SET", "bot:autoclipcd", "1", "NX", "EX", a.cooldown || 120))) return;
  await redis("SET", "bot:chatclipcd", "1", "EX", 30);
  try {
    if (!(await isLive())) return;
    const url = await createClip("auto", asked ? "chat asked" : "chat hype");
    await redis("DEL", "bot:hype", "bot:hypekw");
    await pushAlert({ type: "clip", name: "WaxyBot" });
    await say(`🎬 Chat went off, so WaxyBot clipped it: ${url}`);
    await logEvent({ user: "autoclip", text: asked ? "keyword" : `${all.lines} lines / ${all.chatters} chatters`, reply: url });
  } catch (err) {
    await redis("DEL", "bot:autoclipcd");
    await logEvent({ user: "autoclip", text: "failed", error: String(err.message || err).slice(0, 200) });
  }
}

const STATS = ["!table", "!race", "!me", "!player", "!stats", "!last", "!record"];

export async function handleCommand(text, chatter) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const c = cmd.toLowerCase();
  const arg = rest.join(" ");
  const config = await loadConfig();
  if (queue.QUEUE_COMMANDS.includes(c)) return queue.command(c, rest, chatter, { ...config.queue, siteUrl: config.siteUrl }, isFollower);
  const custom = await customCommand(c, config);
  const cooldown = custom?.cooldown ?? 5;
  if (cooldown > 0 && !chatter.mod && !(await redis("SET", "bot:cd:" + c, "1", "NX", "EX", cooldown))) return null;
  // Only the stats commands need the full club data and rankings; everything else answers straight away.
  const d = STATS.includes(c) ? await loadData() : { config };
  const site = config.siteUrl;
  const top = (n) => d.R.ranked.slice(0, n).map((r, i) => `${i + 1}. ${r.name} ${r.index}`).join(" | ");
  const target = (rest[0] || "").replace(/^@/, "");
  const card = (r) => `${(site || "").replace(/\/?$/, "/")}card.html?p=${encodeURIComponent(r.name)}`;

  switch (c) {
    case "!table":
      return `${d.season.name} Waxy index: ${top(3)}${(d.R.legends || []).length ? ` · Legends (not in the race): ${d.R.legends.map((r) => `${r.name} ${r.g}G ${r.a}A`).join(", ")}` : ""} · full table ${site}`;
    case "!race": {
      const r = d.R.ranked, C = d.config.index;
      const cut = r[4] && r[5] ? ` · 5th v 6th: ${r[4].name} ${r[4].index} v ${r[5].name} ${r[5].index}` : "";
      const hot = d.R.provisional.filter((p) => p.index != null).sort((a, b) => b.index - a.index)[0];
      return `Waxy d'Or shortlist: ${top(5)}${cut}${hot ? ` · watch out: ${hot.name} on ${hot.index}, ${C.minGames - hot.gp} apps from qualifying` : ""}`;
    }
    case "!me": {
      const map = d.config.bot?.twitchToPlayer || {};
      // TikTok viewers have no Twitch name; their own !link <EA name> (lib/tiktok.js) arrives as chatter.player.
      const r = (chatter.player && findPlayer(d, chatter.player)) || findPlayer(d, map[chatter.login] || chatter.login) || findPlayer(d, chatter.name);
      if (r) return playerLine(d, r) + ` · card ${card(r)}`;
      if (chatter.tiktok) return chatter.player ? `${chatter.name} no EA player called ${chatter.player} at the club yet. Fix it with !link <your EA name>.`
        : `${chatter.name} type !link <your EA name> once, then !me shows your stats.`;
      return `@${chatter.name} I can't match your Twitch name to an EA player yet. Try !player <your EA name>, and the captain can link you.`;
    }
    case "!player": case "!stats": {
      if (!arg) return "Usage: !player <name>, e.g. !player George";
      const r = findPlayer(d, arg);
      return r ? playerLine(d, r) + ` · card ${card(r)}` : `No player matching "${arg.slice(0, 30)}". Full squad: ${site}`;
    }
    case "!last": {
      const m = d.matches[0];
      return m ? matchLine(d, m) + ` · ${new Date(m.date).toUTCString().slice(5, 22)} UTC` : "No matches on record yet.";
    }
    case "!record": {
      const o = d.club.overall;
      return `${d.club.name}: Division ${d.club.division} · ${o.wins}W ${o.ties}D ${o.losses}L · goals ${o.goals}-${o.goalsAgainst} · skill ${o.skillRating}`;
    }
    case "!vote": {
      const v = d.config.fanVote || {}, now = Date.now();
      const url = (site || "").replace(/\/?$/, "/") + "vote.html";
      if (!v.shortlist?.length || now < new Date(v.opens)) return `The Waxy d'Or fan vote opens when the season ends${v.opens ? ` (${new Date(v.opens).toUTCString().slice(0, 16)})` : ""}. One vote per Twitch account, followers only: ${url}`;
      if (now <= new Date(v.closes)) return `Fan vote is OPEN until ${new Date(v.closes).toUTCString().slice(0, 22)} UTC. Log in with Twitch and pick your top 3: ${url}`;
      return `Fan vote is closed. Results: ${url}`;
    }
    case "!followage": {
      const target = (rest[0] || "").replace(/^@/, "");
      return followage(target || chatter.login, target || chatter.name);
    }
    case "!waxydor":
      return `The Waxy d'Or race, every stat, every match: ${site}`;
    case "!rtg": case "!roadtoglory":
      return rtgLine(config) || "Morocco Road to Glory episodes: https://www.tiktok.com/@waxysplash";
    case "!uptime": {
      const { broadcaster } = await ids();
      const live = (await helix("GET", `streams?user_id=${broadcaster.id}`)).data?.[0];
      if (!live) return `${broadcaster.login} is offline right now.`;
      const mins = Math.floor((Date.now() - new Date(live.started_at)) / 60000);
      return `Live for ${Math.floor(mins / 60) ? Math.floor(mins / 60) + "h " : ""}${mins % 60}m · ${live.game_name || "no category"}`;
    }
    case "!so": case "!shoutout": {
      if (!chatter.mod) return null;
      if (!target) return `Usage: ${c} @name`;
      const u = (await helix("GET", `users?login=${encodeURIComponent(target.toLowerCase())}`)).data?.[0];
      if (!u) return `Can't find ${target} on Twitch.`;
      const ch = (await helix("GET", `channels?broadcaster_id=${u.id}`)).data?.[0];
      return `Go check out ${u.display_name} at twitch.tv/${u.login}${ch?.game_name ? `, last seen playing ${ch.game_name}` : ""}! Drop them a follow ⭐`;
    }
    case "!quote": {
      const n = await redis("LLEN", "bot:quotes");
      if (!n) return "No quotes yet. Mods can add one with !addquote <text>.";
      const i = /^\d+$/.test(rest[0] || "") ? +rest[0] - 1 : Math.floor(Math.random() * n);
      const q = await redis("LINDEX", "bot:quotes", i);
      return q ? `#${i + 1}: ${JSON.parse(q).text}` : `There's no quote #${i + 1} (there are ${n}).`;
    }
    case "!addquote": {
      if (!chatter.mod) return null;
      if (!arg) return "Usage: !addquote <text>";
      const n = await redis("RPUSH", "bot:quotes", JSON.stringify({ text: arg.slice(0, 300), by: chatter.login, at: new Date().toISOString() }));
      return `Quote #${n} added.`;
    }
    case "!delquote": {
      if (!chatter.mod) return null;
      const i = +rest[0] - 1;
      const q = await redis("LINDEX", "bot:quotes", i);
      if (!q) return "Usage: !delquote <number>";
      await redis("LSET", "bot:quotes", i, "__deleted__"); await redis("LREM", "bot:quotes", 1, "__deleted__");
      return `Quote #${i + 1} deleted.`;
    }
    case "!clip": {
      // Anyone can clip; one clip per 30 seconds for the whole chat so it can't be spammed.
      if (!(await redis("SET", "bot:chatclipcd", "1", "NX", "EX", 30))) return null;
      try {
        const url = await createClip("chat", chatter.name);
        await pushAlert({ type: "clip", name: chatter.name });
        return `🎬 WaxyClip by ${chatter.name}: ${url}`;
      } catch (e) {
        await redis("DEL", "bot:chatclipcd");
        console.error("clip", e);
        return / 404|not live|offline/i.test(e.message) ? "Clips only work while the stream is live." : "Couldn't make that clip. Try again in a moment.";
      }
    }
    case "!cotw": {
      // Clip of the Week: this week's leader and last week's winner, with the link to vote.
      const s = await cotwState(await channelClips());
      const url = (site || "").replace(/\/?$/, "/") + "clips.html";
      const top = s.nominees.filter((c) => c.votes).sort((a, b) => b.votes - a.votes || b.views - a.views)[0];
      const now = s.nominees.length
        ? `${s.nominees.length} clip${s.nominees.length === 1 ? "" : "s"} up for Clip of the Week${top ? `, leading: "${top.title}" by ${top.by} (${top.votes} vote${top.votes === 1 ? "" : "s"})` : ", no votes yet"}`
        : "No clips this week yet. Type !clip when something happens";
      const last = s.winner ? ` · Last week's winner: "${s.winner.title}" by ${s.winner.by}` : "";
      return `🏆 ${now}. Vote: ${url}${last}`;
    }
    case "!testalert":
      if (!chatter.mod) return null;
      return testAlert((rest[0] || "").toLowerCase(), chatter.name);
    case "!addcom": case "!editcom": {
      // Nightbot-style: !addcom !name reply text. {user} = who typed it, {touser} = who they named, {count} = times used.
      if (!chatter.mod) return null;
      const name = (rest[0] || "").toLowerCase();
      const reply = rest.slice(1).join(" ");
      if (!name.startsWith("!") || !reply) return `Usage: ${c} !name reply text ({user} {touser} {count} work)`;
      if (STATS.includes(name) || queue.QUEUE_COMMANDS.includes(name)) return `${name} is a built-in command.`;
      const exists = await redis("HEXISTS", "bot:cmds", name) || !!(config.bot?.commands || {})[name];
      if (c === "!addcom" && exists) return `${name} already exists. Use !editcom.`;
      await redis("HSET", "bot:cmds", name, JSON.stringify({ text: reply.slice(0, 400), cooldown: 10 }));
      return `${name} ${exists ? "updated" : "added"}.`;
    }
    case "!delcom": {
      if (!chatter.mod) return null;
      const name = (rest[0] || "").toLowerCase();
      const gone = await redis("HDEL", "bot:cmds", name);
      if (gone) return `${name} deleted.`;
      if ((config.bot?.commands || {})[name]) { await redis("HSET", "bot:cmds", name, JSON.stringify({ text: "", off: true })); return `${name} turned off.`; }
      return `There's no ${name} command.`;
    }
    case "!commands": case "!help": {
      if (chatter.tiktok) return "WaxyBot on TikTok: !join [position] !leave !queue !table !race !me !link <EA name> !player <name> !last !record !rtg !waxydor";
      const flat = (await redis("HGETALL", "bot:cmds")) || [];
      const fromChat = {};
      for (let k = 0; k < flat.length; k += 2) fromChat[flat[k]] = JSON.parse(flat[k + 1]);
      const all = { ...(config.bot?.commands || {}), ...fromChat };
      const text = Object.entries(all).filter(([, v]) => !(v && (v.mods || v.off))).map(([k]) => k).join(" ");
      return `Commands: !join !leave !queue !clip !cotw !uptime !quote !table !race !me !player <name> !last !record !rtg !vote !followage !waxydor ${text}`.slice(0, 500);
    }
    default: {
      // Text commands: from chat (!addcom) or config.bot.commands. A string, or { text, cooldown, mods }.
      if (!custom || custom.off || !custom.text) return null;
      if (custom.mods && !chatter.mod) return null;
      if (/\{touser\}/.test(custom.text) && !target) return `Usage: ${c} @name`;
      const count = /\{count\}/.test(custom.text) ? await redis("HINCRBY", "bot:counts", c, 1) : 0;
      return custom.text.replace(/\{user\}/g, chatter.name).replace(/\{touser\}/g, target).replace(/\{count\}/g, count).replace(/\{site\}/g, site);
    }
  }
}
