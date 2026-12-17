const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const TelegramBot = require("node-telegram-bot-api");

const TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL;
const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || "./db.json";

let db = { users: {}, items: [], invites: {} };
if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
function save() { fs.writeFileSync(DB_FILE, JSON.stringify(db)); }

function getUser(id, name) {
  if (!db.users[id]) db.users[id] = { id: id, name: name || "", gender: null, partnerId: null };
  if (name) db.users[id].name = name;
  return db.users[id];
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

const app = express();
app.use(cors());
app.use(express.json({ limit: "8mb" }));

app.use(function (req, res, next) {
  if (req.path === "/") return next();
  const u = checkInitData(req.get("X-Init-Data"));
  if (!u) return res.status(401).send("unauthorized");
  req.user = getUser(String(u.id), u.first_name);
  next();
});

app.get("/", function (req, res) { res.send("ok"); });

app.get("/api/state", function (req, res) {
  const me = req.user;
  const partner = me.partnerId ? db.users[me.partnerId] : null;
  res.json({
    me: me,
    mine: db.items.filter(function (i) { return i.owner === me.id; }).reverse(),
    partner: partner ? db.items.filter(function (i) { return i.owner === partner.id; }).reverse() : [],
    partnerName: partner ? partner.name : null
  });
});

app.post("/api/gender", function (req, res) {
  req.user.gender = req.body.gender === "female" ? "female" : "male";
  save(); res.json({ ok: true });
});

app.post("/api/items", function (req, res) {
  const b = req.body;
  const item = { id: Date.now(), owner: req.user.id, photo: b.photo || null, title: String(b.title || "").slice(0, 200), price: String(b.price || "").slice(0, 20), note: String(b.note || "").slice(0, 1000) };
  db.items.push(item); save(); res.json(item);
});

app.delete("/api/items/:id", function (req, res) {
  db.items = db.items.filter(function (i) { return !(i.id === Number(req.params.id) && i.owner === req.user.id); });
  save(); res.json({ ok: true });
});

app.post("/api/invite", function (req, res) {
  const code = crypto.randomBytes(3).toString("hex").toUpperCase();
  db.invites[code] = req.user.id; save(); res.json({ code: code });
});

app.post("/api/join", function (req, res) {
  const code = String(req.body.code || "").toUpperCase();
  const ownerId = db.invites[code];
  if (!ownerId || ownerId === req.user.id) return res.status(400).send("bad code");
  db.users[ownerId].partnerId = req.user.id;
  req.user.partnerId = ownerId;
  delete db.invites[code]; save(); res.json({ ok: true });
});

app.listen(PORT, function () { console.log("server on " + PORT); });

const bot = new TelegramBot(TOKEN, { polling: true });

bot.onText(/\/start/, function (msg) {
  getUser(String(msg.from.id), msg.from.first_name); save();
  bot.sendMessage(msg.chat.id, "Привет! Открой приложение и добавляй хотелки. А ещё можно прислать мне фото с подписью: первая строка станет названием, вторая ценой, дальше описание.", {
    reply_markup: { inline_keyboard: [[{ text: "Открыть", web_app: { url: WEBAPP_URL } }]] }
  });
});

bot.on("photo", async function (msg) {
  const user = getUser(String(msg.from.id), msg.from.first_name);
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
  db.items.push({ id: Date.now(), owner: user.id, photo: photo, title: title, price: price, note: note });
  save();
  bot.sendMessage(msg.chat.id, "Добавила в твой список: " + title);
});

bot.on("message", function (msg) {
  if (msg.photo || (msg.text && msg.text.startsWith("/"))) return;
  if (!msg.text) return;
  const user = getUser(String(msg.from.id), msg.from.first_name);
  const lines = msg.text.split("\n");
  const price = (lines[1] || "").replace(/[^0-9]/g, "");
  db.items.push({ id: Date.now(), owner: user.id, photo: null, title: lines[0].trim(), price: price, note: lines.slice(2).join("\n").trim() });
  save();
  bot.sendMessage(msg.chat.id, "Добавила в твой список: " + lines[0].trim());
});
