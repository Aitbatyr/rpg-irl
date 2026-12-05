/* «Система» · прослойка: те же вызовы, что давал claude.ai (db, user, assets, room), но поверх Supabase. */
(() => {
  "use strict";
  // v39: язык как у страницы (index.en.html → lang="en")
  const L = (ru, en) => (document.documentElement.lang === "en" ? en : ru);
  const CFG = window.SISTEMA_CONFIG || {};
  // v45: ссылка «Reset password» приходит с #...type=recovery, а supabase-js стирает адрес при старте. Запоминаем до него,
  // иначе сайт видел сессию, входил и закрывал поле нового пароля (оно мигало и пропадало)
  const RECOVERY = /type=recovery/.test(location.hash);
  const sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  window.SISTEMA_BLOB = (id) => CFG.url + "/storage/v1/object/public/blobs/" + encodeURIComponent(id);
  let account = null, readyRes;
  const ready = new Promise((r) => (readyRes = r));

  // ---------- helpers ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const collOf = (p) => p.split("/").slice(0, -1).join("/");
  const idOf = (p) => p.split("/").pop();
  const autoId = () => { const a = "abcdefghijklmnopqrstuvwxyz0123456789"; let s = ""; const r = crypto.getRandomValues(new Uint8Array(20)); for (const x of r) s += a[x % 36]; return s; };
  const hex32 = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const clean = (d) => JSON.parse(JSON.stringify(d ?? {}));
  function mapErr(e) {
    const code = e && e.code;
    const err = new Error((e && e.message) || "error");
    err.code = code === "42501" || /row-level security|permission/i.test(err.message) ? "invalid_argument" : code === "P0002" ? "not_found" : "unavailable";
    return err;
  }

  // ---------- live queries ----------
  // v31: живое обновление применяем прямо из события (в нём уже есть новая версия документа), а не перечитываем
  // всю коллекцию. row: undefined = данных нет (перечитать), null = документ удалён, { data } = новая версия.
  const watchers = new Set();
  function notify(coll, path, row) { for (const w of watchers) if ((coll && w.coll === coll) || (path && w.path === path)) { if (row === undefined || !w.apply(path, row)) w.kick(); } }
  function kickAll() { for (const w of watchers) w.kick(); }
  const cmpId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  function watch(spec) {
    let last = null, timer = null, alive = true, busy = false, again = false, cur;
    const emit = (rows) => { const sig = JSON.stringify(rows); if (sig !== last && alive) { last = sig; spec.next(spec.mk(rows)); } };
    const fire = async () => {
      if (!alive) return;
      if (busy) { again = true; return; }
      busy = true;
      try {
        const rows = await spec.run();
        cur = rows; emit(rows);
      } catch (e) { clearTimeout(timer); timer = setTimeout(() => { timer = null; fire(); }, 5000); }
      busy = false;
      if (again) { again = false; fire(); }
    };
    // true: событие применено; false: надёжнее перечитать (ещё не загружено, идёт чтение, не помещается в лимит)
    const apply = (path, row) => {
      if (!alive || cur === undefined || busy || timer) return false;
      if (spec.path) { cur = row ? row.data : null; emit(cur); return true; }
      const id = idOf(path), i = cur.findIndex((r) => r.id === id), ok = !!row && spec.match(row.data);
      if (ok) {
        if (i < 0 && cur.length >= spec.lim) return false;
        const next = cur.slice(); if (i >= 0) next[i] = { id, data: row.data }; else { next.push({ id, data: row.data }); next.sort(cmpId); }
        cur = next;
      } else if (i >= 0) { cur = cur.slice(); cur.splice(i, 1); } else return true;
      emit(cur); return true;
    };
    const entry = { coll: spec.coll, path: spec.path, apply, kick: () => { clearTimeout(timer); timer = setTimeout(() => { timer = null; fire(); }, 80); } };
    watchers.add(entry);
    setTimeout(fire, 0);
    return () => { alive = false; clearTimeout(timer); watchers.delete(entry); };
  }
  const snapDoc = (id, data) => ({ id, exists: data !== undefined && data !== null, data: () => (data == null ? undefined : JSON.parse(JSON.stringify(data))), metadata: { fromCache: false, hasPendingWrites: false } });
  const snapColl = (rows) => { const docs = rows.map((r) => snapDoc(r.id, r.data)); return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } }; };

  // то же сравнение, что делает база для data->>k (текст)
  const match1 = (d, k, op, v) => {
    const x = d && d[k] == null ? null : d && typeof d[k] === "object" ? JSON.stringify(d[k]) : String(d ? d[k] : ""), y = String(v);
    if (x == null) return false;
    return op === ">=" ? x >= y : op === "<" ? x < y : op === "==" ? x === y : op === ">" ? x > y : op === "<=" ? x <= y : true;
  };
  function coll(path, filters = [], lim = 1000) {
    const run = async () => {
      let q = sb.from("docs").select("id,data").eq("coll", path);
      for (const [k, op, v] of filters) {
        const c = "data->>" + k;
        if (op === ">=") q = q.gte(c, String(v)); else if (op === "<") q = q.lt(c, String(v)); else if (op === "==") q = q.eq(c, String(v));
        else if (op === ">") q = q.gt(c, String(v)); else if (op === "<=") q = q.lte(c, String(v));
      }
      // v40: при лимите берём САМЫЕ НОВЫЕ документы (id растут со временем), а не самые старые; наружу как раньше, по возрастанию id
      const { data, error } = await q.order("id", { ascending: false }).limit(lim);
      if (error) throw mapErr(error);
      return (data || []).reverse();
    };
    const api = {
      where: (k, op, v) => coll(path, filters.concat([[k, op, v]]), lim),
      orderBy: () => api,
      limit: (n) => coll(path, filters, n),
      get: async () => snapColl(await run()),
      onSnapshot: (next, onError) => watch({ coll: path, run, next, mk: snapColl, onError, lim, match: (d) => filters.every(([k, op, v]) => match1(d, k, op, v)) }),
      doc: (id) => docRef(path + "/" + (id || autoId())),
      add: async (d) => { const r = docRef(path + "/" + autoId()); await r.set(d); return r; },
    };
    return api;
  }
  function docRef(path) {
    const id = idOf(path), c = collOf(path);
    const run = async () => {
      const { data, error } = await sb.from("docs").select("data").eq("path", path).maybeSingle();
      if (error) throw mapErr(error);
      return data ? data.data : null;
    };
    return {
      id, path,
      get: async () => snapDoc(id, await run()),
      set: async (d) => {
        const { error } = await sb.from("docs").upsert({ path, coll: c, id, data: clean(d), updated_at: new Date().toISOString() }, { onConflict: "path" });
        if (error) throw mapErr(error);
        notify(c, path, { data: clean(d) });
      },
      update: async (d) => {
        const { error } = await sb.rpc("doc_merge", { p_path: path, p_patch: clean(d) });
        if (error) throw mapErr(error);
        notify(c, path);
      },
      delete: async () => {
        const { error } = await sb.from("docs").delete().eq("path", path);
        if (error) throw mapErr(error);
        notify(c, path, null);
      },
      onSnapshot: (next) => watch({ path, run, next, mk: (d) => snapDoc(id, d) }),
      acquire: async (o) => {
        const { data, error } = await sb.rpc("server_now");
        if (error) throw mapErr(error);
        return { acquired: true, expiresAt: new Date(Number(data) + ((o && o.ttlMs) || 1000)).toISOString() };
      },
      collection: (s) => coll(path + "/" + s),
    };
  }
  const dbApi = Object.freeze({ doc: docRef, collection: (p) => coll(p) });

  let live = false;
  function startRealtime() {
    let was = false;
    sb.channel("docs-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "docs" }, (p) => {
        const path = (p.new && p.new.path) || (p.old && p.old.path);
        if (!path) return;
        if (p.eventType === "DELETE") notify(collOf(path), path, null);
        else notify(collOf(path), path, p.new && p.new.data !== undefined && !(p.errors && p.errors.length) ? { data: p.new.data } : undefined);
      })
      .subscribe((st) => { live = st === "SUBSCRIBED"; if (live) { if (was) kickAll(); was = true; } });
    // v46 (агент скорости): запасная пересверка только если живые обновления не подключены (раньше всё перечитывалось каждые 10 мин: ~13 тыс. запросов в день)
    setInterval(() => { if (!document.hidden && !live) kickAll(); }, 600000);
    let hiddenAt = 0;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      const away = Date.now() - hiddenAt;
      if (away > 30000 && (!live || away > 15 * 60e3)) kickAll();
      // v46: двухфакторку включили на другом устройстве, а эта вкладка вошла без кода: база отдаёт пустое, просим код
      if (away > 30000 && account) needMfa().then((x) => { if (x) showMfa(async () => location.reload()); }, () => {});
    });
  }

  // ---------- user ----------
  const userApi = Object.freeze({
    id: async () => account.uid,
    me: async () => ({ id: account.uid, name: account.email || "" }),
    isOwner: async () => !!account.admin,
    canEdit: async () => !!account.admin,
    can: async () => true,
    profiles: async (ids) => {
      const list = [].concat(ids || []);
      const { data } = await sb.from("accounts").select("uid,email").in("uid", list);
      return Object.fromEntries(list.map((i) => { const a = (data || []).find((x) => x.uid === i); return [i, { id: i, name: a ? a.email || "" : "", avatarUrl: "", guest: false, isMe: i === account.uid }]; }));
    },
  });

  // ---------- assets ----------
  const assetsApi = Object.freeze({
    upload: async (blob) => {
      const id = hex32();
      const { error } = await sb.storage.from("blobs").upload(id, blob, { contentType: blob.type || "image/jpeg", upsert: false, cacheControl: "31536000" });
      if (error) throw mapErr(error);
      return { id, url: window.SISTEMA_BLOB(id), sizeBytes: blob.size, contentType: blob.type };
    },
    delete: async (id) => { await sb.storage.from("blobs").remove([id]); },
    list: async () => ({ assets: [], usage: {} }),
  });

  // ---------- room (кто онлайн) ----------
  let roomApi = null;
  function makeRoom() {
    let state = {}, joined = false;
    const fns = new Set();
    const ch = sb.channel("online", { config: { private: true, presence: { key: account.uid } } }); // v46: приватный канал (только участники)
    const peers = () => { const st = ch.presenceState(); return Object.keys(st).map((k) => ({ peer: k, by: k, kind: "viewer", isMe: k === account.uid, sameTab: false, guest: false, presence: (st[k] && (st[k].find((m) => m && !m.away) || st[k][0])) || {}, updatedAt: Date.now() })); };
    const emit = () => { const ps = peers(); fns.forEach((f) => { try { f({ peers: ps, joined: [], left: [], updated: [] }); } catch {} }); };
    ch.on("presence", { event: "sync" }, emit).subscribe(async (st) => { if (st === "SUBSCRIBED") { joined = true; try { await ch.track(state); } catch {} } });
    return Object.freeze({
      presence: async (p) => { state = { ...state, ...p }; if (joined) await ch.track(state); },
      onPeers: (fn) => { fns.add(fn); setTimeout(emit, 0); return () => fns.delete(fn); },
      peers,
      connected: () => joined,
    });
  }

  // ---------- v33: «печатает…» в чате группы (realtime broadcast, в базу ничего не пишется) ----------
  const typCh = {};
  window.SISTEMA_TYPING = Object.freeze({
    join(gid, cb) {
      const ch = sb.channel("typing-" + gid, { config: { private: true, broadcast: { self: false } } }); // v46: только своя группа
      ch.on("broadcast", { event: "typing" }, (m) => { try { cb((m && m.payload) || {}); } catch {} }).subscribe();
      typCh[gid] = ch;
      return () => { if (typCh[gid] === ch) delete typCh[gid]; try { sb.removeChannel(ch); } catch {} };
    },
    send(gid, payload) { const ch = typCh[gid]; if (!ch) return; try { const r = ch.send({ type: "broadcast", event: "typing", payload }); if (r && r.catch) r.catch(() => {}); } catch {} },
  });

  // ---------- v38: удалить сообщение в чате группы: остаётся «Сообщение удалено» и кто удалил (права проверяет база) ----------
  window.SISTEMA_CHATDEL = async (gid, id) => {
    const { error } = await sb.rpc("g_chat_del", { p_id: id });
    if (error) throw mapErr(error);
    notify("g/" + gid + "/chat", "g/" + gid + "/chat/" + id);
  };

  // ---------- push-уведомления ----------
  const FN = CFG.url + "/functions/v1/push";
  const b64u = (s) => { const p = "=".repeat((4 - (s.length % 4)) % 4), b = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
  const sameKey = (buf, key) => { if (!buf) return false; const a = new Uint8Array(buf), k = b64u(key); return a.length === k.length && a.every((x, i) => x === k[i]); };
  async function fnKey() { const r = await fetch(FN + "?key=1", { headers: { apikey: CFG.key } }); if (!r.ok) throw new Error("fn " + r.status); const j = await r.json(); if (!j.key) throw new Error("no key"); return j.key; }
  async function curSub() { if (!("serviceWorker" in navigator)) return null; const reg = await navigator.serviceWorker.getRegistration(); return reg ? reg.pushManager.getSubscription() : null; }
  window.SISTEMA_PUSH = Object.freeze({
    supported: () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && window.isSecureContext,
    iosNeedsInstall: () => /iPhone|iPad|iPod/.test(navigator.userAgent) && !(navigator.standalone || (window.matchMedia && matchMedia("(display-mode: standalone)").matches)),
    available: async () => { try { await fnKey(); return true; } catch { return false; } },
    state: async () => {
      const perm = "Notification" in window ? Notification.permission : "unsupported";
      const sub = await curSub().catch(() => null);
      if (!sub) return { on: false, perm };
      const { data } = await sb.from("push_subs").select("prefs").eq("endpoint", sub.endpoint).maybeSingle();
      return { on: !!data, prefs: (data && data.prefs) || {}, perm };
    },
    enable: async (prefs) => {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") throw new Error("denied");
      const key = await fnKey();
      const reg = await navigator.serviceWorker.register("sw.js");
      await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (sub && !sameKey(sub.options && sub.options.applicationServerKey, key)) { await sub.unsubscribe(); sub = null; }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(key) });
      const j = sub.toJSON();
      const { error } = await sb.from("push_subs").upsert({ uid: account.uid, endpoint: j.endpoint, sub: j, prefs: prefs || {} }, { onConflict: "endpoint" });
      if (error) throw error;
      // v43 (05.12, переезд на tieryx.com): подписки со старого адреса помечены prefs.o = "old"; включил на новом сайте, старые убираем, иначе уведомления дублируются
      await sb.from("push_subs").delete().eq("uid", account.uid).eq("prefs->>o", "old").neq("endpoint", j.endpoint).then(() => {}, () => {});
      return true;
    },
    disable: async () => { const sub = await curSub(); if (sub) { await sb.from("push_subs").delete().eq("endpoint", sub.endpoint); await sub.unsubscribe().catch(() => {}); } },
    setPrefs: async (prefs) => { const sub = await curSub(); if (sub) await sb.from("push_subs").update({ prefs }).eq("endpoint", sub.endpoint); },
    test: async () => {
      const { data } = await sb.auth.getSession();
      const r = await fetch(FN, { method: "POST", headers: { apikey: CFG.key, Authorization: "Bearer " + (data.session ? data.session.access_token : ""), "Content-Type": "application/json" }, body: JSON.stringify({ type: "selftest" }) });
      const j = await r.json().catch(() => ({}));
      return r.ok ? j.sent || 0 : -1;
    },
  });
  if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", (e) => { if (e.data && e.data.type === "nav" && typeof window.SISTEMA_NAV === "function") window.SISTEMA_NAV(e.data.url); });

  // журнал ошибок: сайт сообщает о сбоях на устройствах игроков (таблица client_errors, читает только админ)
  let errSent = 0; const errSeen = new Set();
  window.SISTEMA_LOGERR = (o) => {
    try {
      if (!account || errSent >= 5) return;
      const msg = String((o && o.msg) || "").slice(0, 500), key = msg + "|" + String((o && o.where) || "");
      if (!msg || errSeen.has(key)) return;
      errSeen.add(key); errSent++;
      sb.from("client_errors").insert({ uid: account.uid, ver: Number(o.ver) || null, msg, stack: String(o.stack || "").slice(0, 2000), ua: navigator.userAgent.slice(0, 300), url: (location.hash || "").slice(0, 40) }).then(() => {}, () => {});
    } catch {}
  };
  // v28: функция sys на сервере (группы, покупки, награды). Ответ: { ok, error?, ... }
  window.SISTEMA_FN = async (body) => {
    try {
      const { data, error } = await sb.functions.invoke("sys", { body });
      if (error) { let m = ""; try { const j = await error.context.json(); m = j && j.error; } catch {} if (/двухфакторн/i.test(m || "")) needMfa().then((x) => { if (x) showMfa(async () => location.reload()); }, () => {}); return { ok: false, error: m || L("Нет связи с сервером. Попробуй ещё раз.", "No connection to the server. Try again.") }; }
      return data || { ok: false, error: L("Пустой ответ сервера.", "Empty server response.") };
    } catch { return { ok: false, error: L("Нет связи с сервером. Попробуй ещё раз.", "No connection to the server. Try again.") }; }
  };
  window.claude = Object.freeze({
    use: async (name) => {
      await ready;
      if (name === "db") return dbApi;
      if (name === "user") return userApi;
      if (name === "assets") return assetsApi;
      if (name === "room") { if (!roomApi) roomApi = makeRoom(); return roomApi; }
      return null;
    },
  });

  // ---------- вход ----------
  const css = document.createElement("style");
  css.textContent = `
#authOv{position:fixed;inset:0;z-index:200;display:grid;place-items:center;padding:16px;background:rgba(3,6,14,.92);backdrop-filter:blur(4px)}
#authOv .box{width:100%;max-width:380px;display:flex;flex-direction:column;gap:12px;padding:22px;border:1px solid var(--line,#2a6c8f);background:var(--panel-solid,#0b1830);color:var(--fg,#dcebff);font-family:var(--f-body,system-ui)}
#authOv h1{margin:0;font:800 italic 30px/1 var(--f-display,system-ui);letter-spacing:.02em}
#authOv input{font:inherit;font-size:16px;padding:12px;border:1px solid var(--line,#2a6c8f);background:var(--bg,#060a14);color:inherit}
#authOv .row{display:flex;gap:8px;flex-wrap:wrap}
#authOv .msg{font-size:13px;min-height:1em;color:var(--gold,#ffcf5c)}
#authOv .lnk{background:none;border:0;color:var(--muted,#7f95ba);font:inherit;font-size:13px;text-decoration:underline;cursor:pointer;padding:0;align-self:flex-start}
.authfoot{display:flex;justify-content:center;gap:8px;font-size:12px;color:var(--muted,#7f95ba);padding:0 16px 90px}
.authfoot button{background:none;border:0;color:inherit;text-decoration:underline;cursor:pointer;font:inherit}`;
  document.head.appendChild(css);
  let mode = "in";
  // v43 (05.12): понятные ошибки входа и писем; повторная отправка письма с подтверждением; ссылки из писем, которые устарели
  const RE_RATE = /rate limit|security purposes|only request this|too many/i;
  const authErr = (t) => /Invalid login/i.test(t) ? L("Неверная почта или пароль.", "Wrong email or password.")
    : /already registered|already been registered/i.test(t) ? L("Такая почта уже зарегистрирована. Нажми «У меня уже есть аккаунт».", "This email is already registered. Tap “I already have an account”.")
    : /not confirmed/i.test(t) ? L("Почта ещё не подтверждена. Открой ссылку из письма или отправь письмо ещё раз.", "Your email isn't confirmed yet. Open the link from the email or send it again.")
    : /should be different|same.*password/i.test(t) ? L("Новый пароль должен отличаться от старого.", "The new password must be different from the old one.")
    : /Password should|weak/i.test(t) ? L("Пароль слишком короткий или простой: от 6 символов.", "The password is too short or simple: 6+ characters.")
    : /invalid format|validate email|invalid.*email/i.test(t) ? L("Проверь почту: похоже, в ней опечатка.", "Check the email: it looks like there's a typo.")
    : /captcha/i.test(t) ? L("Проверка «не робот» не прошла. Попробуй ещё раз.", "The “not a robot” check failed. Try again.")
    : RE_RATE.test(t) ? L("Слишком часто. Подожди минуту и попробуй ещё раз.", "Too many attempts. Wait a minute and try again.")
    : /fetch|network/i.test(t) ? L("Нет связи. Проверь интернет и попробуй ещё раз.", "No connection. Check your internet and try again.")
    : L("Ошибка: ", "Error: ") + t;
  let resendEmail = "", coolUntil = 0;
  // v45: капча Cloudflare Turnstile на входе, регистрации и письмах (ключ в config.js). Не загрузилась: шлём без неё
  const CAP_KEY = CFG.captcha || "";
  let capTok = "", capW = null, capLoad = null;
  const capScript = () => {
    if (!CAP_KEY || location.protocol === "file:") return Promise.resolve(false);
    if (!capLoad) capLoad = new Promise((res) => { const sc = document.createElement("script"); sc.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"; sc.async = true; sc.onload = () => res(true); sc.onerror = () => res(false); document.head.appendChild(sc); setTimeout(() => res(!!window.turnstile), 15000); });
    return capLoad;
  };
  async function capMount() {
    try { if (capW != null && window.turnstile) window.turnstile.remove(capW); } catch {}
    capTok = ""; capW = null;
    const el = document.getElementById("authCap"); if (!el) return;
    if (!(await capScript()) || !window.turnstile || !document.body.contains(el)) return;
    try { capW = window.turnstile.render(el, { sitekey: CAP_KEY, theme: "dark", size: "flexible", language: L("ru", "en"), callback: (t) => { capTok = t; }, "expired-callback": () => { capTok = ""; }, "error-callback": () => { capTok = ""; } }); } catch { capW = null; }
  }
  const capOpt = () => (capTok ? { captchaToken: capTok } : {});
  const capReset = () => { capTok = ""; try { if (capW != null && window.turnstile) window.turnstile.reset(capW); } catch {} };
  async function capReady(m) {
    if (capW == null || capTok) return true;
    m.textContent = L("Секунду: проверяем, что ты не робот…", "One sec: checking you're not a robot…");
    for (let i = 0; i < 25 && !capTok; i++) await new Promise((r) => setTimeout(r, 300));
    if (capTok) { m.textContent = ""; return true; }
    m.textContent = L("Подтверди, что ты не робот: окошко над кнопками.", "Confirm you're not a robot: the box above the buttons.");
    return false;
  }
  // v45: двухфакторная защита (код из приложения). Пароль верный, а уровень входа aal1: просим код, пока не введёт, сайт не открываем
  async function needMfa() {
    try { const { data } = await sb.auth.mfa.getAuthenticatorAssuranceLevel(); return !!data && data.nextLevel === "aal2" && data.currentLevel !== "aal2"; } catch { return false; }
  }
  async function mfaVerify(code) {
    const { data: fs, error: e1 } = await sb.auth.mfa.listFactors(); if (e1) throw e1;
    const f = ((fs && fs.totp) || []).find((x) => x.status === "verified"); if (!f) throw new Error("no factor");
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: f.id, code }); if (error) throw error;
  }
  function showMfa(after) {
    let ov = document.getElementById("authOv");
    if (!ov) { ov = document.createElement("div"); ov.id = "authOv"; document.body.appendChild(ov); }
    ov.innerHTML = '<form class="box" id="mfaForm" autocomplete="off"><h1>TIERYX<span style="color:var(--sys,#5ec8ff)">.</span></h1>' +
      '<div style="font-size:14px;color:var(--muted,#7f95ba)">' + L("Двухфакторная защита: введи 6 цифр из приложения-аутентификатора.", "Two-factor protection: enter the 6 digits from your authenticator app.") + "</div>" +
      '<input type="text" id="mfaCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" required>' +
      '<div class="msg" id="mfaMsg"></div><div class="row"><button class="btn" type="submit">' + L("Войти", "Sign in") + '</button><button class="btn ghost" type="button" id="mfaOut">' + L("Выйти", "Sign out") + "</button></div></form>";
    const f = document.getElementById("mfaForm"), m = document.getElementById("mfaMsg"), c = document.getElementById("mfaCode");
    c.focus();
    document.getElementById("mfaOut").onclick = async () => { await sb.auth.signOut().catch(() => {}); location.reload(); };
    f.onsubmit = async (e) => {
      e.preventDefault();
      const code = c.value.replace(/\D/g, "");
      if (code.length !== 6) { m.textContent = L("Нужно 6 цифр.", "6 digits needed."); return; }
      const btn = f.querySelector('button[type="submit"]'); btn.disabled = true; m.textContent = "";
      try { await mfaVerify(code); ov.remove(); await after(); }
      catch (err) { const t = String((err && err.message) || err); m.textContent = /invalid|expired|code/i.test(t) ? L("Код не подошёл. Проверь время на телефоне и введи новый.", "Wrong code. Check your phone's time and enter a new one.") : authErr(t); c.value = ""; c.focus(); btn.disabled = false; }
    };
  }
  const cool = (btn) => { const left = Math.ceil((coolUntil - Date.now()) / 1000); if (left > 0) { btn.disabled = true; btn.textContent = btn.dataset.t + " (" + left + ")"; setTimeout(() => cool(btn), 1000); } else { btn.disabled = false; btn.textContent = btn.dataset.t; } };
  function showLogin(msg) {
    let ov = document.getElementById("authOv");
    if (!ov) { ov = document.createElement("div"); ov.id = "authOv"; document.body.appendChild(ov); }
    const reset = mode === "newpass";
    ov.innerHTML = '<form class="box" id="authForm" autocomplete="on"><h1>TIERYX<span style="color:var(--sys,#5ec8ff)">.</span></h1>' +
      '<div style="font-size:14px;color:var(--muted,#7f95ba)">' + (reset ? L("Придумай новый пароль.", "Choose a new password.") : mode === "up" ? L("Создай аккаунт: почта и пароль от 6 символов.", "Create an account: email and a password of 6+ characters.") : L("Вход в Tieryx.", "Sign in to Tieryx.")) + "</div>" +
      (reset ? "" : '<input type="email" id="authEmail" placeholder="' + L("Почта", "Email") + '" required autocomplete="email">') +
      '<input type="password" id="authPass" placeholder="' + (reset ? L("Новый пароль", "New password") : L("Пароль", "Password")) + '" required minlength="6" autocomplete="' + (mode === "in" ? "current-password" : "new-password") + '">' +
      (reset ? "" : '<div id="authCap" style="min-height:0"></div>') +
      '<div class="msg" id="authMsg">' + esc(msg || "") + "</div>" +
      '<div class="row"><button class="btn" type="submit">' + (reset ? L("Сохранить", "Save") : mode === "up" ? L("Создать аккаунт", "Create account") : L("Войти", "Sign in")) + "</button>" +
      (reset ? "" : '<button class="btn ghost" type="button" id="authSwitch">' + (mode === "up" ? L("У меня уже есть аккаунт", "I already have an account") : L("Создать аккаунт", "Create account")) + "</button>") + "</div>" +
      (mode === "in" ? '<button class="lnk" type="button" id="authForgot">' + L("Забыл пароль", "Forgot password") + '</button>' : "") +
      (!reset && resendEmail ? '<button class="lnk" type="button" id="authResend" data-t="' + L("Отправить письмо ещё раз", "Send the email again") + '">' + L("Отправить письмо ещё раз", "Send the email again") + "</button>" : "") + "</form>";
    const f = document.getElementById("authForm"), m = document.getElementById("authMsg");
    if (!reset) capMount();
    const sw = document.getElementById("authSwitch"); if (sw) sw.onclick = () => { mode = mode === "up" ? "in" : "up"; showLogin(); };
    const em = document.getElementById("authEmail"); if (em && resendEmail && !em.value) em.value = resendEmail;
    const fg = document.getElementById("authForgot");
    if (fg) { fg.dataset.t = fg.textContent; cool(fg); fg.onclick = async () => {
      const email = (document.getElementById("authEmail").value || "").trim();
      if (!email) { m.textContent = L("Впиши почту, и я пришлю ссылку для нового пароля.", "Enter your email and I'll send a link to set a new password."); return; }
      fg.disabled = true;
      if (!(await capReady(m))) { cool(fg); return; }
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname, ...capOpt() }); capReset();
      m.textContent = error ? authErr(String(error.message || error)) : L("Письмо отправлено на " + email + ". Открой ссылку из него на этом устройстве. Нет письма: проверь «Спам».", "Email sent to " + email + ". Open the link from it on this device. No email? Check Spam.");
      if (!error) coolUntil = Date.now() + 60e3; cool(fg);
    }; }
    const rs = document.getElementById("authResend");
    if (rs) { cool(rs); rs.onclick = async () => {
      const email = ((document.getElementById("authEmail") || {}).value || resendEmail || "").trim();
      if (!email) return;
      rs.disabled = true;
      if (!(await capReady(m))) { cool(rs); return; }
      const { error } = await sb.auth.resend({ type: "signup", email, options: { emailRedirectTo: location.origin + location.pathname, ...capOpt() } }); capReset();
      m.textContent = error ? authErr(String(error.message || error)) : L("Письмо отправлено ещё раз на " + email + ". Нет письма: проверь «Спам».", "Sent again to " + email + ". No email? Check Spam.");
      if (!error) coolUntil = Date.now() + 60e3; cool(rs);
    }; }
    f.onsubmit = async (e) => {
      e.preventDefault();
      const btn = f.querySelector('button[type="submit"]'); btn.disabled = true; m.textContent = "";
      try {
        const password = document.getElementById("authPass").value;
        if (reset) {
          let { error } = await sb.auth.updateUser({ password });
          if (error && /aal2|assurance/i.test(String(error.message || error))) { showMfa(async () => { mode = "newpass"; showLogin(L("Код принят. Нажми «Сохранить» ещё раз.", "Code accepted. Tap “Save” again.")); }); return; }
          if (error) throw error;
          m.textContent = L("Пароль изменён. Входим…", "Password changed. Signing in…");
          mode = "in"; if (location.hash) history.replaceState(null, "", location.pathname + location.search);
          setTimeout(async () => { ov.remove(); if (!account) await onSession(); }, 900);
          return;
        }
        const email = document.getElementById("authEmail").value.trim();
        if (!(await capReady(m))) { btn.disabled = false; return; }
        const r = mode === "up" ? await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname, ...capOpt() } }) : await sb.auth.signInWithPassword({ email, password, options: capOpt() });
        capReset();
        if (r.error) { if (/not confirmed/i.test(String(r.error.message))) resendEmail = email; throw r.error; }
        // Supabase на уже зарегистрированную почту отвечает «успехом» с пустым identities
        if (mode === "up" && !r.data.session && r.data.user && Array.isArray(r.data.user.identities) && !r.data.user.identities.length) throw new Error("already registered");
        if (!r.data.session) { resendEmail = email; coolUntil = Date.now() + 60e3; mode = "in"; showLogin(L("Почти готово: мы отправили письмо на " + email + ". Открой ссылку из него, и аккаунт заработает. Нет письма: проверь «Спам».", "Almost done: we sent an email to " + email + ". Open the link in it to activate the account. No email? Check Spam.")); return; }
        await onSession();
      } catch (err) {
        const t = String((err && err.message) || err);
        if (resendEmail && /not confirmed/i.test(t) && !document.getElementById("authResend")) { showLogin(authErr(t)); return; }
        m.textContent = authErr(t);
      }
      btn.disabled = false;
    };
  }

  async function loadAccount() {
    const { data: u } = await sb.auth.getUser();
    if (!u || !u.user) return null;
    for (let i = 0; i < 6; i++) {
      const { data } = await sb.from("accounts").select("*").eq("auth_id", u.user.id).maybeSingle();
      if (data) return data;
      await new Promise((r) => setTimeout(r, 700));
    }
    return null;
  }
  async function onSession() {
    if (account) return;
    if (await needMfa()) { showMfa(onSession); return; }
    const a = await loadAccount();
    if (!a) { showLogin(L("Не удалось загрузить аккаунт. Обнови страницу.", "Couldn't load the account. Reload the page.")); return; }
    account = a;
    const ov = document.getElementById("authOv"); if (ov) ov.remove();
    startRealtime();
    readyRes();
    addFooter();
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => mfaPanel(), { once: true }); else mfaPanel();
    watchBinding();
    if (account.admin) { setTimeout(ownerPanel, 1500); setInterval(() => { if (!document.hidden) ownerPanel(); }, 60000); }
  }

  // v45: ⚙ Настройки → «Безопасность»: включить и выключить двухфакторную защиту
  let mfaSt = { step: "", fid: "", qr: "", secret: "", msg: "" };
  async function mfaPanel() {
    const box = document.getElementById("mfaBox"); if (!box || !account) return;
    let on = null;
    try { const { data } = await sb.auth.mfa.listFactors(); on = ((data && data.totp) || []).find((x) => x.status === "verified") || null; } catch {}
    const msg = mfaSt.msg ? '<p class="hint" style="color:var(--gold,#ffcf5c);margin:6px 0 0">' + esc(mfaSt.msg) + "</p>" : "";
    if (on) {
      box.innerHTML = '<div class="setrow"><span><b>' + L("Двухфакторная защита: включена ✅", "Two-factor protection: on ✅") + '</b><span class="hint" style="display:block">' +
        L("При входе на новом устройстве кроме пароля нужен код из приложения.", "Signing in on a new device needs a code from the app besides the password.") + "</span></span>" +
        (mfaSt.step === "off" ? '<span style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn sm no" id="mfaOffYes">' + L("Точно выключить", "Turn off") + '</button><button type="button" class="btn sm ghost" id="mfaOffNo">' + L("Отмена", "Cancel") + "</button></span>"
          : '<button type="button" class="btn sm ghost" id="mfaOff">' + L("Выключить", "Turn off") + "</button>") + "</div>" + msg;
      const b1 = document.getElementById("mfaOff"); if (b1) b1.onclick = () => { mfaSt = { step: "off", msg: "" }; mfaPanel(); };
      const b2 = document.getElementById("mfaOffNo"); if (b2) b2.onclick = () => { mfaSt = { step: "", msg: "" }; mfaPanel(); };
      const b3 = document.getElementById("mfaOffYes"); if (b3) b3.onclick = async () => {
        b3.disabled = true;
        const { error } = await sb.auth.mfa.unenroll({ factorId: on.id });
        mfaSt = { step: "", msg: error ? authErr(String(error.message || error)) : L("Двухфакторная защита выключена.", "Two-factor protection is off.") };
        if (!error) await sb.auth.refreshSession().catch(() => {});
        mfaPanel();
      };
      return;
    }
    if (mfaSt.step === "add" && mfaSt.fid) {
      box.innerHTML = '<p class="hint" style="margin:0 0 8px">' + L("1. Открой приложение-аутентификатор (Google Authenticator, Microsoft Authenticator, Authy) и отсканируй QR-код.", "1. Open an authenticator app (Google Authenticator, Microsoft Authenticator, Authy) and scan the QR code.") + "</p>" +
        '<img src="' + esc(mfaSt.qr) + '" alt="QR" width="180" height="180" style="background:#fff;padding:8px;border-radius:8px;display:block">' +
        '<p class="hint" style="margin:8px 0 0">' + L("Не сканируется или нужен запасной ключ: впиши в приложение вручную и сохрани его в надёжном месте. С ним коды можно восстановить на новом телефоне.", "Can't scan, or want a backup: type this key into the app and keep it somewhere safe. It restores the codes on a new phone.") + "</p>" +
        '<code style="display:block;word-break:break-all;user-select:all;margin:4px 0 10px;font-size:13px">' + esc(mfaSt.secret) + "</code>" +
        '<p class="hint" style="margin:0 0 6px">' + L("2. Введи 6 цифр из приложения.", "2. Enter the 6 digits from the app.") + "</p>" +
        '<span style="display:flex;gap:6px;flex-wrap:wrap"><input type="text" id="mfaNew" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" style="width:110px">' +
        '<button type="button" class="btn sm" id="mfaOk">' + L("Включить", "Turn on") + '</button><button type="button" class="btn sm ghost" id="mfaCancel">' + L("Отмена", "Cancel") + "</button></span>" + msg;
      document.getElementById("mfaCancel").onclick = async () => { await sb.auth.mfa.unenroll({ factorId: mfaSt.fid }).catch(() => {}); mfaSt = { step: "", msg: "" }; mfaPanel(); };
      document.getElementById("mfaOk").onclick = async (e) => {
        const code = (document.getElementById("mfaNew").value || "").replace(/\D/g, "");
        if (code.length !== 6) { mfaSt.msg = L("Нужно 6 цифр.", "6 digits needed."); mfaPanel(); return; }
        e.target.disabled = true;
        const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: mfaSt.fid, code });
        if (error) { mfaSt.msg = L("Код не подошёл. Проверь время на телефоне и введи новый.", "Wrong code. Check your phone's time and enter a new one."); mfaPanel(); return; }
        mfaSt = { step: "", msg: L("Готово: защита включена. Сохрани запасной ключ, если ещё не сохранил.", "Done: protection is on. Keep the backup key if you haven't yet.") };
        mfaPanel();
      };
      return;
    }
    box.innerHTML = '<div class="setrow"><span><b>' + L("Двухфакторная защита", "Two-factor protection") + '</b><span class="hint" style="display:block">' +
      L("При входе кроме пароля нужен код из приложения на телефоне. Даже если пароль украдут, без телефона в аккаунт не войти.", "Signing in needs a code from an app on your phone besides the password. Even if someone steals the password, they can't get in without your phone.") +
      '</span></span><button type="button" class="btn sm" id="mfaOn">' + L("Включить", "Turn on") + "</button></div>" + msg;
    document.getElementById("mfaOn").onclick = async (e) => {
      e.target.disabled = true;
      try { const { data: old } = await sb.auth.mfa.listFactors(); for (const x of (old && old.all) || []) if (x.status !== "verified") await sb.auth.mfa.unenroll({ factorId: x.id }).catch(() => {}); } catch {}
      const { data, error } = await sb.auth.mfa.enroll({ factorType: "totp", friendlyName: "Tieryx " + new Date().toISOString().slice(0, 10) });
      if (error || !data) { mfaSt = { step: "", msg: authErr(String((error && error.message) || error)) }; mfaPanel(); return; }
      mfaSt = { step: "add", fid: data.id, qr: data.totp.qr_code, secret: data.totp.secret, msg: "" };
      mfaPanel();
    };
  }

  function addFooter() {
    const f = document.createElement("div");
    f.className = "authfoot";
    f.innerHTML = "<span>" + esc(account.email || "") + '</span><button type="button" id="authOut">' + L("Выйти", "Sign out") + '</button>';
    const foot = document.querySelector(".foot");
    if (foot) { foot.insertAdjacentHTML("beforeend", '<span aria-hidden="true">·</span>'); f.style.cssText = "display:inline-flex;gap:8px;padding:0"; foot.appendChild(f); }
    else document.body.appendChild(f);
    document.getElementById("authOut").onclick = async () => { try { await window.SISTEMA_PUSH.disable(); } catch {} await sb.auth.signOut(); location.reload(); };
  }

  // если владелец привязал этот вход к старому профилю, перезагрузиться.
  // v28: вступление в группу сайт ловит сам (живые обновления pl/{uid}), перезагрузка не нужна
  function watchBinding() {
    const t = setInterval(async () => {
      if (document.hidden) return; // вкладка в фоне: не дёргаем базу зря
      try {
        const { data } = await sb.from("accounts").select("uid,admin").eq("auth_id", account.auth_id).maybeSingle();
        if (data && (data.uid !== account.uid || data.admin !== account.admin)) { location.reload(); return; }
      } catch {}
    }, 60000);
    setTimeout(() => clearInterval(t), 6 * 3600e3);
  }

  // ---------- панель владельца: привязка входов и импорт ----------
  // владелец: следим, какие старые профили ещё без входа (для кнопок «Это … (старый профиль)» у запросов)
  async function ownerPanel() {
    const [{ data: accs }, { data: rm }] = await Promise.all([
      sb.from("accounts").select("uid"),
      sb.from("docs").select("data").eq("path", "roster/main").maybeSingle(),
    ]);
    const roster = (rm && rm.data) || {};
    const used = new Set((accs || []).map((a) => a.uid));
    const legacy = Object.entries(roster).filter(([, u]) => typeof u === "string" && u.startsWith("u_") && !used.has(u));
    const lf = JSON.stringify(legacy);
    if (lf !== JSON.stringify(window.SISTEMA_LEGACY_FREE_RAW || null)) {
      window.SISTEMA_LEGACY_FREE_RAW = legacy;
      window.SISTEMA_LEGACY_FREE = legacy.map(([slot, u]) => ({ slot, uid: u }));
      window.dispatchEvent(new Event("sistema-legacy"));
    }
  }
  window.SISTEMA_BIND = async (fromUid, toUid) => {
    if (!account || !account.admin) return "нет прав";
    const { data, error } = await sb.from("accounts").update({ uid: toUid }).eq("uid", fromUid).select("uid");
    if (error) return error.message;
    if (!data || !data.length) return "аккаунт не найден";
    ownerPanel();
    return null;
  };
  function alertMsg(t) { const m = document.getElementById("migMsg"); if (m) m.textContent = t; }
  async function importFile(file, opts) {
    const blobsOnly = !!(opts && opts.blobsOnly);
    let pack;
    try { pack = JSON.parse(await file.text()); } catch { alertMsg("Файл не читается."); return; }
    if (!pack || !Array.isArray(pack.docs)) { alertMsg("Это не файл переноса."); return; }
    const rows = blobsOnly ? [] : pack.docs.filter((d) => d && typeof d.path === "string" && d.path.split("/").length % 2 === 0).map((d) => ({ path: d.path, coll: collOf(d.path), id: idOf(d.path), data: d.data || {} }));
    let done = 0;
    for (let i = 0; i < rows.length; i += 200) {
      const { error } = await sb.from("docs").upsert(rows.slice(i, i + 200), { onConflict: "path" });
      if (error) { alertMsg("Ошибка на записи " + i + ": " + error.message); return; }
      done += Math.min(200, rows.length - i);
      alertMsg("Записи: " + done + " из " + rows.length);
    }
    const blobs = Array.isArray(pack.blobs) ? pack.blobs : [];
    let ok = 0, lastErr = "";
    for (const b of blobs) {
      try {
        const bin = Uint8Array.from(atob(b.b64), (c) => c.charCodeAt(0));
        const { error } = await sb.storage.from("blobs").upload(b.id, new Blob([bin], { type: b.type || "image/jpeg" }), { contentType: b.type || "image/jpeg", upsert: false, cacheControl: "31536000" });
        if (!error || /exist|duplicate/i.test(String(error.message || error.error || ""))) ok++;
        else lastErr = String(error.message || error.error || error);
      } catch {}
      alertMsg("Записи: " + done + " · фото: " + ok + " из " + blobs.length);
    }
    alertMsg((blobsOnly ? "Фото в файле: " + blobs.length + ", загружено: " + ok : "Перенос завершён: записей " + done + ", фото " + ok + " из " + blobs.length) + (lastErr ? ". Ошибка: " + lastErr : "") + ". Обнови страницу.");
    return true;
  }

  // ---------- старт ----------
  sb.auth.onAuthStateChange((ev) => {
    if (ev === "PASSWORD_RECOVERY") { mode = "newpass"; showLogin(); }
    if (ev === "SIGNED_OUT" && account) location.reload();
  });
  (async () => {
    // v43: ссылка из письма устарела или уже открыта: Supabase присылает #error=...&error_code=otp_expired
    const hq = new URLSearchParams((location.hash || "").replace(/^#/, ""));
    let linkMsg = "";
    if (hq.get("error") || hq.get("error_code")) {
      const code = hq.get("error_code") || "";
      linkMsg = /expired/.test(code) || /expired|invalid/i.test(hq.get("error_description") || "") ? L("Ссылка из письма устарела или уже использована. Запроси новую.", "The link from the email has expired or was already used. Request a new one.") : L("Ссылка из письма не сработала. Запроси новую.", "The link from the email didn't work. Request a new one.");
      history.replaceState(null, "", location.pathname + location.search);
    }
    const { data } = await sb.auth.getSession();
    if (RECOVERY || mode === "newpass") { if (mode !== "newpass") { mode = "newpass"; showLogin(); } }
    else if (data && data.session) await onSession();
    else if (!document.getElementById("authOv")) showLogin(linkMsg);
  })();
})();
