// Pro Clubs viewer queue, run from Twitch chat by WaxyBot and shown on the site's queue page.
// The whole queue is one small JSON document in Redis, changed under a short lock so two
// commands arriving together can't overwrite each other. Rules live in config.queue.
import { redis } from "./shared.js";
import { pushAlert, tiktokChat } from "./alerts.js";

const KEY = "queue:state";
// The queue lines up behind the spots of the club's formation (config.queue.slots, 4-3-3 Attack since 12 Dec 2026).
// The captain's own spot (config.queue.captainSlot, CAM) is never queued for. Everyone waits in one list, in order;
// a position's line is just the people in that list who want that spot. ANY = happy to play anywhere.
const SLOTS = ["GK", "LB", "LCB", "RCB", "RB", "LCM", "RCM", "CAM", "LW", "ST", "RW"];
const ALIAS = { STRIKER: "ST", CF: "ST", KEEPER: "GK", GOALIE: "GK", GOALKEEPER: "GK", LWB: "LB", RWB: "RB", LM: "LW", RM: "RW", FILL: "ANY", FLEX: "ANY", ANY: "ANY" };
// A position that covers two or more spots (CB, CM...) goes into whichever of those lines is shortest.
const GROUPS = { CB: ["LCB", "RCB"], CM: ["LCM", "RCM"], CDM: ["LCM", "RCM"], MID: ["LCM", "RCM"], DEF: ["LCB", "RCB", "LB", "RB"], WINGER: ["LW", "RW"], WING: ["LW", "RW"] };
const openSlots = (rules) => (rules.slots || SLOTS).filter((p) => p !== rules.captainSlot);
const lineOf = (s, pos) => s.waiting.filter((e) => e.pos === pos);
// Someone on the pitch can !join again to hold a place for their next go (31 Dec 2026). They can't be called up
// until they're off, so the people who can come on are the ones waiting who aren't playing.
const onPitch = (s, e) => s.playing.some((p) => p.login === e.login);
const canComeOn = (s) => s.waiting.filter((e) => !onPitch(s, e));
const sameAs = (e) => (x) => x.login === e.login;
// Turns what someone typed into a spot: a slot, "ANY", "CAPTAIN" (the captain's spot) or null (not a position).
function resolve(t, s, rules) {
  const u = String(t || "").toUpperCase(), open = openSlots(rules);
  if (!u) return null;
  if (u === rules.captainSlot) return "CAPTAIN";
  if (open.includes(u)) return u;
  if (ALIAS[u] && (ALIAS[u] === "ANY" || open.includes(ALIAS[u]))) return ALIAS[u];
  const g = (GROUPS[u] || []).filter((p) => open.includes(p));
  return g.length ? g.reduce((a, b) => (lineOf(s, b).length < lineOf(s, a).length ? b : a)) : null;
}
// Entries saved before the formation (CB, CM, CAM...) are read as a matching spot, or ANY.
function norm(pos, rules) {
  const open = openSlots(rules), u = String(pos || "ANY").toUpperCase();
  if (open.includes(u) || u === "ANY") return u;
  if (ALIAS[u] && open.includes(ALIAS[u])) return ALIAS[u];
  return (GROUPS[u] || []).find((p) => open.includes(p)) || "ANY";
}
const fixAll = (s, rules) => { for (const e of [...s.waiting, ...s.playing]) e.pos = norm(e.pos, rules); };
// "#2 in line for LCB" / "#1 in the any-position line"
const lineText = (s, e) => `#${lineOf(s, e.pos).indexOf(e) + 1} in line for ${e.pos === "ANY" ? "any position" : e.pos}`;

export const empty = () => ({ open: false, playing: [], waiting: [], updatedAt: null });

export async function load() {
  const s = await redis("GET", KEY);
  return s ? JSON.parse(s) : empty();
}

