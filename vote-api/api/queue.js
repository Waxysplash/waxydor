// GET /api/queue — the live Pro Clubs queue for the site's queue page and OBS. Twitch names, EA names and
// positions only; nothing private.
// POST /api/queue { token, action?, login? } — the captain's controls on the queue page. Twitch must confirm the login
// is the channel owner. action "pick" = !pick @login (WaxyBot tags them in chat), "back" = !back, "remove" = !remove,
// "clear" = !qclear (empties the queue and the pitch; open/closed stays as it is).
// Waxy Control (the app on the stream PC) sends the X-Clip-Key header instead of a token: the same key as the OBS clip
// button. It can also send "open" = !qopen, "close" = !qclose, "next" = !next [arg: a position or a number],
// "ft" = !ft and "noshow" = !noshow, and WaxyBot says those in chat like the chat commands do.
import { timingSafeEqual } from "node:crypto";
import { cors, twitchUser, fail, VoteError, redis } from "../lib/shared.js";
import { load, publicView, command } from "../lib/queue.js";
import { say } from "../lib/bot.js";

let cfg = { at: 0, rules: {}, channel: "" };
async function config() {
  if (Date.now() - cfg.at > 60_000) {
    const r = await fetch("https://raw.githubusercontent.com/Waxysplash/waxydor/main/data/config.json?t=" + Math.floor(Date.now() / 60_000));
    if (r.ok) { const c = await r.json(); cfg = { at: Date.now(), rules: { ...c.queue, siteUrl: c.siteUrl }, channel: String(c.fanVote?.channel || "").toLowerCase() }; }
  }
  return cfg;
}

const keyOk = async (given) => {
  const want = (await redis("GET", "bot:clipkey")) || "";
  const a = Buffer.from(String(given || "")), b = Buffer.from(want);
  return want.length >= 16 && a.length === b.length && timingSafeEqual(a, b);
};

export default async function handler(req, res) {
  if (cors(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    const [s, c] = await Promise.all([load(), config()]);
    return res.json(publicView(s, c.rules));
  }
  try {
    const { token, action, login, arg } = req.body || {};
    const byKey = !!req.headers["x-clip-key"];
    let user, c;
    if (byKey) {
      if (!(await keyOk(req.headers["x-clip-key"]))) throw new VoteError(401, "key", "Bad key.");
      c = await config();
      user = { login: c.channel };
    } else {
      [user, c] = await Promise.all([twitchUser(token), config()]);
    }
    if (!c.channel || user.login.toLowerCase() !== c.channel) throw new VoteError(403, "captain", "Only the channel owner can run the queue from here.");
    let message = null;
    const named = { pick: "!pick", back: "!back", remove: "!remove", ...(byKey ? { noshow: "!noshow" } : {}) }[action];
    const plain = { clear: "!qclear", ...(byKey ? { open: "!qopen", close: "!qclose", next: "!next", ft: "!ft" } : {}) }[action];
    const cmd = named && login ? named : plain;
    if (cmd) {
      const args = named && login ? [String(login)] : action === "next" && arg ? [String(arg).slice(0, 12)] : [];
      message = await command(cmd, args, { login: user.login, name: user.login, mod: true }, c.rules, async () => true);
      // Tag them in chat like the chat command does. The pick stands even if Twitch chat is down.
      if (/you're up/.test(message) || ["open", "close", "ft", "noshow"].includes(action)) await say(message).catch((e) => console.error("queue say", e.message));
    }
    return res.json({ captain: true, message, queue: publicView(await load(), c.rules) });
  } catch (e) {
    return fail(res, e);
  }
}
