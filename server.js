const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const TelegramBot = require("node-telegram-bot-api");
const { createClient } = require("@supabase/supabase-js");

const TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL;
const PORT = process.env.PORT || 3000;

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
  auth: { persistSession: false }
});

function must(res) {
  if (res.error) throw res.error;
  return res.data;
}

function toUser(row) {
  return { id: row.id, name: row.name, gender: row.gender, partnerId: row.partner_id };
}

async function getUser(id, name) {
  const found = must(await sb.from("users").select("*").eq("id", id).maybeSingle());
  if (!found) {
    const row = must(await sb.from("users").insert({ id: id, name: name || "" }).select().single());
    return toUser(row);
  }
  if (name && found.name !== name) {
    must(await sb.from("users").update({ name: name }).eq("id", id));
    found.name = name;
  }
  return toUser(found);
}

async function listItems(ownerId) {
  return must(
    await sb.from("items").select("id, photo, title, price, note").eq("owner", ownerId).order("id", { ascending: false })
  );
}

function checkInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  params.delete("hash");
  const str = Array.from(params.entries()).map(function (e) { return e[0] + "=" + e[1]; }).sort().join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(TOKEN).digest();
  const check = crypto.createHmac("sha256", secret).update(str).digest("hex");
  if (check !== hash) return null;
  return JSON.parse(params.get("user"));
}

function wrap(fn) {
  return function (req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(function (e) {
      console.error(e);
      res.status(500).send("server error");
    });
  };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "8mb" }));

app.use(wrap(async function (req, res, next) {
  if (req.path === "/") return next();
  const u = checkInitData(req.get("X-Init-Data"));
  if (!u) return res.status(401).send("unauthorized");
  req.user = await getUser(String(u.id), u.first_name);
  next();
}));

app.get("/", function (req, res) { res.send("ok"); });

app.get("/api/state", wrap(async function (req, res) {
  const me = req.user;
  let partner = null;
  if (me.partnerId) {
    const row = must(await sb.from("users").select("*").eq("id", me.partnerId).maybeSingle());
    partner = row ? toUser(row) : null;
  }
  res.json({
    me: me,
    mine: await listItems(me.id),
    partner: partner ? await listItems(partner.id) : [],
    partnerName: partner ? partner.name : null
  });
}));

app.post("/api/gender", wrap(async function (req, res) {
  const gender = req.body.gender === "female" ? "female" : "male";
  must(await sb.from("users").update({ gender: gender }).eq("id", req.user.id));
  res.json({ ok: true });
}));

app.post("/api/items", wrap(async function (req, res) {
  const b = req.body;
  const item = {
    id: Date.now(),
    owner: req.user.id,
    photo: b.photo || null,
    title: String(b.title || "").slice(0, 200),
    price: String(b.price || "").slice(0, 20),
    note: String(b.note || "").slice(0, 1000)
  };
  must(await sb.from("items").insert(item));
  res.json({ id: item.id, photo: item.photo, title: item.title, price: item.price, note: item.note });
}));

app.delete("/api/items/:id", wrap(async function (req, res) {
  must(await sb.from("items").delete().eq("id", Number(req.params.id)).eq("owner", req.user.id));
  res.json({ ok: true });
}));

app.post("/api/invite", wrap(async function (req, res) {
  const code = crypto.randomBytes(3).toString("hex").toUpperCase();
  must(await sb.from("invites").insert({ code: code, owner: req.user.id }));
  res.json({ code: code });
}));

app.post("/api/join", wrap(async function (req, res) {
  const code = String(req.body.code || "").toUpperCase();
  const inv = must(await sb.from("invites").select("owner").eq("code", code).maybeSingle());
  if (!inv || inv.owner === req.user.id) return res.status(400).send("bad code");
  must(await sb.from("users").update({ partner_id: req.user.id }).eq("id", inv.owner));
  must(await sb.from("users").update({ partner_id: inv.owner }).eq("id", req.user.id));
  must(await sb.from("invites").delete().eq("code", code));
  res.json({ ok: true });
}));

app.listen(PORT, function () { console.log("server on " + PORT); });

const bot = new TelegramBot(TOKEN, { polling: true });
bot.on("polling_error", function (e) { console.error("polling_error", e.message); });

bot.onText(/\/start/, async function (msg) {
  try {
    await getUser(String(msg.from.id), msg.from.first_name);
    bot.sendMessage(msg.chat.id, "Привет! Открой приложение и добавляй хотелки. А ещё можно прислать мне фото с подписью: первая строка станет названием, вторая ценой, дальше описание.", {
      reply_markup: { inline_keyboard: [[{ text: "Открыть", web_app: { url: WEBAPP_URL } }]] }
    });
  } catch (e) { console.error(e); }
});

bot.on("photo", async function (msg) {
  try {
    const user = await getUser(String(msg.from.id), msg.from.first_name);
    const lines = (msg.caption || "").split("\n");
    const title = (lines[0] || "").trim();
    if (!title) return bot.sendMessage(msg.chat.id, "Добавь подпись к фото: первая строка станет названием.");
    const price = (lines[1] || "").replace(/[^0-9]/g, "");
    const note = lines.slice(2).join("\n").trim();
    const fileId = msg.photo[msg.photo.length - 1].file_id;
    const link = await bot.getFileLink(fileId);
    const resp = await fetch(link);
    const buf = Buffer.from(await resp.arrayBuffer());
    const photo = "data:image/jpeg;base64," + buf.toString("base64");
    must(await sb.from("items").insert({ id: Date.now(), owner: user.id, photo: photo, title: title, price: price, note: note }));
    bot.sendMessage(msg.chat.id, "Добавила в твой список: " + title);
  } catch (e) { console.error(e); }
});

bot.on("message", async function (msg) {
  try {
    if (msg.photo || !msg.text || msg.text.startsWith("/")) return;
    const user = await getUser(String(msg.from.id), msg.from.first_name);
    const lines = msg.text.split("\n");
    const price = (lines[1] || "").replace(/[^0-9]/g, "");
    must(await sb.from("items").insert({ id: Date.now(), owner: user.id, photo: null, title: lines[0].trim(), price: price, note: lines.slice(2).join("\n").trim() }));
    bot.sendMessage(msg.chat.id, "Добавила в твой список: " + lines[0].trim());
  } catch (e) { console.error(e); }
});