async function withLock(fn) {
  for (let i = 0; i < 20; i++) {
    if (await redis("SET", "queue:lock", "1", "NX", "PX", 4000)) {
      try {
        const s = await load();
        const out = await fn(s);
        s.updatedAt = new Date().toISOString();
        await redis("SET", KEY, JSON.stringify(s));
        return out;
      } finally { await redis("DEL", "queue:lock"); }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return "The queue is busy, try again in a second.";
}

// s.waiting is kept in queue order. Subs (with sub priority on) go in behind the subs already at
// the front and ahead of everyone else; non-subs go to the back. Rejoining from the pitch (again) always
// goes to the back, sub or not, and a sub joining fresh goes ahead of a sub who has rejoined.
export const ordered = (s) => s.waiting;
function enqueue(s, rules, e, again = false) {
  const entry = { login: e.login, name: e.name, pos: e.pos || "ANY", note: e.note || "", sub: !!e.sub, ...(e.tiktok ? { tiktok: true } : {}), ...(again ? { again: true } : {}) };
  let i = s.waiting.length;
  if (rules.subPriority && entry.sub && !again) { i = 0; while (i < s.waiting.length && s.waiting[i].sub && !s.waiting[i].again) i++; }
  s.waiting.splice(i, 0, entry);
}

export function publicView(s, rules) {
  fixAll(s, rules);
  return {
    open: s.open, updatedAt: s.updatedAt,
    formation: { name: rules.formation || "4-3-3 Attack", slots: rules.slots || SLOTS, captainSlot: rules.captainSlot || null },
    playing: s.playing.map(({ login, name, pos, note, sub, tiktok, left }) => ({ login, name, pos, note, sub, tiktok: !!tiktok, matchesLeft: left })),
    waiting: ordered(s, rules).map((e) => ({ login: e.login, name: e.name, pos: e.pos, note: e.note, sub: e.sub, tiktok: !!e.tiktok, onPitch: onPitch(s, e) })),
  };
}

const turns = (rules, sub) => (sub ? rules.subMatchesPerTurn : rules.matchesPerTurn);
const where = (s, rules, login) => s.waiting.findIndex((e) => e.login === login) + 1;
// TikTok viewers (login "tt:<name>", from lib/tiktok.js) get 🎵 instead of @, since an @ on Twitch can't reach them.
const tag = (e) => (e.tiktok ? `🎵${e.name}` : `@${e.name}`);
// Mods can name a TikTok viewer with or without the tt: prefix (!pick tt:sam or !pick sam).
const is = (x, target) => !!target && (x.login === target || x.login === "tt:" + target);
// A TikTok viewer called up hears it on TikTok too: a toast on the vertical canvas and a reply in TikTok chat.
async function tellTikTok(called, rules) {
  for (const e of called.filter((x) => x.tiktok)) {
    const text = `${tag(e)} you're up! Watch for the Waxys Phantoms invite and accept it within ${rules.inviteMinutes} minutes.`;
    await pushAlert({ type: "tiktok", name: e.name, cmd: "you're up", text, chat: tiktokChat(text) });
  }
}

// A viewer's first ever call-up from the queue is a signing: a HERE WE GO alert on stream and a line in chat with
// their player card. queue:signed remembers everyone signed, so it happens once per player, not once per night.
async function sign(called, rules) {
  const fresh = [];
  for (const e of called) {
    if (!(await redis("SADD", "queue:signed", e.login))) continue;
    const no = await redis("INCR", "queue:signings");
    await pushAlert({ type: "signing", name: e.name, pos: e.pos, no });
    fresh.push(e);
  }
  if (!fresh.length) return "";
  const card = (e) => `${(rules.siteUrl || "").replace(/\/?$/, "/")}card.html?p=${encodeURIComponent(e.login)}`;
  return ` 🖊️ HERE WE GO! ${fresh.map(tag).join(", ")} sign${fresh.length === 1 ? "s" : ""} for Waxys Phantoms.` +
    (fresh.length === 1 && rules.siteUrl && !fresh[0].tiktok ? ` Player card: ${card(fresh[0])}` : "");
}

export async function command(c, args, chatter, rules, isFollower) {
  const me = chatter.login.toLowerCase();
  const target = (args[0] || "").replace(/^@/, "").toLowerCase();

  switch (c) {
    case "!join": {
      // TikTok follows can't be checked, so TikTok viewers are let in (or not) by config.queue.tiktokAllowed.
      if (chatter.tiktok) { if (!rules.tiktokAllowed) return `${chatter.name} the queue is Twitch only for now.`; }
      else if (rules.followersOnly && !chatter.mod && !(await isFollower(chatter.id))) return `@${chatter.name} follow the channel first, then !join again.`;
      if (await redis("GET", "queue:ban:" + me)) return `@${chatter.name} you're out of the queue for tonight.`;
      // Anything after !join is fine: it's kept as their note (Streamlabs-style), and a position in it is picked up.
      const who = chatter.tiktok ? chatter.name : `@${chatter.name}`;
      return withLock((s) => {
        if (!s.open) return `${who} the queue is closed right now.`;
        // On the pitch: !join again takes a place at the back of the line for their next go.
        const on = s.playing.some((e) => e.login === me);
        fixAll(s, rules);
        const asked = args.map((a) => resolve(a, s, rules)).filter(Boolean);
        if (asked[0] === "CAPTAIN") return `${who} ${rules.captainSlot} is the gaffer's spot. Pick another: ${openSlots(rules).join(" ")}, or ANY. e.g. !join ST`;
        // Rejoining from the pitch with no spot named: the line for the spot they're playing.
        const pos = asked[0] || (on && s.playing.find((e) => e.login === me).pos) || "ANY";
        // Anything else after !join is kept as their note (e.g. their EA name).
        const note = args.filter((a) => !resolve(a, s, rules)).join(" ").replace(/\s+/g, " ").trim().slice(0, 40);
        const old = s.waiting.find((e) => e.login === me);
        if (old) {
          // Same list place; only the position line (and note) changes.
          Object.assign(old, { pos: asked[0] ? pos : old.pos, note: note || old.note, sub: !!chatter.sub });
          return `${who} you're already in: ${lineText(s, old)}${on ? ", for after this turn" : ""}.`;
        }
        enqueue(s, rules, { login: me, name: chatter.name, pos, note, sub: chatter.sub, tiktok: chatter.tiktok }, on);
        const e = s.waiting.find((x) => x.login === me);
        if (on) return `${who} you're back in line for another go: ${lineText(s, e)}.`;
        return `${who} you're in: ${lineText(s, e)}${chatter.sub && rules.subPriority ? " · ⭐ sub priority" : ""}.${pos === "ANY" ? " Add a spot to pick one, e.g. !join LCB" : ""}`;
      });
    }
    case "!leave":
      return withLock((s) => {
        const before = s.waiting.length + s.playing.length;
        s.waiting = s.waiting.filter((e) => e.login !== me); s.playing = s.playing.filter((e) => e.login !== me);
        return before > s.waiting.length + s.playing.length ? `@${chatter.name} you've left the queue.` : `@${chatter.name} you weren't in the queue.`;
      });
    case "!queue": case "!q": case "!position": {
      const s = await load();
      if (!s.open && !s.waiting.length && !s.playing.length) return "The queue is closed. It opens on Pro Clubs streams: just type !join.";
      fixAll(s, rules);
      const list = ordered(s, rules);
      const mine = list.find((e) => e.login === me);
      const on = s.playing.some((e) => e.login === me);
      // How many are in line for each spot of the formation, then the any-position line.
      const lines = [...openSlots(rules), "ANY"].map((p) => [p, lineOf(s, p).length]).filter(([, k]) => k).map(([p, k]) => `${p} ${k}`).join(", ");
      return `${s.open ? "Queue OPEN" : "Queue closed"} · ${list.length} waiting${lines ? " · in line: " + lines : ""}${on ? ` · @${chatter.name} you're playing now${mine ? `, then ${lineText(s, mine)}` : ""}` : mine ? ` · @${chatter.name} you're ${lineText(s, mine)}` : ""}`;
    }
  }

  // Everything below is for mods and the captain.
  if (!chatter.mod) return null;
  switch (c) {
    case "!qopen": return withLock((s) => { s.open = true; return `The Pro Clubs queue is OPEN! Type !join plus your spot to get in line for it, e.g. !join LCB (4-3-3: GK LB LCB RCB RB LCM RCM LW ST RW, or ANY). Followers only · subs get priority, 3 matches and first pick of position. See the lines: ${(rules.siteUrl || "https://waxysplash.com/").replace(/\/?$/, "/")}queue.html`; });
    case "!qclose": return withLock((s) => { s.open = false; return `Queue closed. ${s.waiting.length} still waiting stay in line for now.`; });
    case "!qclear": return withLock((s) => { Object.assign(s, { ...empty(), open: s.open }); return "Queue cleared."; });
    case "!next": case "!pick": case "!random": {
      // !next = first in line · !next 3 = the next three · !next CB = first who wants CB (or ANY; subs are first in line,
      // so they get first pick) · !pick @name = that person · !random = a random waiting player (Streamlabs-style).
      const count = /^\d+$/.test(args[0] || "") ? Math.min(+args[0], 11) : 1;
      return withLock(async (s) => {
        fixAll(s, rules);
        // !next LCB = first in the LCB line; !next CB = first in either centre-back line. Nobody there: the any-position line.
        const u = String(args[0] || "").toUpperCase(), open = openSlots(rules);
        const wantSet = c !== "!next" ? null : open.includes(u) ? [u] : ALIAS[u] && open.includes(ALIAS[u]) ? [ALIAS[u]] : (GROUPS[u] || []).filter((p) => open.includes(p));
        const want = wantSet && wantSet.length ? wantSet : null;
        const called = [];
        for (let i = 0; i < count; i++) {
          const list = canComeOn(s);
          const pick = c === "!pick" ? list.find((e) => is(e, target))
            : c === "!random" ? list[Math.floor(Math.random() * list.length)]
            : want ? list.find((e) => want.includes(e.pos)) || list.find((e) => e.pos === "ANY") : list[0];
          if (!pick) break;
          s.waiting = s.waiting.filter((e) => e !== pick);
          const pos = want && !want.includes(pick.pos) ? want[0] : pick.pos;
          delete pick.again;
          s.playing.push({ ...pick, pos, left: turns(rules, pick.sub), calledAt: Date.now() });
          called.push({ ...pick, pos });
        }
        if (!called.length && c === "!pick" && s.playing.some((e) => is(e, target))) return `${target} is still on the pitch.`;
        if (!called.length) return c === "!pick" ? `${target || "That player"} isn't waiting in the queue.` : want ? `Nobody in line for ${want.join(" or ")}, or for any position.` : "Nobody waiting in the queue.";
        return `${called.map((e) => `${tag(e)}${e.pos !== "ANY" ? ` (${e.pos})` : ""}`).join(", ")} you're up! Watch for the Waxys Phantoms invite and accept it within ${rules.inviteMinutes} minutes.${called.length === 1 ? ` ${turns(rules, called[0].sub)} match${turns(rules, called[0].sub) === 1 ? "" : "es"}${called[0].note ? ` · ${called[0].note}` : ""}.` : ""}` +
          await sign(called, rules).catch((e) => { console.error("signing", e.message); return ""; }) +
          await tellTikTok(called, rules).then(() => "", (e) => { console.error("tiktok call-up", e.message); return ""; });
      });
    }
    case "!remove":
      // Take someone out without a ban (left, wrong person, etc.).
      return withLock((s) => {
        const was = [...s.waiting, ...s.playing].find((x) => is(x, target));
        if (was) { s.waiting = s.waiting.filter((x) => !sameAs(was)(x)); s.playing = s.playing.filter((x) => !sameAs(was)(x)); }
        return was ? `${tag(was)} removed from the queue.` : `${target || "That player"} isn't in the queue.`;
      });
    case "!ft": case "!fulltime":
      // After each match: everyone from the queue on the pitch uses up a match. Turn over: off the pitch, unless nobody
      // can come on. Nobody is put back in line automatically (31 Dec 2026): whoever wants another go types !join,
      // which they can do while still playing.
      return withLock((s) => {
        if (!s.playing.length) return "Nobody from the queue is on the pitch.";
        const done = [], stay = [], someoneWaiting = canComeOn(s).length > 0;
        for (const e of s.playing) {
          e.left--;
          if (e.left > 0) continue;
          if (someoneWaiting) done.push(e);
          else { e.left = turns(rules, e.sub); stay.push(e); }
        }
        s.playing = s.playing.filter((e) => !done.includes(e));
        // Staying on is their next go, so it uses up the place they took with !join.
        s.waiting = s.waiting.filter((w) => !stay.some(sameAs(w)));
        const parts = [];
        if (done.length) parts.push(`Turn over for ${done.map(tag).join(", ")}. Thanks for playing!${done.some((e) => !s.waiting.some(sameAs(e))) ? " Type !join for another go." : ""}`);
        if (stay.length) parts.push(`${stay.map(tag).join(", ")} stay on, nobody's waiting.`);
        if (done.length) parts.push(`${done.length} spot${done.length === 1 ? "" : "s"} open: !next to call up the next player.`);
        return parts.join(" ") || `Match counted. ${s.playing.map((e) => `${e.name} ${e.left} left`).join(", ")}`;
      });
    case "!back":
      // Undo a pick: off the pitch and back to the front of the queue, no penalty.
      return withLock((s) => {
        const e = s.playing.find((x) => is(x, target));
        if (!e) return `${target || "That player"} isn't on the pitch from the queue.`;
        s.playing = s.playing.filter((x) => x !== e);
        s.waiting = s.waiting.filter((x) => !sameAs(e)(x));
        s.waiting.unshift({ login: e.login, name: e.name, pos: e.pos, note: e.note, sub: e.sub, ...(e.tiktok ? { tiktok: true } : {}) });
        return `${tag(e)} is back in the queue at #1.`;
      });
    case "!noshow":
      // Missed the invite: back into the queue, a few places down.
      return withLock((s) => {
        const e = s.playing.find((x) => is(x, target));
        if (!e) return `${target || "That player"} isn't on the pitch from the queue.`;
        s.playing = s.playing.filter((x) => x !== e);
        s.waiting = s.waiting.filter((x) => !sameAs(e)(x));
        // Missed the invite: back in line behind the next noShowPenalty players, sub or not.
        s.waiting.splice(Math.min(rules.noShowPenalty, s.waiting.length), 0, { login: e.login, name: e.name, pos: e.pos, note: e.note, sub: e.sub, ...(e.tiktok ? { tiktok: true } : {}) });
        return `${tag(e)} missed the invite, back in the queue, ${lineText(s, s.waiting.find((x) => x.login === e.login))}. !next for the next player.`;
      });
    case "!kick":
      // Rage quit or no mic: out of the queue for the rest of the night.
      return withLock(async (s) => {
        if (!target) return "Usage: !kick @name";
        const was = [...s.waiting, ...s.playing].find((x) => is(x, target));
        if (was) { s.waiting = s.waiting.filter((x) => !sameAs(was)(x)); s.playing = s.playing.filter((x) => !sameAs(was)(x)); }
        await redis("SET", "queue:ban:" + (was ? was.login : target), "1", "EX", 12 * 3600);
        return `${was ? tag(was) : target} is out of the queue for tonight.`;
      });
  }
  return null;
}

// Twitch tells WaxyBot when the stream goes offline or online (stream.offline / stream.online). Going offline closes
// the queue like !qclose. A dropped stream that comes back within REOPEN_MINUTES gets its queue reopened, so a
// connection blip mid-match doesn't shut everyone out.
const REOPEN_MINUTES = 15;
export async function streamOffline() {
  return withLock(async (s) => {
    if (!s.open) return null;
    s.open = false;
    await redis("SET", "queue:autoclosed", "1", "EX", REOPEN_MINUTES * 60);
    return `Full time: the stream's over, so the queue is closed. ${s.waiting.length ? `${s.waiting.length} still waiting keep your place for next matchday.` : "See you next matchday."}`;
  });
}
export async function streamOnline() {
  if (!(await redis("GET", "queue:autoclosed"))) return null;
  await redis("DEL", "queue:autoclosed");
  return withLock((s) => { if (s.open) return null; s.open = true; return "We're back! The queue is open again, everyone kept their place. !join to get in."; });
}

export const QUEUE_COMMANDS = ["!join", "!leave", "!queue", "!q", "!position", "!qopen", "!qclose", "!qclear", "!next", "!pick", "!random", "!remove", "!back", "!ft", "!fulltime", "!noshow", "!kick"];
