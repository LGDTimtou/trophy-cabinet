// ==UserScript==
// @name         Trophy Cabinet for PSNProfiles
// @namespace    trophy-cabinet
// @version      1.0.0
// @description  Downloads a profile's full trophy data from PlayStation Network, for extra stats on PSNProfiles
// @match        https://psnprofiles.com/*
// @run-at       document-end
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addStyle
// @connect      ca.account.sony.com
// @connect      m.np.playstation.com
// @connect      us-prof.np.community.playstation.net
// @author       timtou321
// @homepageURL  https://lgdtimtou.github.io/trophy-cabinet/
// @downloadURL  https://lgdtimtou.github.io/trophy-cabinet/trophy-cabinet.user.js
// @updateURL    https://lgdtimtou.github.io/trophy-cabinet/trophy-cabinet.user.js
// ==/UserScript==

"use strict";
(() => {
  // src/pace.ts
  var LIMIT = 270;
  var WINDOW_MS = 15 * 60 * 1e3;
  var SECONDS_PER_REQUEST = 0.5;
  var recent = (times, now) => times.filter((t) => t > now - WINDOW_MS);
  function nextRequestAt(times, now) {
    const counted = recent(times, now);
    return counted.length < LIMIT ? now : counted[counted.length - LIMIT] + WINDOW_MS;
  }
  function secondsFor(requests, times, now) {
    const counted = recent(times, now);
    const over = requests - Math.max(0, LIMIT - counted.length);
    const work = requests * SECONDS_PER_REQUEST;
    if (over <= 0) return work;
    const firstWait = ((counted[0] ?? now) + WINDOW_MS - now) / 1e3;
    const windows = Math.floor((over - 1) / LIMIT);
    return Math.max(work, firstWait + windows * WINDOW_MS / 1e3 + (over - windows * LIMIT) * SECONDS_PER_REQUEST);
  }

  // src/gm.ts
  var NetworkError = class extends Error {
  };
  function request(o) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: o.method ?? "GET",
        url: o.url,
        headers: o.headers,
        data: o.data,
        anonymous: o.anonymous ?? true,
        timeout: 3e4,
        onload: (r) => resolve({ status: r.status, headers: parseHeaders(r.responseHeaders), text: r.responseText }),
        onerror: (r) => reject(failure("No answer from PlayStation Network", o.url, r)),
        ontimeout: () => reject(failure("PlayStation Network took too long to answer", o.url))
      });
    });
  }
  function failure(what, url, r) {
    const { host, pathname } = new URL(url);
    const reason = [r?.error, r?.status ? `HTTP ${r.status}` : "", r?.statusText].filter(Boolean).join(", ");
    const message = `${what} (${host}${pathname}${reason ? `: ${reason}` : ""})`;
    console.warn("[Trophy Cabinet]", message);
    return new NetworkError(message);
  }
  function parseHeaders(raw) {
    const headers = {};
    for (const line2 of raw.split(/\r?\n/)) {
      const i = line2.indexOf(":");
      if (i > 0) headers[line2.slice(0, i).trim().toLowerCase()] = line2.slice(i + 1).trim();
    }
    return headers;
  }
  var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  var requestTimes = () => GM_getValue("requests", []);
  function resumesAt() {
    return Math.max(nextRequestAt(requestTimes(), Date.now()), GM_getValue("slowDownUntil", 0));
  }
  function secondsNeeded(requests) {
    return secondsFor(requests, requestTimes(), Date.now());
  }
  function slowDown() {
    GM_setValue("slowDownUntil", Date.now() + WINDOW_MS);
  }
  async function cooldown(stop = () => false) {
    while (!stop()) {
      const wait = resumesAt() - Date.now();
      if (wait <= 0) return;
      await sleep(Math.min(wait, 500));
    }
  }
  async function throttle() {
    await cooldown();
    const now = Date.now();
    GM_setValue("requests", [...recent(requestTimes(), now), now]);
  }

  // src/auth.ts
  var TOKEN_URL = "https://ca.account.sony.com/api/authz/v3/oauth/token";
  var SSO_COOKIE_URL = "https://ca.account.sony.com/api/v1/ssocookie";
  var CLIENT_AUTH = "Basic MDk1MTUxNTktNzIzNy00MzcwLTliNDAtMzgwNmU2N2MwODkxOnVjUGprYTV0bnRCMktxc1A=";
  var SCOPE = "psn:mobile.v2.core psn:clientapp";
  var MARGIN_MS = 6e4;
  var NpssoMissing = class extends Error {
  };
  var NpssoRejected = class extends Error {
  };
  var ConnectionError = class extends Error {
  };
  var hasNpsso = () => Boolean(GM_getValue("npsso", ""));
  var npssoRejected = () => GM_getValue("npssoRejected", false);
  var signedInAs = () => GM_getValue("onlineId", "");
  function looksLikeNpsso(code) {
    return /^[A-Za-z0-9]{20,256}$/.test(code);
  }
  async function saveNpsso(code) {
    removeNpsso();
    GM_setValue("npsso", code);
    await accessToken();
  }
  function removeNpsso() {
    for (const key2 of ["npsso", "token", "npssoRejected", "onlineId"]) GM_deleteValue(key2);
  }
  function forgetOldValues() {
    for (const key2 of ["tokens", "keyRejected", "cid", "lastRequestAt"]) GM_deleteValue(key2);
  }
  async function connectBrowserAccount() {
    const reply = await send({ url: SSO_COOKIE_URL, anonymous: false });
    let npsso = "";
    try {
      npsso = reply.status === 200 ? JSON.parse(reply.text).npsso ?? "" : "";
    } catch {
    }
    if (!looksLikeNpsso(npsso)) return false;
    await saveNpsso(npsso);
    return true;
  }
  function expireAccessToken() {
    GM_deleteValue("token");
  }
  var signingIn = null;
  function accessToken() {
    const token = GM_getValue("token", null);
    if (token && token.expiresAt > Date.now() + MARGIN_MS) return Promise.resolve(token.access);
    signingIn ??= signIn().finally(() => signingIn = null);
    return signingIn;
  }
  async function signIn() {
    const npsso = GM_getValue("npsso", "");
    if (!npsso) throw new NpssoMissing("No NPSSO code saved");
    const reply = await send({
      method: "POST",
      url: TOKEN_URL,
      headers: { Authorization: CLIENT_AUTH, "Content-Type": "application/x-www-form-urlencoded" },
      data: new URLSearchParams({ grant_type: "sso_token", npsso, scope: SCOPE, token_format: "jwt" }).toString()
    });
    if (reply.status >= 400) {
      GM_setValue("npssoRejected", true);
      GM_deleteValue("token");
      throw new NpssoRejected("PlayStation Network rejected the NPSSO code: it expired or is wrong");
    }
    const t = JSON.parse(reply.text);
    GM_setValue("token", { access: t.access_token, expiresAt: Date.now() + t.expires_in * 1e3 });
    GM_deleteValue("npssoRejected");
    const onlineId = claims(t.id_token)?.online_id;
    if (onlineId) GM_setValue("onlineId", onlineId);
    return t.access_token;
  }
  function claims(jwt) {
    try {
      const part = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part), (c) => c.charCodeAt(0))));
    } catch {
      return void 0;
    }
  }
  async function send(o) {
    await throttle();
    let reply;
    try {
      reply = await request(o);
    } catch (e) {
      if (e instanceof NetworkError) throw new ConnectionError(e.message);
      throw e;
    }
    if (reply.status === 429) {
      slowDown();
      throw new ConnectionError("PlayStation Network asks to slow down (too many requests)");
    }
    if (reply.status >= 500) throw new ConnectionError(`PlayStation Network had a problem (HTTP ${reply.status})`);
    return reply;
  }

  // src/db.ts
  var opening = null;
  function db() {
    opening ??= new Promise((resolve, reject) => {
      const req = indexedDB.open("trophy-cabinet", 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore("profiles", { keyPath: "accountId" }).createIndex("nameKey", "nameKey");
        d.createObjectStore("games", { keyPath: ["accountId", "npId"] }).createIndex("accountId", "accountId");
        d.createObjectStore("lists", { keyPath: "npId" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return opening;
  }
  function done(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function store(name, mode = "readonly") {
    return (await db()).transaction(name, mode).objectStore(name);
  }
  async function profileByName(onlineId) {
    return done((await store("profiles")).index("nameKey").get(onlineId.toLowerCase()));
  }
  async function profile(accountId) {
    return done((await store("profiles")).get(accountId));
  }
  async function scannedProfiles() {
    return (await done((await store("profiles")).getAll())).filter((p) => p.scannedAt);
  }
  async function putProfile(p) {
    await done((await store("profiles", "readwrite")).put(p));
  }
  async function games(accountId) {
    return done((await store("games")).index("accountId").getAll(accountId));
  }
  async function putGame(g) {
    await done((await store("games", "readwrite")).put(g));
  }
  async function deleteGame(accountId, npId) {
    await done((await store("games", "readwrite")).delete([accountId, npId]));
  }
  async function trophyList(npId) {
    return done((await store("lists")).get(npId));
  }
  async function saveDownload(game, list) {
    const tx = (await db()).transaction(list ? ["games", "lists"] : ["games"], "readwrite");
    tx.objectStore("games").put(game);
    if (list) tx.objectStore("lists").put(list);
    await new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }

  // src/plan.ts
  var NONE = { platinum: 0, gold: 0, silver: 0, bronze: 0 };
  function platformOf(t) {
    return (t.trophyTitlePlatform ?? "").split(",").filter(Boolean).sort()[0] ?? "";
  }
  function mergeTitle(existing, t, accountId, position) {
    return {
      ...existing,
      accountId,
      npId: t.npCommunicationId,
      service: t.npServiceName,
      name: t.trophyTitleName ?? "",
      icon: t.trophyTitleIconUrl ?? "",
      platform: platformOf(t),
      hidden: Boolean(t.hiddenFlag),
      position,
      defined: t.definedTrophies ?? NONE,
      earned: t.earnedTrophies ?? NONE,
      progress: t.progress ?? 0
    };
  }
  function needsDownload(game, t) {
    return !game.fetchedAt || game.lastUpdated !== t.lastUpdatedDateTime || (game.version ?? "") !== (t.trophySetVersion ?? "");
  }
  function toEarned(p) {
    const earned = Boolean(p.earned);
    return {
      id: p.trophyId,
      grade: p.trophyType,
      earned,
      earnedAt: earned ? p.earnedDateTime : void 0,
      rate: p.trophyEarnedRate != null ? Number(p.trophyEarnedRate) : void 0,
      rare: p.trophyRare
    };
  }
  function toList(npId, version, defs) {
    return {
      npId,
      version,
      trophies: defs.map((d) => ({
        id: d.trophyId,
        group: d.trophyGroupId ?? "default",
        name: d.trophyName ?? "",
        detail: d.trophyDetail ?? "",
        grade: d.trophyType,
        icon: d.trophyIconUrl ?? "",
        hidden: Boolean(d.trophyHidden)
      }))
    };
  }
  function linesUp(progress3, list) {
    const ids = new Set(list.trophies.map((t) => t.id));
    return progress3.length === ids.size && progress3.every((p) => ids.has(p.trophyId));
  }

  // src/psn.ts
  var TROPHY = "https://m.np.playstation.com/api/trophy/v1";
  var LEGACY_PROFILE = "https://us-prof.np.community.playstation.net/userProfile/v1/users";
  var TITLES_PER_PAGE = 800;
  var TROPHIES_PER_PAGE = 800;
  var Refused = class extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
    status;
  };
  var Private = class extends Error {
  };
  async function get(url, params = {}) {
    const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
    for (let attempt = 0; ; attempt++) {
      const token = await accessToken();
      const reply = await send({ url: `${url}?${query}`, headers: { Authorization: `Bearer ${token}` } });
      if (reply.status === 401 && attempt === 0) {
        expireAccessToken();
        continue;
      }
      if (reply.status === 403) throw new Private("This profile hides its trophies");
      if (reply.status >= 400) throw new Refused(reply.status, errorMessage(reply.text, reply.status));
      return JSON.parse(reply.text);
    }
  }
  function errorMessage(text, status) {
    try {
      return JSON.parse(text)?.error?.message || `HTTP ${status}`;
    } catch {
      return `HTTP ${status}`;
    }
  }
  async function paged(url, key2, params, limit) {
    const items = [];
    let offset = 0;
    do {
      const page2 = await get(url, { ...params, limit, offset });
      items.push(...page2[key2] ?? []);
      offset = page2.nextOffset ?? 0;
    } while (offset);
    return items;
  }
  async function findAccount(onlineId) {
    try {
      const data = await get(
        `${LEGACY_PROFILE}/${encodeURIComponent(onlineId)}/profile2`,
        { fields: "accountId" }
      );
      if (data.profile?.accountId) return data.profile.accountId;
    } catch (e) {
      if (!(e instanceof Refused && e.status === 404)) throw e;
    }
    throw new Refused(404, `PlayStation Network has no player named ${onlineId}`);
  }
  function trophyTitles(accountId) {
    return paged(`${TROPHY}/users/${accountId}/trophyTitles`, "trophyTitles", {}, TITLES_PER_PAGE);
  }
  function trophyList2(npId, service) {
    return paged(
      `${TROPHY}/npCommunicationIds/${npId}/trophyGroups/all/trophies`,
      "trophies",
      { npServiceName: service },
      TROPHIES_PER_PAGE
    );
  }
  function progress(accountId, npId, service) {
    return paged(
      `${TROPHY}/users/${accountId}/npCommunicationIds/${npId}/trophyGroups/all/trophies`,
      "trophies",
      { npServiceName: service },
      TROPHIES_PER_PAGE
    );
  }

  // src/scanner.ts
  var LOCK = "trophy-cabinet-scan";
  var LOCK_WAIT_MS = 3e3;
  var REFUSED_IN_A_ROW = 5;
  var Busy = class extends Error {
  };
  async function scanning() {
    const { held = [] } = await navigator.locks.query();
    return held.some((l) => l.name === LOCK);
  }
  function scanningName() {
    return GM_getValue("scanning", "");
  }
  async function scanEnded() {
    await navigator.locks.request(LOCK, { mode: "shared" }, () => {
    });
  }
  var INTERRUPTED = "trophy-cabinet-scan";
  function interruptedScan() {
    return JSON.parse(sessionStorage.getItem(INTERRUPTED) ?? "null");
  }
  function forgetInterrupted() {
    sessionStorage.removeItem(INTERRUPTED);
  }
  var leaving = false;
  addEventListener("pagehide", () => {
    leaving = true;
  });
  addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    leaving = false;
    if (interruptedScan()) location.reload();
  });
  async function runScan(p, ctl) {
    let started = false;
    try {
      await navigator.locks.request(LOCK, { signal: AbortSignal.timeout(LOCK_WAIT_MS) }, async () => {
        started = true;
        GM_setValue("scanning", p.onlineId);
        sessionStorage.setItem(INTERRUPTED, JSON.stringify({ accountId: p.accountId, snapshot: ctl.snapshot }));
        await scan(p, ctl);
      });
    } catch (e) {
      throw started ? e : new Busy("Another PSNProfiles tab is scanning");
    } finally {
      if (!leaving) forgetInterrupted();
    }
  }
  async function scan(p, ctl) {
    const job = p.job ? { ...p.job, state: "running", error: void 0, failed: [] } : { startedAt: Date.now(), state: "running", total: 0, done: 0, failed: [] };
    p.job = job;
    const save = async () => {
      await putProfile(p);
      ctl.onChange(p);
    };
    const pause = async () => {
      Object.assign(job, { state: "paused", current: void 0 });
      await save();
    };
    await save();
    try {
      await cooldown(ctl.pauseRequested);
      if (ctl.pauseRequested()) return await pause();
      const titles = await trophyTitles(p.accountId);
      const stored2 = new Map((await games(p.accountId)).map((g) => [g.npId, g]));
      const todo = [];
      let doneInThisScan = 0;
      for (const [position, title] of titles.entries()) {
        const game = mergeTitle(stored2.get(title.npCommunicationId), title, p.accountId, position);
        await putGame(game);
        if (needsDownload(game, title)) todo.push({ game, title });
        else if ((game.fetchedAt ?? 0) >= job.startedAt) doneInThisScan++;
        stored2.delete(title.npCommunicationId);
      }
      for (const npId of stored2.keys()) await deleteGame(p.accountId, npId);
      Object.assign(p, { games: titles.length, hidden: false });
      Object.assign(job, { done: doneInThisScan, total: doneInThisScan + todo.length });
      await save();
      let refused = 0;
      for (const { game, title } of todo) {
        await cooldown(ctl.pauseRequested);
        if (ctl.pauseRequested()) return await pause();
        job.current = game.name;
        await save();
        try {
          await download(p.accountId, game, title);
          refused = 0;
        } catch (e) {
          if (leaving || !(e instanceof Refused || e instanceof Private)) throw e;
          if (e instanceof Refused && e.status === 401 || ++refused === REFUSED_IN_A_ROW) {
            throw new ConnectionError("PlayStation Network refuses the requests right now. Try again later.");
          }
          job.failed.push({ name: game.name, error: e.message });
        }
        job.done++;
      }
      Object.assign(p, { job: void 0, scannedAt: Date.now(), snapshot: ctl.snapshot, skipped: job.failed });
      await save();
    } catch (e) {
      if (leaving) return;
      if (e instanceof Private) {
        Object.assign(p, { job: void 0, hidden: true });
        return await save();
      }
      const expected = e instanceof ConnectionError || e instanceof NpssoRejected || e instanceof NpssoMissing;
      if (!expected) console.error("Trophy Cabinet scan stopped", e);
      Object.assign(job, { state: "paused", current: void 0, error: e instanceof Error ? e.message : String(e) });
      await save();
    }
  }
  async function download(accountId, game, title) {
    const version = title.trophySetVersion ?? "";
    const progress3 = await progress(accountId, game.npId, game.service);
    let list;
    if (!progress3.every((t) => t.trophyType)) {
      const stored2 = version ? await trophyList(game.npId) : void 0;
      if (stored2?.version !== version || !linesUp(progress3, stored2)) {
        list = toList(game.npId, version, await trophyList2(game.npId, game.service));
      }
    }
    await saveDownload({
      ...game,
      trophies: progress3.map(toEarned),
      lastUpdated: title.lastUpdatedDateTime,
      version,
      fetchedAt: Date.now()
    }, list);
  }

  // src/continue.ts
  var channel = new BroadcastChannel("trophy-cabinet");
  async function continueScan(onChange = () => {
  }) {
    const interrupted = interruptedScan();
    if (!interrupted) return;
    const profile2 = await profile(interrupted.accountId);
    if (!profile2?.job || !hasNpsso() || npssoRejected()) return forgetInterrupted();
    let pause = false;
    const onMessage = ({ data }) => {
      if (data.type === "pause" && data.accountId === profile2.accountId) pause = true;
    };
    channel.addEventListener("message", onMessage);
    try {
      await runScan(profile2, {
        snapshot: interrupted.snapshot,
        pauseRequested: () => pause,
        onChange: (p) => {
          channel.postMessage({ type: "changed", accountId: p.accountId });
          onChange();
        }
      });
    } catch (e) {
      if (!(e instanceof Busy)) throw e;
    } finally {
      channel.removeEventListener("message", onMessage);
      onChange();
    }
  }

  // src/gamepages.ts
  var DAY = 24 * 3600 * 1e3;
  var key = (onlineId) => `trophy-cabinet-game-pages-${onlineId.toLowerCase()}`;
  function stored(onlineId) {
    try {
      return JSON.parse(localStorage.getItem(key(onlineId)) ?? "[]");
    } catch {
      return [];
    }
  }
  var remembering = false;
  function rememberGamePages(onlineId) {
    const tables = document.querySelectorAll("#gamesTable, #search-results");
    if (remembering || !tables.length) return;
    remembering = true;
    const rows = new Map(stored(onlineId).map((r) => [r.slug, r]));
    const read = () => {
      for (const table of tables) {
        for (const tr of table.querySelectorAll("tr")) {
          const row = readRow(tr);
          if (row) rows.set(row.slug, row);
        }
      }
      try {
        localStorage.setItem(key(onlineId), JSON.stringify([...rows.values()]));
      } catch {
      }
    };
    read();
    let timer = 0;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(read, 300);
    });
    for (const table of tables) observer.observe(table, { childList: true, subtree: true });
  }
  var BETWEEN_MS = 2e3;
  var LOAD_TIMEOUT_MS = 2e4;
  var RETRY_MS = 24 * 3600 * 1e3;
  var allKey = (onlineId) => `${key(onlineId)}-all`;
  var FAILED = "trophy-cabinet-game-pages-failed";
  var loading = false;
  async function loadAllGames(onlineId) {
    const list = unsafeWindow;
    if (loading || location.search || !list.loadMoreGames || !document.getElementById("gamesTable")) return;
    loading = true;
    try {
      if (localStorage.getItem(allKey(onlineId)) || Date.now() - Number(localStorage.getItem(FAILED) ?? 0) < RETRY_MS) return;
      while (list.nextPage) {
        list.loadMoreGames();
        list.nextPage = 0;
        const until = Date.now() + LOAD_TIMEOUT_MS;
        do {
          await sleep2(BETWEEN_MS);
          if (Date.now() > until) return localStorage.setItem(FAILED, String(Date.now()));
        } while (document.getElementById("table-loading"));
      }
      if (!document.getElementById("table-loading")) localStorage.setItem(allKey(onlineId), "1");
    } catch {
    } finally {
      loading = false;
    }
  }
  var sleep2 = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function readRow(tr) {
    const link = tr.querySelector('a.title[href*="/trophies/"]');
    const slug = link?.getAttribute("href")?.match(/\/trophies\/(\d+-[^/?#]+)/)?.[1];
    if (!link || !slug) return null;
    const [counts, date3] = [...tr.querySelectorAll(".small-info")].map((el) => el.textContent ?? "");
    return {
      slug,
      name: link.textContent.trim(),
      platforms: [...tr.querySelectorAll(".platform")].map((el) => el.textContent.trim()),
      total: Number(counts?.replace(/,/g, "").match(/(\d+)\s+Troph/)?.[1] ?? 0),
      last: readDay(date3)
    };
  }
  function readDay(text = "") {
    const [, day, month, year] = text.match(/(\d+)\s*(?:st|nd|rd|th)\s+([A-Z][a-z]+)\s+(\d{4})/) ?? [];
    const at = Date.parse(`${day} ${month} ${year} UTC`);
    return Number.isNaN(at) ? void 0 : at;
  }
  function gameLinks(onlineId, spans2) {
    const slugs = new Map([...matchGames(spans2, stored(onlineId))].map(([s, slug]) => [s.npId, slug]));
    return ({ npId, name }) => {
      const slug = slugs.get(npId);
      const player = encodeURIComponent(onlineId);
      return slug ? `/trophies/${slug}/${player}` : `/${player}?search=${encodeURIComponent(plain(name))}`;
    };
  }
  function gameName(onlineId) {
    const names = new Map(stored(onlineId).map((r) => [r.slug, r.name]));
    return (slug) => names.get(slug) ?? slug.replace(/^\d+-/, "").split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  }
  var plain = (name) => name.replace(/[™®©]/g, "").replace(/\s+(trophies|trophy set)$/i, "").trim();
  var simple = (name) => plain(name).normalize("NFKD").toLowerCase().replace(/&/g, "and").replace(/[^\p{L}\p{N}]/gu, "");
  var platform = (name) => name.toUpperCase().replace(/[^A-Z0-9]/g, "").replace("PSVITA", "VITA");
  function matchGames(spans2, rows) {
    const found = /* @__PURE__ */ new Map();
    const left = new Set(rows);
    const names = new Map([...spans2, ...rows].map((x) => [x, simple(x.name)]));
    const spanPlatform = new Map(spans2.map((s) => [s, platform(s.platform)]));
    const rowPlatforms = new Map(rows.map((r) => [r, r.platforms.map(platform)]));
    const same = {
      name: (s, r) => names.get(s) === names.get(r),
      platform: (s, r) => rowPlatforms.get(r).includes(spanPlatform.get(s)),
      total: (s, r) => s.total === r.total,
      // PSNProfiles' day can be in another time zone.
      last: (s, r) => r.last != null && Math.abs(s.days.at(-1) - r.last) <= DAY
    };
    const passes = [
      ["name", "platform", "total", "last"],
      ["name", "platform", "last"],
      ["name", "platform", "total"],
      ["name", "platform"],
      ["platform", "total", "last"],
      ["name"]
    ];
    for (const pass of passes) {
      const fits = (s, r) => pass.every((rule) => same[rule](s, r));
      const open = spans2.filter((s) => !found.has(s));
      const pairs = open.flatMap((s) => {
        const matches = [...left].filter((r) => fits(s, r));
        return matches.length === 1 && open.filter((o) => fits(o, matches[0])).length === 1 ? [[s, matches[0]]] : [];
      });
      for (const [s, r] of pairs) {
        found.set(s, r.slug);
        left.delete(r);
      }
    }
    return found;
  }

  // src/page.ts
  var number = (text) => Number((text ?? "").replace(/[^\d]/g, "")) || 0;
  function readProfilePage(doc = document) {
    const onlineId = doc.querySelector("#user-bar .username")?.textContent?.trim();
    const sidebar = doc.querySelector("div.sidebar");
    const path = location.pathname.split("/").filter(Boolean);
    if (!onlineId || !sidebar || path.length !== 1 || path[0].toLowerCase() !== onlineId.toLowerCase()) return null;
    const stat = (label) => [...doc.querySelectorAll(".stats .stat")].find((s) => s.querySelector("span")?.textContent?.trim() === label);
    const gamesPlayed = number(stat("Games Played")?.firstChild?.textContent);
    const counts = ["total", "platinum", "gold", "silver", "bronze"].map((grade) => number(doc.querySelector(`#user-bar li.${grade}`)?.textContent));
    return { onlineId, snapshot: [...counts, gamesPlayed].join(","), gamesPlayed, sidebar };
  }
  function insertBox(sidebar, nodes) {
    const psnpTitle = [...sidebar.querySelectorAll(":scope > .title")].find(
      (t) => t.querySelector("h3")?.textContent?.trim() === "Scanned Games"
    );
    const psnpBox = psnpTitle?.nextElementSibling;
    if (psnpBox) psnpBox.after(...nodes);
    else sidebar.prepend(...nodes);
  }

  // src/box.ts
  var NEXT_PAGE_MS = 5e3;
  var esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  var plural = (n, word) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
  function ago(time) {
    const minutes = Math.round((Date.now() - time) / 6e4);
    const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
    if (minutes < 60) return minutes < 1 ? "just now" : rtf.format(-minutes, "minute");
    if (minutes < 60 * 24) return rtf.format(-Math.round(minutes / 60), "hour");
    return rtf.format(-Math.round(minutes / 60 / 24), "day");
  }
  function duration(games2) {
    const minutes = Math.max(1, Math.round(secondsNeeded(games2) / 60));
    return minutes < 90 ? plural(minutes, "minute") : `${Math.round(minutes / 60)} hours`;
  }
  function countdown() {
    const seconds = Math.floor((resumesAt() - Date.now()) / 1e3);
    return seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "";
  }
  var ScanBox = class {
    // signing in
    constructor(page2) {
      this.page = page2;
      this.title.className = "title flex v-align";
      this.box.className = "box tc-box";
      this.box.addEventListener("click", (e) => this.onClick(e));
      this.title.addEventListener("click", (e) => this.onClick(e));
      channel.addEventListener("message", (e) => this.onMessage(e.data));
      insertBox(page2.sidebar, [this.title, this.box]);
      let counting = false;
      setInterval(() => {
        const wasCounting = counting;
        counting = (this.running || this.profile?.job?.state === "running") && countdown() !== "";
        if (counting || wasCounting) this.render();
      }, 1e3);
    }
    page;
    title = document.createElement("div");
    box = document.createElement("div");
    profile;
    running = false;
    // this tab is scanning
    otherTab = false;
    // a scan is running outside this box: in another tab, or of another player
    watching = false;
    titleHtml = "";
    pauseRequested = false;
    settings = false;
    error = "";
    busy = false;
    /**
     * Load what's stored for this player; continue the scan this tab was running, or update automatically
     * when PSNProfiles shows new trophies.
     */
    async init() {
      this.profile = await profileByName(this.page.onlineId);
      if (this.profile?.scannedAt) this.loadGamePages();
      const interrupted = interruptedScan();
      if (interrupted && this.profile?.job && interrupted.accountId === this.profile.accountId) return this.start(true);
      if (interrupted) {
        this.otherTab = true;
        this.render();
        await continueScan(() => void this.refresh());
        return this.refresh();
      }
      await this.refresh();
      const p = this.profile;
      const changed = p?.scannedAt && p.snapshot !== this.page.snapshot;
      if (changed && !p.job && !this.otherTab && hasNpsso() && !npssoRejected()) void this.start(false);
    }
    /** Remember the addresses of the player's games, for the links on their Stats page. */
    loadGamePages() {
      rememberGamePages(this.page.onlineId);
      void loadAllGames(this.page.onlineId);
    }
    /** Show the stored state, and whether a scan is running elsewhere; keeps an eye on that scan. */
    async refresh() {
      const profile2 = this.profile ? await profile(this.profile.accountId) : await profileByName(this.page.onlineId);
      const elsewhere = await scanning();
      if (this.running) return;
      this.profile = profile2;
      this.otherTab = elsewhere;
      if (profile2?.job?.state === "running" && !elsewhere) {
        profile2.job.state = "paused";
        profile2.job.current = void 0;
        await putProfile(profile2);
      }
      this.render();
      if (elsewhere) void this.watch();
    }
    /** Refresh once the scan elsewhere ends, also when its tab is just closed and can't tell. */
    async watch() {
      if (this.watching) return;
      this.watching = true;
      await scanEnded();
      await sleep(NEXT_PAGE_MS);
      this.watching = false;
      await this.refresh();
    }
    /** Start a scan, or with resume, continue the paused one. */
    async start(resume) {
      if (!hasNpsso() || npssoRejected()) {
        this.settings = true;
        return this.render();
      }
      this.loadGamePages();
      this.running = true;
      this.pauseRequested = false;
      this.error = "";
      this.render();
      try {
        if (!this.profile) {
          await cooldown(() => this.pauseRequested);
          if (this.pauseRequested) return;
          const accountId = await findAccount(this.page.onlineId);
          const { onlineId } = this.page;
          this.profile = { ...await profile(accountId), accountId, onlineId, nameKey: onlineId.toLowerCase() };
          await putProfile(this.profile);
        }
        if (!resume) this.profile.job = void 0;
        await runScan(this.profile, {
          snapshot: this.page.snapshot,
          pauseRequested: () => this.pauseRequested,
          onChange: (p) => {
            this.profile = p;
            this.render();
            channel.postMessage({ type: "changed", accountId: p.accountId });
          }
        });
      } catch (e) {
        if (e instanceof Busy) {
          this.otherTab = true;
          void this.watch();
        } else this.error = e instanceof Error ? e.message : String(e);
      } finally {
        this.running = false;
        this.pauseRequested = false;
        this.render();
      }
    }
    async onMessage(m) {
      if (m.type === "pause" && this.running && m.accountId === this.profile?.accountId) {
        this.pauseRequested = true;
        return this.render();
      }
      if (m.type === "changed" && !this.running) await this.refresh();
    }
    onClick(e) {
      const action = e.target.closest("[data-action]")?.dataset.action;
      if (!action) return;
      e.preventDefault();
      if (action === "update") void this.start(false);
      if (action === "resume") void this.start(true);
      if (action === "pause") {
        if (this.running) this.pauseRequested = true;
        else if (this.profile) channel.postMessage({ type: "pause", accountId: this.profile.accountId });
      }
      if (action === "settings") this.settings = !this.settings;
      if (action === "remove-npsso") removeNpsso();
      if (action === "connect") void this.connect();
      this.render();
    }
    /** Sign in with the browser's playstation.com account, and show how it went. */
    async connect() {
      this.error = "";
      this.busy = true;
      this.render();
      try {
        if (await connectBrowserAccount()) this.settings = false;
        else this.error = "This browser is not signed in on playstation.com. Sign in there first, then try again.";
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e);
      } finally {
        this.busy = false;
        this.render();
      }
    }
    render() {
      const accountOpen = this.settings || !hasNpsso() || npssoRejected();
      const buttons = [
        accountOpen ? "" : this.scanButton(),
        hasNpsso() && accountOpen ? '<a href="#" data-action="remove-npsso">Sign Out</a>' : "",
        hasNpsso() && !npssoRejected() ? `<a href="#" data-action="settings">${this.settings ? "Close" : "PSN Account"}</a>` : ""
      ].join("");
      this.renderTitle(`<div class="grow"><h3>Full Scan${accountOpen ? "" : this.timeLeft()}</h3></div><div class="no-shrink tc-buttons">${buttons}</div>`);
      const error = this.error ? `<div class="tc-error">${esc(this.error)}</div>` : "";
      this.box.innerHTML = (accountOpen ? this.accountForm() : this.status()) + error;
    }
    /** Only when it changed: a tooltip stays open when its button is replaced under the mouse. */
    renderTitle(html) {
      if (html === this.titleHtml) return;
      this.titleHtml = html;
      this.title.innerHTML = html;
      const $ = unsafeWindow.jQuery;
      if (!$?.fn.tipTip) return;
      $("#tiptip_holder").hide();
      $(this.title.querySelectorAll(".tc-blocked")).tipTip({ delay: 100, defaultPosition: "top" });
    }
    /** The estimated time left, after the title while scanning. */
    timeLeft() {
      const job = this.profile?.job;
      if (!job || !(this.running || job.state === "running") || job.total <= job.done) return "";
      return `<span class="tc-left">${duration(job.total - job.done)} left</span>`;
    }
    /** Pause, Resume or Scan, in the title bar; greyed out when it can't be used, with the reason on hover. */
    scanButton() {
      const job = this.profile?.job;
      if (this.running || job?.state === "running") return this.pauseRequested ? "" : '<a href="#" data-action="pause">Pause</a>';
      const label = job ? "Resume" : "Scan";
      const blocked = this.blocked();
      return blocked ? `<a class="tc-blocked" title="${esc(blocked)}">${label}</a>` : `<a href="#" data-action="${job ? "resume" : "update"}">${label}</a>`;
    }
    /** Why this player can't be scanned now, or nothing when they can. */
    blocked() {
      const p = this.profile;
      if (this.otherTab) return `${scanningName() || "Another player"} is being scanned right now.`;
      if (p?.scannedAt && !p.job && !p.skipped?.length && p.snapshot === this.page.snapshot) {
        return "No new trophies since the last scan.";
      }
      return "";
    }
    accountForm() {
      if (hasNpsso() && !npssoRejected()) {
        const name = signedInAs();
        return `<div>Signed in${name ? ` as <b>${esc(name)}</b>` : " to PlayStation Network"}.</div>`;
      }
      const site = '<a href="https://www.playstation.com" target="_blank" rel="noopener">playstation.com</a>';
      const intro = npssoRejected() ? `Your PlayStation sign-in expired. Sign in again on ${site}, then:` : `Sign in on ${site}, then:`;
      return `
      <p>${intro}</p>
      <div class="tc-actions">
        <a href="#" class="button small blue${this.busy ? " tc-disabled" : ""}" data-action="connect">${this.busy ? "Signing in…" : "Use that account"}</a>
      </div>`;
    }
    status() {
      const p = this.profile;
      const job = p?.job;
      if (this.running || job?.state === "running") return this.progress(job);
      if (job) {
        const where = job.total ? ` at <b>${job.done}</b> of <b>${plural(job.total, "game")}</b>` : "";
        const why = job.error ? `<div class="tc-error">${esc(job.error)}</div>` : "";
        return `<p>${p?.scannedAt ? "Update" : "Scan"} paused${where}.</p>${why}${this.progressBar(job)}`;
      }
      if (p?.hidden) return `<p>${esc(p.onlineId)} hides their trophies on PlayStation Network.</p>`;
      if (!p?.scannedAt) {
        const games2 = this.page.gamesPlayed;
        const estimate = games2 ? `<div class="small-info">${plural(games2, "game")}: about ${duration(games2)}. Keep this tab on PSNProfiles.</div>` : "";
        return `<p>Download every trophy of ${esc(this.page.onlineId)} from PlayStation Network for more stats.</p>
        ${estimate}`;
      }
      const skipped = p.skipped?.length ? `, <span title="${esc(p.skipped.map((s) => `${s.name}: ${s.error}`).join("\n"))}" class="tc-skipped">${plural(p.skipped.length, "game")} skipped</span>` : "";
      return `<div><b>${plural(p.games ?? 0, "game")}</b> scanned ${ago(p.scannedAt)}${skipped}.</div>`;
    }
    progress(job) {
      const left = countdown();
      const what = left && !this.pauseRequested ? "Cooldown" : this.profile?.scannedAt ? "Updating" : "Scanning";
      const current = this.pauseRequested ? "pausing after this game…" : left ? `<b class="tc-countdown">${left}</b>` : job?.current ? `<b>${esc(job.current)}</b>` : "loading the game list…";
      return `<div class="ellipsis"><span>${what}: ${current}</span></div>
      ${this.progressBar(job)}`;
    }
    progressBar(job) {
      if (!job?.total) return "";
      const pct2 = Math.floor(job.done / job.total * 100);
      return `<div class="progress-bar tc-progress"><span>${job.done} / ${job.total}</span><div style="width: ${pct2}%;"></div></div>`;
    }
  };
  var STYLES = `
.tc-countdown { font-size: 16px; font-variant-numeric: tabular-nums; }
.tc-left { margin-left: 8px; font-size: 12px; font-weight: normal; text-transform: none; }
.tc-buttons { display: flex; }
.tc-box { margin-bottom: 10px; padding: 8px 10px; }
.tc-box p { margin: 0 0 6px; }
.tc-box .tc-actions { display: flex; gap: 6px; margin-top: 8px; }
.tc-buttons .tc-blocked { opacity: .5; cursor: not-allowed; }
.tc-box .tc-disabled { opacity: .5; pointer-events: none; }
.tc-box .tc-progress { width: 100%; margin: 6px 0 4px; }
.tc-box .tc-error { color: #c0392b; margin: 4px 0; }
.tc-box .tc-skipped { border-bottom: 1px dotted; cursor: help; }
`;

  // src/advisor.ts
  function advisorPlayer() {
    const path = location.pathname.split("/").filter(Boolean);
    const advisor2 = path.length === 2 && path[1] === "log" && new URLSearchParams(location.search).get("earned") === "unearned";
    return advisor2 ? decodeURIComponent(path[0]) : null;
  }
  function improveAdvisor(onlineId) {
    GM_addStyle(".tc-game { margin-top: 3px; }");
    const name = gameName(onlineId);
    const add = () => {
      for (const trophy of document.querySelectorAll('table.zebra a[href*="/trophy/"]')) {
        const slug = trophy.getAttribute("href").match(/\/trophy\/(\d+-[^/?#]+)/)?.[1];
        const cell = trophy.closest("td");
        if (!slug || !cell || !trophy.textContent.trim() || cell.querySelector(".tc-game")) continue;
        const line2 = document.createElement("div");
        line2.className = "small-info tc-game";
        line2.innerHTML = `<a href="/trophies/${esc(slug)}/${encodeURIComponent(onlineId)}">${esc(name(slug))}</a>`;
        cell.append(line2);
      }
    };
    add();
    const content = document.getElementById("content");
    if (content) new MutationObserver(add).observe(content, { childList: true, subtree: true });
  }

  // src/progression.ts
  var POINTS = { bronze: 15, silver: 30, gold: 90, platinum: 0 };
  var DAY2 = 24 * 3600 * 1e3;
  function onProfile(games2, lists) {
    return games2.flatMap((game) => {
      const list = lists.get(game.npId);
      if (game.hidden || !game.fetchedAt || !game.trophies?.length) return [];
      const grades = new Map(list?.trophies.map((t) => [t.id, t.grade]));
      const trophies = game.trophies.flatMap((t) => {
        const grade = t.grade ?? grades.get(t.id);
        return grade ? [{ ...t, grade, at: t.earnedAt ? Date.parse(t.earnedAt) : void 0 }] : [];
      });
      const dates = trophies.flatMap((t) => t.earned && t.at ? [t.at] : []);
      const added = dates.length ? Math.min(...dates) : game.lastUpdated ? Date.parse(game.lastUpdated) : NaN;
      if (Number.isNaN(added)) return [];
      return [{ game, added, trophies: trophies.map((t) => ({ ...t, at: t.at ?? added })) }];
    });
  }
  function progression(games2, lists, now = Date.now()) {
    const events = [];
    for (const [index, { added, trophies: trophies2 }] of onProfile(games2, lists).entries()) {
      events.push({ at: added, kind: "game", points: trophies2.reduce((sum, t) => sum + POINTS[t.grade], 0) });
      for (const t of trophies2) {
        if (t.earned) events.push({ at: t.at, kind: "trophy", game: index, grade: t.grade, total: trophies2.length, rate: t.rate });
      }
    }
    events.sort((a, b) => a.at - b.at || (a.kind === "game" ? -1 : 0) - (b.kind === "game" ? -1 : 0));
    const result = {
      start: 0,
      completion: [],
      games: [],
      platinums: [],
      complete: [],
      rarity: [],
      trophies: [],
      earned: { platinum: [], gold: [], silver: [], bronze: [] }
    };
    if (!events.length) return result;
    const earnedPerGame = /* @__PURE__ */ new Map();
    let available = 0, earned = 0, gameCount = 0, platinums = 0, complete = 0, trophies = 0, rated = 0, rates = 0;
    const first = new Date(events[0].at);
    const day = new Date(first.getFullYear(), first.getMonth(), first.getDate());
    result.start = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
    let i = 0;
    const startOf = (n) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + n).getTime();
    for (let n = 0; startOf(n) <= now; n++) {
      const end = startOf(n + 1);
      for (const counts of Object.values(result.earned)) counts.push(0);
      for (; i < events.length && events[i].at < end; i++) {
        const e = events[i];
        if (e.kind === "game") {
          available += e.points;
          gameCount++;
        } else {
          earned += POINTS[e.grade];
          trophies++;
          if (e.rate != null) {
            rated++;
            rates += e.rate;
          }
          result.earned[e.grade][result.earned[e.grade].length - 1]++;
          platinums += Number(e.grade === "platinum");
          const count = (earnedPerGame.get(e.game) ?? 0) + 1;
          earnedPerGame.set(e.game, count);
          complete += Number(count === e.total);
        }
      }
      result.completion.push(available ? Math.round(1e4 * earned / available) / 100 : 0);
      result.games.push(gameCount);
      result.platinums.push(platinums);
      result.complete.push(complete);
      result.rarity.push(rated ? Math.round(100 * rates / rated) / 100 : null);
      result.trophies.push(trophies);
    }
    return result;
  }
  function intervalFor(min, max) {
    const days = Math.round((max - min) / DAY2) + 1;
    return days <= 62 ? "day" : days <= 731 ? "week" : "month";
  }
  function periodOf(day, interval) {
    if (interval === "day") return day;
    const d = new Date(day);
    if (interval === "year") return Date.UTC(d.getUTCFullYear(), 0, 1);
    if (interval === "week") return day - (d.getUTCDay() + 6) % 7 * DAY2;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  }
  function middleOf(start, interval) {
    if (interval === "day") return start;
    if (interval === "week") return start + 3 * DAY2;
    return (start + periodEnd(start, interval)) / 2;
  }
  function columns(p, min = p.start, max = p.start + (p.games.length - 1) * DAY2, interval = intervalFor(min, max)) {
    const data = { platinum: [], gold: [], silver: [], bronze: [] };
    const first = Math.max(0, Math.ceil((min - p.start) / DAY2));
    const last = Math.min(p.games.length - 1, Math.floor((max - p.start) / DAY2));
    for (let i = first; i <= last; i++) {
      const period = periodOf(p.start + i * DAY2, interval);
      for (const grade of Object.keys(data)) {
        const series = data[grade];
        if (series.at(-1)?.[0] !== period) series.push([period, 0]);
        series.at(-1)[1] += p.earned[grade][i];
      }
    }
    return { interval, data };
  }
  function periodEnd(start, interval) {
    if (interval === "day") return start;
    if (interval === "week") return start + 6 * DAY2;
    const d = new Date(start);
    if (interval === "year") return Date.UTC(d.getUTCFullYear(), 11, 31);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0);
  }
  function gamesBetween(games2, lists, min, max) {
    const dayOf3 = (at) => {
      const d = new Date(at);
      return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    };
    return onProfile(games2, lists).flatMap(({ game, trophies }) => {
      const inPeriod = trophies.filter((t) => t.earned && dayOf3(t.at) >= min && dayOf3(t.at) <= max);
      if (!inPeriod.length) return [];
      const earned = { platinum: 0, gold: 0, silver: 0, bronze: 0 };
      for (const t of inPeriod) earned[t.grade]++;
      const times = inPeriod.map((t) => t.at);
      const start = Math.min(...times);
      const completed = trophies.every((t) => t.earned && dayOf3(t.at) <= max);
      return [{ start, item: { game, earned, total: inPeriod.length, completed, first: dayOf3(start), last: dayOf3(Math.max(...times)) } }];
    }).sort((a, b) => a.start - b.start).map(({ item }) => item);
  }
  function totalsAt(p, day) {
    if (day < 0 || !p.games.length) return { games: 0, platinums: 0, complete: 0, trophies: 0, completion: 0 };
    const i = Math.min(day, p.games.length - 1);
    return { games: p.games[i], platinums: p.platinums[i], complete: p.complete[i], trophies: p.trophies[i], completion: p.completion[i] };
  }
  function rangeTotals(p, min, max) {
    return { before: totalsAt(p, Math.ceil((min - p.start) / DAY2) - 1), after: totalsAt(p, Math.floor((max - p.start) / DAY2)) };
  }

  // src/charts.ts
  var CHART = { backgroundColor: "rgba(255, 255, 255, 0)", type: "line", zoomType: "x", margin: [15, 0, 25, 60] };
  var X_AXIS = { type: "datetime", title: { text: null }, tickPixelInterval: 80, labels: { rotation: 0, style: { fontSize: "10px" } } };
  var TOOLTIP = { animation: false, shared: true, crosshairs: true, xDateFormat: "%e %B %Y" };
  var LEGEND_ROW = 24;
  var DRAG_MIN = 10;
  var LEGEND = { enabled: true, align: "right", verticalAlign: "top", floating: true, y: -12, itemStyle: { fontWeight: "normal" } };
  function options(renderTo, own, margin = CHART.margin) {
    return {
      chart: { ...CHART, renderTo, margin },
      title: { text: null },
      xAxis: X_AXIS,
      legend: { enabled: false },
      plotOptions: {
        line: { animation: false, lineWidth: 2, marker: { enabled: false, states: { hover: { enabled: false } } }, shadow: false, states: { hover: { lineWidth: 2 } } },
        column: { animation: false, stacking: "normal", groupPadding: 0, pointPadding: 0.08, borderWidth: 0 },
        area: { animation: false, fillOpacity: 0.3, lineWidth: 1.5, marker: { enabled: false, states: { hover: { enabled: false } } }, shadow: false, states: { hover: { lineWidth: 1.5 } } }
      },
      credits: { enabled: false },
      ...own
    };
  }
  var PER = {
    day: { title: "Day", tooltipDate: "%A %e %B %Y", width: DAY2 },
    week: { title: "Week", tooltipDate: "Week of %e %B %Y", width: 7 * DAY2 },
    month: { title: "Month", tooltipDate: "%B %Y", width: 30 * DAY2 },
    year: { title: "Year", tooltipDate: "%Y", width: 365 * DAY2 }
  };
  var lastDay = (p) => p.start + (p.games.length - 1) * DAY2;
  function columnExtremes(interval, min, max) {
    if (interval === "day") return {};
    const half = PER[interval].width / 2;
    return { min: min + half, max: max - half };
  }
  function line(name, data, start, color) {
    return { type: "line", name, color, data, pointStart: start, pointInterval: DAY2 };
  }
  function fitY(chart, min, max, how = {}) {
    const axis = chart.yAxis[0];
    if (min == null || max == null) return axis.setExtremes(void 0, void 0);
    const values = chart.series.filter((s) => s.visible).flatMap((series) => series.xData.flatMap((x, i) => x >= min && x <= max && series.yData[i] != null ? [series.yData[i]] : []));
    if (!values.length) return;
    const lo = Math.min(...values), hi = Math.max(...values);
    const room = Math.max(how.percent ? 0.5 : 1, (hi - lo) * 0.2);
    axis.setExtremes(Math.max(0, lo - room), how.percent ? Math.min(100, hi + room) : hi + room);
  }
  var LinkedZoom = class {
    /** `onZoom` hears the new dates (none: all time), and whether a chart was zoomed or `to` was called. */
    constructor(H, onZoom) {
      this.H = H;
      this.onZoom = onZoom;
    }
    H;
    onZoom;
    charts = /* @__PURE__ */ new Set();
    syncing = false;
    min;
    max;
    add(charts) {
      for (const chart of charts) {
        this.charts.add(chart);
        chart.showResetZoom = () => {
        };
        chart.xAxis[0].minRange = DAY2;
        this.H.addEvent(chart.xAxis[0], "afterSetExtremes", (e) => {
          if (!this.syncing) this.zoom(e.userMin, e.userMax, chart);
        });
      }
    }
    remove(charts) {
      for (const chart of charts) this.charts.delete(chart);
    }
    refresh() {
      this.zoom(this.min, this.max);
    }
    /** Zoom them all, as the Timeline bar does. */
    to(min, max) {
      this.zoom(min, max);
    }
    zoom(min, max, source) {
      this.min = min;
      this.max = max;
      this.syncing = true;
      try {
        for (const chart of this.charts) {
          if (chart !== source) chart.xAxis[0].setExtremes(min, max);
        }
        this.onZoom(min, max, Boolean(source));
      } finally {
        this.syncing = false;
      }
    }
  };
  function resetButton(onClick) {
    const el = document.createElement("div");
    el.className = "no-shrink tc-dropdowns tc-reset";
    el.innerHTML = '<div class="dropdown buttons"><a href="#" class="plain">Reset zoom</a></div>';
    el.addEventListener("click", (e) => {
      e.preventDefault();
      onClick();
    });
    return el;
  }
  function section(title, note, body) {
    const head = document.createElement("div");
    head.className = "title flex v-align";
    head.innerHTML = `<div class="grow"><h3>${esc(title)}</h3></div>${note ? `<div class="shrink"><span class="floatr" style="color: #fff; font-size: 12px; padding: 6px 5px;">${esc(note)}</span></div>` : ""}`;
    const box = document.createElement("div");
    box.className = "box";
    box.innerHTML = body;
    return [head, box];
  }

  // src/compare.ts
  var COLORS = ["#2f6db5", "#e07a1f"];
  var COMPLETION = { id: "tcVsCompletion", title: "Completion Progression", height: 240, data: (p) => p.completion, percent: true };
  var TOTAL = { id: "tcVsTrophies", title: "Trophy Progression", height: 240, data: (p) => p.trophies };
  var COUNTS = [
    { id: "tcVsGames", title: "Games Played", height: 200, data: (p) => p.games },
    { id: "tcVsPlatinums", title: "Platinums", height: 200, data: (p) => p.platinums },
    { id: "tcVsComplete", title: "100% Games", height: 200, data: (p) => p.complete }
  ];
  var RARITY = { id: "tcVsRarity", title: "Average PSN Trophy Rarity", height: 220, data: (p) => p.rarity, percent: true };
  var LINES = [TOTAL, COMPLETION, ...COUNTS, RARITY];
  var BARS = "tcVsBars";
  var barsPer = (min, max) => max - min > 5 * 366 * DAY2 ? "year" : intervalFor(min, max);
  var Comparison = class {
    constructor(H, block, players, resetZoom) {
      this.H = H;
      this.players = players.map((player, i) => ({ ...player, color: COLORS[i] }));
      this.element.className = "tc-compare";
      const chart = (id, title, height) => {
        const [bar, box] = section(title, "", `<div id="${id}" style="height: ${height}px;"></div>`);
        bar.append(resetButton(resetZoom));
        return [bar, box];
      };
      const lines = ({ id, title, height }) => chart(id, title, height);
      const counts = document.createElement("div");
      counts.className = "tc-compare-counts";
      for (const count of COUNTS) {
        const cell = document.createElement("div");
        cell.append(...lines(count));
        counts.append(cell);
      }
      const bars = chart(BARS, "Trophies", 240);
      this.barsTitle = bars[0].querySelector("h3");
      this.element.append(...lines(TOTAL), ...bars, ...lines(COMPLETION), counts, ...lines(RARITY));
      block.append(this.element);
      this.lines = LINES.map(({ id, data, percent }) => new H.Chart(options(id, {
        legend: LEGEND,
        yAxis: {
          title: { text: null },
          floor: 0,
          ...percent ? { ceiling: 100 } : { min: 0, allowDecimals: false },
          labels: { format: percent ? "{value}%" : "{value:,.0f}" },
          tickPixelInterval: 40
        },
        tooltip: percent ? { ...TOOLTIP, valueDecimals: 2, valueSuffix: "%" } : TOOLTIP,
        series: this.players.map(({ name, color, p }) => line(name, data(p), p.start, color))
      }, [30, 10, 25, 60])));
      this.bars = new H.Chart(options(BARS, {
        chart: { ...CHART, renderTo: BARS, type: "column", margin: [30, 10, 25, 60] },
        legend: LEGEND,
        xAxis: { ...X_AXIS, tickPositioner: () => this.years() },
        yAxis: { title: { text: null }, min: 0, allowDecimals: false, labels: { format: "{value:,.0f}" }, tickPixelInterval: 40 },
        tooltip: { ...TOOLTIP, crosshairs: false },
        series: this.players.map(({ name, color }) => ({ type: "column", name, color, stacking: null, groupPadding: 0.12, pointPadding: 0.02, data: [] }))
      }));
      this.charts = [...this.lines, this.bars];
    }
    H;
    charts;
    players;
    element = document.createElement("div");
    lines;
    bars;
    barsTitle;
    interval = "month";
    /** The bars and y axes for the days from min to max (none: all time). */
    fit(min, max) {
      this.lines.forEach((chart, i) => fitY(chart, min, max, { percent: LINES[i].percent }));
      this.fillBars(min, max);
    }
    remove() {
      for (const chart of this.charts) chart.destroy();
      this.element.remove();
    }
    fillBars(min, max) {
      const first = min ?? Math.min(...this.players.map(({ p }) => p.start));
      const last = max ?? Math.max(...this.players.map(({ p }) => lastDay(p)));
      const interval = this.interval = barsPer(first, last);
      this.players.forEach(({ p }, i) => {
        const { data } = columns(p, first, last, interval);
        this.bars.series[i].options.pointRange = PER[interval].width;
        this.bars.series[i].setData(data.bronze.map(([start], j) => ({
          x: middleOf(start, interval),
          y: Object.values(data).reduce((sum, grade) => sum + grade[j][1], 0),
          name: this.H.dateFormat(PER[interval].tooltipDate, start)
        })), false);
      });
      const { min: from, max: to } = this.lines[0].xAxis[0];
      const x = interval === "year" ? {} : columnExtremes(interval, min ?? from, max ?? to);
      if (x.min != null || interval === "year" || min == null) this.bars.xAxis[0].setExtremes(x.min, x.max, false);
      this.bars.tooltip.hide(0);
      this.bars.redraw();
      this.barsTitle.textContent = `Trophies per ${PER[interval].title}`;
    }
    /** Per year, a label under each pair of bars, instead of at January 1st. */
    years() {
      if (this.interval !== "year" || !this.bars) return void 0;
      const middles = [...new Set(this.bars.series.flatMap((s) => s.xData))].sort((a, b) => a - b);
      return Object.assign(middles, { info: { unitName: "year", higherRanks: {} } });
    }
  };
  var COMPARE_STYLES = `
.tc-compare { padding: 10px; }
.tc-compare-counts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin: 10px 0; }
`;

  // src/dropdown.ts
  var SEARCH_FROM = 8;
  function dropdown(field, label, value, options2, search = "") {
    const searchable = search && options2.length >= SEARCH_FROM;
    return `<div class="dropdown buttons" data-field="${field}"><a href="#" class="dropdown-toggle plain">${esc(label)}</a>
    <ul class="dropdown-menu${searchable ? " tc-searchable" : ""}">${searchable ? `<li class="tc-search"><input type="text" placeholder="${esc(search)}" aria-label="${esc(search)}" autocomplete="off" spellcheck="false"></li>` : ""}${options2.map(([v, l]) => `<li${v === value ? ' class="active"' : ""}><a href="#" data-value="${esc(v)}">${esc(l)}</a></li>`).join("")}${searchable ? '<li class="tc-search-none" hidden>No match</li>' : ""}</ul></div>`;
  }
  function onPick(element, picked) {
    element.classList.add("tc-dropdowns");
    const close = () => {
      for (const menu of element.querySelectorAll(".dropdown.open")) menu.classList.remove("open");
    };
    element.addEventListener("click", (e) => {
      const target = e.target;
      if (target.closest(".tc-search, .tc-search-none")) return;
      const menu = target.closest(".dropdown-toggle")?.parentElement;
      const open = menu != null && !menu.classList.contains("open");
      const value = target.closest("[data-value]")?.dataset.value;
      if (menu || value != null) e.preventDefault();
      close();
      if (menu) {
        menu.classList.toggle("open", open);
        const input = open && menu.querySelector(".tc-search input");
        if (input) {
          input.value = "";
          filter(input);
          input.focus({ preventScroll: true });
        }
      } else if (value != null) picked(target.closest("[data-field]").dataset.field, value);
    });
    element.addEventListener("input", (e) => {
      const input = e.target;
      if (input.closest(".tc-search")) filter(input);
    });
    element.addEventListener("keydown", (e) => {
      const input = e.target;
      if (!input.closest(".tc-search")) return;
      e.stopPropagation();
      if (e.key === "Escape") {
        close();
        input.blur();
      }
      if (e.key === "Enter" && input.value.trim()) {
        input.closest("ul").querySelector('li:not([hidden]) > [data-value]:not([data-value=""])')?.click();
      }
    });
    document.addEventListener("click", (e) => {
      if (!element.contains(e.target)) close();
    });
  }
  function filter(input) {
    const text = input.value.trim().toLowerCase();
    let found = false;
    for (const option of input.closest("ul").querySelectorAll("[data-value]")) {
      const match = option.textContent.toLowerCase().includes(text);
      option.parentElement.hidden = !match && option.dataset.value !== "";
      found ||= match && option.dataset.value !== "";
    }
    input.closest("ul").querySelector(".tc-search-none").hidden = found;
  }
  var DROPDOWN_STYLES = `
.tc-dropdowns .tc-searchable { left: auto; right: 0; width: 210px; max-height: 320px; overflow-y: auto; padding-top: 0; }
.tc-searchable li[hidden] { display: none; }
.tc-search { position: sticky; top: 0; z-index: 1; padding: 6px; background: inherit; }
.tc-dropdowns .tc-search input { box-sizing: border-box; width: 100%; height: auto; margin: 0; padding: 6px 8px; border: 1px solid #bbb; border-radius: 2px; background: #fff; color: #333; font-size: 13px; }
.tc-search-none { padding: 6px 12px; font-size: 13px; color: #8a8a8a; }
.tc-dropdowns .buttons > a.plain { padding-left: 10px; background-image: none; }
`;

  // src/pairs.ts
  function pairGames(left, right) {
    const theirs = new Map(right.map((s) => [s.npId, s]));
    const mine = new Set(left.map((s) => s.npId));
    return [...left.map((s) => ({ left: s, right: theirs.get(s.npId) })), ...right.filter((s) => !mine.has(s.npId)).map((s) => ({ right: s }))];
  }
  function shownPairs(pairs, show, order) {
    const last = ({ left, right }) => Math.max(...[left, right].map((s) => s?.days.at(-1) ?? 0));
    const gap = ({ left, right }) => Math.abs((left?.progress ?? 0) - (right?.progress ?? 0));
    const name = ({ left, right }) => (left ?? right).name;
    const compare = {
      recent: (a, b) => last(b) - last(a),
      gap: (a, b) => gap(b) - gap(a) || last(b) - last(a),
      name: (a, b) => name(a).localeCompare(name(b))
    };
    return pairs.filter(({ left, right }) => show === "all" || (left && right ? show === "both" : show === (left ? "left" : "right"))).sort(compare[order]);
  }

  // src/common.ts
  var ORDERS = { recent: "Last Played", gap: "Biggest Gap", name: "Alphabetical" };
  var FIRST = 10;
  var CommonGames = class {
    /** After `block`: it doesn't follow the Timeline, it's how far both are by now. */
    constructor(block, players, games2, links) {
      this.players = players;
      this.links = links;
      this.pairs = pairGames(...games2);
      this.title.className = "title flex v-align";
      this.box.className = "box tc-common";
      onPick(this.title, (field, value) => {
        if (field === "order") this.order = value;
        else {
          this.show = value;
          this.all = false;
        }
        this.render();
      });
      this.box.addEventListener("click", (e) => {
        if (!e.target.closest(".tc-common-more")) return;
        e.preventDefault();
        this.all = !this.all;
        this.render();
      });
      this.render();
      block.after(this.title, this.box);
    }
    players;
    links;
    title = document.createElement("div");
    box = document.createElement("div");
    pairs;
    show = "both";
    order = "recent";
    all = false;
    remove() {
      this.title.remove();
      this.box.remove();
    }
    render() {
      const [left, right] = this.players.map((p) => p.name);
      const labels = { both: "In Common", left: `Only ${left}`, right: `Only ${right}`, all: "All" };
      const shows = Object.keys(labels).map((show) => [show, `${labels[show]} (${shownPairs(this.pairs, show, "recent").length})`]);
      const list = shownPairs(this.pairs, this.show, this.order);
      this.title.innerHTML = `<div class="grow"><h3>${list.length} ${list.length === 1 ? "Game" : "Games"}${this.show === "both" ? " in Common" : ""}</h3></div>
      <div class="no-shrink">${dropdown("order", `Order (${ORDERS[this.order]})`, this.order, Object.entries(ORDERS))}${dropdown("show", `Show (${labels[this.show]})`, this.show, shows)}</div>`;
      this.box.innerHTML = (list.length ? `<table class="zebra padded"><tbody>${(this.all ? list : list.slice(0, FIRST)).map((pair) => this.row(pair)).join("")}</tbody></table>` : '<div class="small-info" style="padding: 10px;">No games.</div>') + (list.length > FIRST ? `<a href="#" class="tc-common-more">${this.all ? "Show less" : `Show all ${list.length} games`}</a>` : "");
    }
    row(pair) {
      const game = pair.left ?? pair.right;
      const link = esc(this.links[pair.left ? 0 : 1](game));
      return `<tr><td style="width: 1%;"><a href="${link}"><img class="tc-common-icon" src="${esc(game.icon)}" alt="" loading="lazy"></a></td>
      <td style="width: 45%;"><a class="title" href="${link}">${esc(game.name)}</a><div class="small-info" style="margin-top: 4px;">${esc(game.platform)}</div></td>
      <td>${[pair.left, pair.right].map((span, i) => progress2(this.players[i], span)).join("")}</td></tr>`;
    }
  };
  function progress2({ name, color }, game) {
    if (!game) return `<div class="tc-common-line"><span class="small-info">${esc(name)} hasn't played it</span></div>`;
    const count = game.earned === game.total ? `All <b>${game.total}</b>` : `<b>${game.earned}</b> of <b>${game.total}</b>`;
    return `<div class="tc-common-line" title="${esc(name)}"><div class="progress-bar"><span>${game.progress}%</span><div style="width: ${game.progress}%; background: ${color};"></div></div>
    <i>${game.platinumEarned ? '<span class="icon-sprite platinum-18 earned" title="Platinum"></span>' : ""}</i><span class="small-info">${count}</span></div>`;
  }
  var COMMON_STYLES = `
.tc-block + .title { margin-top: 20px; }
.tc-common-icon { display: block; width: 72px; height: 44px; object-fit: contain; }
.tc-common-line { display: flex; align-items: center; min-height: 20px; }
.tc-common-line .progress-bar { flex: 1; width: auto; margin: 0; }
.tc-common-line i { width: 21px; margin: 0 8px; }
.tc-common-line .platinum-18 { display: block; }
.tc-common-line i + .small-info { width: 64px; text-align: right; }
.tc-common-more { display: block; padding: 9px; border-top: 1px solid #e3e3e6; text-align: center; font-size: 13px; }
`;

  // src/gamelist.ts
  var PLATINUM = '<i class="icon-sprite platinum-18" title="Platinum earned in this period"></i>';
  var COMPLETE = '<i class="icon-sprite completion" title="100% reached in this period"></i>';
  var GameList = class {
    constructor(link, onClose) {
      this.link = link;
      this.element.className = "tc-list";
      this.element.addEventListener("click", (e) => {
        if (!e.target.closest(".tc-list-close")) return;
        e.preventDefault();
        onClose();
      });
    }
    link;
    element = document.createElement("div");
    close() {
      this.element.innerHTML = "";
    }
    /** The games started in a year: what's not finished yet comes first. */
    showYear(year, { unfinished, platinum, complete }) {
      const group = (kind, title, games2) => games2.length ? `
      <div class="tc-list-group"><i class="${kind}"></i>${title} <span>${games2.length}</span></div>
      ${this.cards(games2.map((s) => this.card(s, `${s.earned} of ${s.total} trophies`)))}` : "";
      this.show(`Games started in ${year}`, group("none", "No platinum yet", unfinished) + group("plat", "Platinum, but not 100%", platinum) + group("full", "100%", complete));
    }
    /**
     * The games with trophies in a day, week or month, with how many of each grade. The ones that got their
     * platinum or 100% in it are marked; what was reached before or after it isn't.
     */
    showPeriod(period, games2) {
      const total = games2.reduce((sum, g) => sum + g.total, 0);
      const platinums = games2.filter((g) => g.earned.platinum).length;
      const completed = games2.filter((g) => g.completed).length;
      this.show(
        `${period} <span>${total} ${total === 1 ? "trophy" : "trophies"} in ${games2.length} ${games2.length === 1 ? "game" : "games"}</span>${platinums ? `<span>${PLATINUM}${platinums}</span>` : ""}${completed ? `<span>${COMPLETE}${completed}</span>` : ""}`,
        this.cards(games2.map(({ game, earned, completed: completed2, first, last }) => {
          const grades = ["platinum", "gold", "silver", "bronze"].filter((g) => earned[g]).map((g) => `<i class="${g}" title="${g[0].toUpperCase() + g.slice(1)}"></i>${earned[g]}`).join("");
          return this.card(
            game,
            first === last ? date(first) : `${date(first)} – ${date(last)}`,
            `<div class="tc-grades">${grades}</div>`,
            (earned.platinum ? PLATINUM : "") + (completed2 ? COMPLETE : "")
          );
        }), "wide")
      );
    }
    show(title, body) {
      this.element.innerHTML = `<div class="tc-list-head"><div><b>${title}</b></div><a href="#" class="tc-list-close">Close</a></div>${body}`;
    }
    cards(cards, kind = "") {
      return `<div class="tc-list-games ${kind}">${cards.join("")}</div>`;
    }
    card(g, details, extra = "", marks = "") {
      return `<a class="tc-card" href="${esc(this.link(g))}" title="${esc(g.name)}"><img src="${esc(g.icon)}" alt="" loading="lazy">
      <div><b>${esc(g.name)}</b><small>${g.platform ? `${esc(g.platform)} · ` : ""}${details}</small>${extra}</div>${marks && `<div class="tc-marks">${marks}</div>`}</a>`;
    }
  };
  var date = (day) => new Date(day).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  var GAME_LIST_STYLES = `
#tcYearRates, #tcTrophies { cursor: pointer; }
.tc-list { font-size: 13px; color: #333; }
.tc-list:not(:empty) { padding: 10px; border-top: 1px solid #e3e3e3; }
.tc-list-head { display: flex; justify-content: space-between; margin-bottom: 8px; }
.tc-list-head b { font-weight: 500; }
.tc-list-head span { margin-left: 6px; font-weight: normal; color: #777; }
.tc-list-group { display: flex; align-items: center; margin: 12px 0 6px; font-size: 12px; font-weight: 500; }
.tc-list-group i { width: 12px; height: 10px; margin-right: 6px; border-radius: 2px; background: #7d7d7d; }
.tc-list-group i.plat { background: #667FB2; }
.tc-list-group i.full { background: #4a9a4e; }
.tc-list-group span { margin-left: 6px; font-weight: normal; color: #8a8a8a; }
.tc-list-games { display: grid; grid-template-columns: repeat(auto-fill, minmax(215px, 1fr)); gap: 6px; }
.tc-list-games.wide { grid-template-columns: repeat(auto-fill, minmax(275px, 1fr)); }
.tc-card { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 5px 7px; border: 1px solid #dcdce0; border-radius: 3px; background: #fff; color: #333; text-decoration: none; }
.tc-card::after { content: '›'; margin-left: auto; font-size: 18px; line-height: 1; color: #b5b5b5; }
.tc-card:hover { border-color: #336291; background: #eef3f8; }
.tc-card:hover b, .tc-card:hover::after { color: #336291; }
.tc-card img { flex: none; width: 48px; height: 32px; object-fit: contain; }
.tc-card > div { min-width: 0; }
.tc-card b, .tc-card small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tc-card b { font-weight: 500; }
.tc-card small { margin-top: 2px; font-size: 11px; color: #777; }
.tc-card .tc-marks { display: grid; flex: none; grid-template-columns: 21px 18px; gap: 5px; margin-left: auto; }
.tc-marks .completion { grid-column: 2; }
.tc-card:has(.tc-marks)::after { margin-left: 0; }
.tc-list .icon-sprite { display: inline-block; }
.tc-list-head { align-items: center; }
.tc-list-head .icon-sprite { margin-right: 4px; vertical-align: -4px; }
.tc-list-head span:has(.icon-sprite) { margin-left: 14px; }
.tc-grades { margin-top: 3px; font-size: 11px; white-space: nowrap; }
.tc-grades i { display: inline-block; width: 8px; height: 8px; margin: 0 3px 0 0; border-radius: 50%; }
.tc-grades i:not(:first-child) { margin-left: 6px; }
.tc-grades .platinum { background: #667FB2; }
.tc-grades .gold { background: #C2903E; }
.tc-grades .silver { background: #777777; }
.tc-grades .bronze { background: #C46438; }
`;

  // src/spans.ts
  var dayOf = (iso) => {
    const d = new Date(iso);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  };
  function spans(games2, isPlatinum) {
    return games2.flatMap((game) => {
      if (game.hidden || !game.fetchedAt || !game.trophies) return [];
      const earned = game.trophies.filter((t) => t.earned);
      const firstOn = /* @__PURE__ */ new Map();
      for (const { earnedAt } of earned) {
        if (earnedAt) firstOn.set(dayOf(earnedAt), Math.min(firstOn.get(dayOf(earnedAt)) ?? Infinity, Date.parse(earnedAt)));
      }
      if (!firstOn.size) return [];
      const days = [...firstOn.keys()].sort((a, b) => a - b);
      const platinums = game.trophies.filter((t) => t.grade ? t.grade === "platinum" : isPlatinum(game.npId, t.id));
      const platinum = platinums.find((t) => t.earned);
      return [{
        npId: game.npId,
        name: game.name,
        icon: game.icon,
        platform: game.platform,
        days,
        times: days.map((d) => firstOn.get(d)),
        earned: earned.length,
        total: game.trophies.length,
        progress: game.progress,
        hasPlatinum: platinums.length > 0,
        platinumEarned: platinum != null,
        platinum: platinum?.earnedAt ? dayOf(platinum.earnedAt) : void 0
      }];
    });
  }
  function inRange(list, min, max) {
    return list.flatMap((span) => {
      const first = span.days.findIndex((d) => d >= min && d <= max);
      return first < 0 ? [] : [{ span, at: span.times[first] }];
    }).sort((a, b) => b.at - a.at).map(({ span }) => span);
  }
  var startYear = (s) => new Date(s.days[0]).getUTCFullYear();
  function yearRates(list) {
    const games2 = list.filter((s) => s.hasPlatinum).map((s) => ({ year: startYear(s), platinum: s.platinumEarned, complete: s.earned === s.total }));
    if (!games2.length) return [];
    const years = games2.map((g) => g.year);
    const first = Math.min(...years);
    return Array.from({ length: Math.max(...years) - first + 1 }, (_, i) => {
      const started = games2.filter((g) => g.year === first + i);
      return {
        year: first + i,
        started: started.length,
        platinums: started.filter((g) => g.platinum).length,
        complete: started.filter((g) => g.complete).length
      };
    });
  }
  function gamesOfYear(list, year) {
    const games2 = list.filter((s) => s.hasPlatinum && startYear(s) === year).sort((a, b) => b.earned / b.total - a.earned / a.total || a.times[0] - b.times[0]);
    const complete = games2.filter((s) => s.earned === s.total);
    const rest = games2.filter((s) => s.earned < s.total);
    return { unfinished: rest.filter((s) => !s.platinumEarned), platinum: rest.filter((s) => s.platinumEarned), complete };
  }

  // src/gamestimeline.ts
  var SIZES = {
    small: { label: "Small", row: 24 },
    medium: { label: "Medium", row: 36 },
    large: { label: "Large", row: 54 }
  };
  var SIZE_KEY = "trophy-cabinet-games-size";
  function readSize() {
    try {
      const size = localStorage.getItem(SIZE_KEY);
      if (size && Object.hasOwn(SIZES, size)) return size;
    } catch {
    }
    return "medium";
  }
  var LEFT = 60;
  var DAY_LINE = 2;
  var SHORTEST = 8;
  var LABEL_MIN = 36;
  var DRAG_MIN2 = 10;
  var date2 = (day) => new Date(day).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  var plural2 = (n, word) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
  var GamesTimeline = class {
    /** onZoom gets the dates that were selected. */
    constructor(spans2, axis, link, onZoom) {
      this.spans = spans2;
      this.axis = axis;
      this.link = link;
      this.onZoom = onZoom;
      this.element.className = "tc-games";
      this.controls.className = "no-shrink";
      onPick(this.controls, (_, value) => this.setSize(value));
      this.element.innerHTML = `
      <div class="tc-games-legend"><div class="tc-games-count"></div><span class="full"></span>100%<span class="plat"></span>Platinum<span class="none"></span>No platinum<b></b>Day of the platinum</div>
      <div class="tc-games-plot"><div class="tc-games-rows"></div><div class="tc-games-selection"></div></div>
      <div class="tc-games-axis"></div>
      <div class="tc-games-tip"></div>`;
      const find = (name) => this.element.querySelector(`.tc-games-${name}`);
      this.rows = find("rows");
      this.plot = find("plot");
      this.tip = find("tip");
      this.selection = find("selection");
      this.rows.addEventListener("mousemove", (e) => this.hover(e));
      this.rows.addEventListener("mouseleave", () => this.tip.classList.remove("open"));
      this.plot.addEventListener("mousedown", (e) => this.startDrag(e));
      window.addEventListener("mousemove", (e) => this.drag(e));
      window.addEventListener("mouseup", (e) => this.endDrag(e));
      this.applySize();
      new ResizeObserver(() => this.render()).observe(this.element);
    }
    spans;
    axis;
    link;
    onZoom;
    element = document.createElement("div");
    /** The size dropdown, for the title bar. */
    controls = document.createElement("div");
    size = readSize();
    rows;
    plot;
    tip;
    selection;
    shown = [];
    dragFrom = null;
    /** Show these dates. */
    show(axis) {
      this.axis = axis;
      this.render();
    }
    setSize(size) {
      this.size = size;
      try {
        localStorage.setItem(SIZE_KEY, size);
      } catch {
      }
      this.applySize();
      this.render();
    }
    applySize() {
      const { label, row } = SIZES[this.size];
      this.element.style.setProperty("--row", `${row}px`);
      this.controls.innerHTML = dropdown("size", label, this.size, Object.entries(SIZES).map(([v, s]) => [v, s.label]));
    }
    get width() {
      return this.element.clientWidth - LEFT;
    }
    x(at) {
      return (at - this.axis.min) / (this.axis.max - this.axis.min) * this.width;
    }
    render() {
      if (this.width <= 0) return;
      const { min, max } = this.axis;
      this.shown = inRange(this.spans, min, max);
      this.rows.innerHTML = this.shown.map((s, i) => this.row(s, i)).join("") || '<div class="tc-games-none">No trophies in this period.</div>';
      this.element.querySelector(".tc-games-count").textContent = plural2(this.shown.length, "game");
      const ticks = this.axis.ticks.filter((t) => t.at >= min && t.at <= max);
      this.element.querySelector(".tc-games-axis").innerHTML = ticks.map((t, i) => {
        const x = Math.min(this.x(t.at), this.width - 18);
        return i && x - this.x(ticks[i - 1].at) < LABEL_MIN ? "" : `<span style="left: ${LEFT + x}px;">${esc(t.label)}</span>`;
      }).join("");
      this.plot.style.backgroundImage = ticks.map(() => "linear-gradient(#e6e6e6, #e6e6e6)").join(",");
      this.plot.style.backgroundPosition = ticks.map((t) => `${Math.round(LEFT + this.x(t.at))}px 0`).join(",");
    }
    row(s, index) {
      const clip = (px) => Math.max(0, Math.min(this.width, px));
      const start = this.x(s.days[0]), end = this.x(s.days.at(-1));
      const extra = Math.max(DAY_LINE / 2, (SHORTEST - (end - start)) / 2);
      const from = clip(start - extra), to = clip(end + extra);
      const bars = this.segments(s.days).map(([a, b]) => [clip(a), clip(b)]).filter(([a, b]) => b > a);
      const at = s.platinum == null ? -1 : this.x(s.platinum);
      const platinum = at >= 0 && at <= this.width ? `<b style="left: ${Math.round(at)}px;"></b>` : "";
      return `<div class="tc-games-row${s.earned === s.total ? " full" : s.platinumEarned ? " plat" : ""}" data-index="${index}">
      <a href="${esc(this.link(s))}" aria-label="${esc(s.name)}" draggable="false"><img src="${esc(s.icon)}" alt="" loading="lazy" draggable="false"></a>
      <div><i class="span" style="left: ${from.toFixed(1)}px; width: ${(to - from).toFixed(1)}px;"></i>${bars.map(([a, b]) => `<i style="left: ${a.toFixed(1)}px; width: ${(b - a).toFixed(1)}px;"></i>`).join("")}${platinum}</div></div>`;
    }
    /**
     * A line at each day with a trophy, as [from, to] in px: 1 px wide when the next one is close, so they
     * stay apart. On whole pixels, to be sharp; days on neighbouring pixels become one.
     */
    segments(days) {
      const at = [...new Set(days.map((day) => Math.round(this.x(day))))];
      const merged = [];
      at.forEach((x, i) => {
        const last = merged.at(-1);
        const close = x - (at[i - 1] ?? -Infinity) <= DAY_LINE || (at[i + 1] ?? Infinity) - x <= DAY_LINE;
        const to = x + (close ? 1 : DAY_LINE);
        if (last && x <= last[1]) last[1] = to;
        else merged.push([x, to]);
      });
      return merged;
    }
    hover(e) {
      const row = e.target.closest(".tc-games-row");
      const open = row != null && this.dragFrom == null;
      this.tip.classList.toggle("open", open);
      if (!open) return;
      const s = this.shown[Number(row.dataset.index)];
      const first = s.days[0], last = s.days.at(-1);
      this.tip.innerHTML = `<b>${esc(s.name)}</b>${s.platform ? ` (${esc(s.platform)})` : ""}<br>
      ${first === last ? date2(first) : `${date2(first)} to ${date2(last)}`}<br>
      ${s.earned} of ${plural2(s.total, "trophy").replace("trophys", "trophies")}, on ${plural2(s.days.length, "day")}
      ${s.platinum == null ? "" : `<br>Platinum on ${date2(s.platinum)}`}`;
      const box = this.element.getBoundingClientRect();
      const left = e.clientX - box.left + 14, top = e.clientY - box.top + 14;
      this.tip.style.left = `${left + this.tip.offsetWidth > box.width ? left - this.tip.offsetWidth - 28 : left}px`;
      this.tip.style.top = `${top + this.tip.offsetHeight > box.height ? top - this.tip.offsetHeight - 28 : top}px`;
    }
    /** The mouse's place in the plot in px, kept inside it. */
    plotX(e) {
      return Math.max(0, Math.min(this.width, e.clientX - this.element.getBoundingClientRect().left - LEFT));
    }
    startDrag(e) {
      if (e.button !== 0 || e.target.closest("a")) return;
      e.preventDefault();
      this.dragFrom = this.plotX(e);
      this.tip.classList.remove("open");
    }
    drag(e) {
      if (this.dragFrom == null) return;
      const to = this.plotX(e);
      this.selection.style.left = `${LEFT + Math.min(this.dragFrom, to)}px`;
      this.selection.style.width = `${Math.abs(to - this.dragFrom)}px`;
    }
    endDrag(e) {
      if (this.dragFrom == null) return;
      const [a, b] = [this.dragFrom, this.plotX(e)].sort((p, q) => p - q);
      this.dragFrom = null;
      this.selection.style.width = "0";
      if (b - a < DRAG_MIN2) return;
      const at = (px) => this.axis.min + px / this.width * (this.axis.max - this.axis.min);
      this.onZoom(at(a), Math.max(at(b), at(a) + DAY2));
    }
  };
  var GAMES_TIMELINE_STYLES = `
.tc-games { position: relative; font-size: 12px; color: #555; user-select: none; }
.tc-games-legend { display: flex; justify-content: flex-end; align-items: center; height: 28px; padding-right: 10px; color: #333; }
.tc-games-count { padding: 0 12px 0 10px; }
.tc-games-legend span { width: 12px; height: 10px; margin: 0 6px 0 16px; border-radius: 2px; }
.tc-games-legend span.full { margin-left: auto; background: #4a9a4e; }
.tc-games-legend .plat { background: #667FB2; }
.tc-games-legend .none { background: #7d7d7d; }
.tc-games-legend b { width: 2px; height: 14px; margin: 0 6px 0 16px; background: #1f5fd6; }
.tc-games-plot { position: relative; background-repeat: no-repeat; background-size: 1px 100%; border-bottom: 1px solid #ccd6eb; cursor: crosshair; }
.tc-games-rows { overflow: hidden; }
.tc-games-row { position: relative; height: var(--row); }
.tc-games-row:hover { background: rgba(51, 98, 145, .08); }
.tc-games-row img { position: absolute; left: 6px; top: 2px; width: 48px; height: calc(100% - 4px); object-fit: contain; }
.tc-games-row a:hover img { outline: 2px solid #336291; }
.tc-games-row > div { position: absolute; left: ${LEFT}px; right: 0; top: 0; bottom: 0; }
.tc-games-row i { position: absolute; top: 25%; height: 50%; background: #7d7d7d; }
.tc-games-row.full i { background: #4a9a4e; }
.tc-games-row.plat i { background: #667FB2; }
.tc-games-row i.span { opacity: .28; border-radius: 2px; }
.tc-games-row b { position: absolute; top: 17%; bottom: 17%; width: 2px; background: #1f5fd6; box-shadow: 0 0 0 1px #f5f5f7; }
.tc-games-none { padding: 20px 0; text-align: center; }
.tc-games-axis { position: sticky; bottom: 0; height: 24px; background: #f5f5f7; font-size: 10px; color: #666; }
.tc-games-axis span { position: absolute; top: 5px; transform: translateX(-50%); white-space: nowrap; }
.tc-games-selection { position: absolute; top: 0; bottom: 0; width: 0; background: rgba(51, 92, 173, .25); pointer-events: none; }
.tc-games-tip { display: none; position: absolute; z-index: 5; padding: 6px 8px; border: 1px solid #336291; border-radius: 3px; background: rgba(247, 247, 247, .95); color: #333; line-height: 1.5; white-space: nowrap; pointer-events: none; }
.tc-games-tip.open { display: block; }
`;

  // src/figures.ts
  var METRICS = [
    { label: "Games Played", at: (p, day) => totalsAt(p, day).games },
    { label: "Platinums", at: (p, day) => totalsAt(p, day).platinums },
    { label: "100% Games", at: (p, day) => totalsAt(p, day).complete },
    { label: "Trophies", at: (p, day) => totalsAt(p, day).trophies },
    { label: "Completion", at: (p, day) => totalsAt(p, day).completion, decimals: 2, percent: true },
    { label: "Average PSN Rarity", at: (p, day) => p.rarity[day] ?? null, decimals: 2, percent: true, lower: true }
  ];
  function side(metric, p, min, max) {
    const last = p.games.length - 1;
    const from = Math.ceil((min - p.start) / DAY2), to = Math.min(last, Math.floor((max - p.start) / DAY2));
    if (to < 0 || from > last) return { value: null, gain: null };
    const value = metric.at(p, to);
    const before = from > 0 ? metric.at(p, from - 1) : metric.percent ? null : 0;
    return { value, gain: value == null || before == null ? null : value - before };
  }

  // src/headtohead.ts
  function headToHead(players, min, max, allTime) {
    const columns2 = METRICS.map((metric) => {
      const sides = players.map((player) => side(metric, player.p, min, max));
      return sides.map(({ value, gain: gain2 }, i) => {
        if (value == null) return '<td><span class="typo-top">–</span></td>';
        const other = sides[1 - i].value;
        const ahead = other != null && (metric.lower ? value < other : value > other);
        return `<td><span class="typo-top${ahead ? " tc-ahead" : ""}">${format(metric, value)}</span>${allTime || gain2 == null ? "" : change(metric, gain2)}</td>`;
      });
    });
    return `<table class="zebra tc-versus"><thead><tr><th></th>${METRICS.map((m) => `<th>${m.label}</th>`).join("")}</tr></thead>
    <tbody>${players.map((player, i) => `<tr><td>${playerName(player)}</td>${columns2.map((cells) => cells[i]).join("")}</tr>`).join("")}</tbody></table>`;
  }
  function format({ decimals = 0, percent }, n) {
    return `${n.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}${percent ? "%" : ""}`;
  }
  function change(metric, gain2) {
    const kind = Math.abs(gain2) < 5e-3 ? " same" : gain2 < 0 !== Boolean(metric.lower) ? " worse" : "";
    return `<span class="tc-change${kind}">${gain2 < 0 ? "-" : "+"}${format(metric, Math.abs(gain2))}</span>`;
  }
  function playerName({ name, color, scannedAt }) {
    const date3 = new Date(scannedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
    return `<div class="tc-player"><i style="background: ${color};"></i><a class="title" href="/${encodeURIComponent(name)}">${esc(name)}</a></div>
    <div class="small-info">Scanned ${date3}</div>`;
  }
  var HEAD_TO_HEAD_STYLES = `
.tc-versus { width: 100%; table-layout: fixed; }
.tc-versus th { font-size: 11px; text-align: center; }
.tc-versus td { padding: 10px; text-align: center; white-space: nowrap; }
.tc-versus th:first-child, .tc-versus td:first-child { width: 170px; text-align: left; }
.tc-versus .typo-top { color: #777; }
.tc-versus .tc-ahead { color: #222; }
.tc-player { display: flex; align-items: center; }
.tc-player i { width: 10px; height: 10px; margin-right: 7px; }
.tc-player + .small-info { margin: 3px 0 0 17px; }
`;

  // src/range.ts
  var DAY3 = 24 * 3600 * 1e3;
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  var dayOf2 = (t) => Math.floor(t / DAY3) * DAY3;
  function today(now = /* @__PURE__ */ new Date()) {
    return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  }
  function initialRange(day) {
    const d = new Date(day);
    return { mode: "all", year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, from: day - 29 * DAY3, to: day };
  }
  function bounds(r) {
    if (r.mode === "year") return [Date.UTC(r.year, 0, 1), Date.UTC(r.year, 11, 31)];
    if (r.mode === "month") return [Date.UTC(r.year, r.month - 1, 1), Date.UTC(r.year, r.month, 0)];
    if (r.mode === "custom") return [Math.min(r.from, r.to), Math.max(r.from, r.to)];
    return void 0;
  }
  function step(r, by) {
    if (r.mode === "year") return { ...r, year: r.year + by };
    if (r.mode === "month") {
      const m = r.month - 1 + by;
      return { ...r, year: r.year + Math.floor(m / 12), month: (m % 12 + 12) % 12 + 1 };
    }
    const length = Math.abs(r.to - r.from) + DAY3;
    return { ...r, from: r.from + by * length, to: r.to + by * length };
  }
  function canStep(r, by, first, last) {
    const b = r.mode === "all" ? void 0 : bounds(step(r, by));
    return Boolean(b && (by < 0 ? b[1] >= first : b[0] <= last));
  }
  function zoomedRange(r, min, max) {
    return { ...r, mode: "custom", from: dayOf2(min + DAY3 - 1), to: dayOf2(max) };
  }

  // src/timeline.ts
  var MODES = { all: "All Time", year: "Year", month: "Month", custom: "Custom" };
  var FIGURES = [
    ["games", "Games Played"],
    ["platinums", "Platinums"],
    ["complete", "100% Games"],
    ["trophies", "Trophies"],
    ["completion", "Completion"]
  ];
  var num = (n) => n.toLocaleString("en-US");
  var pct = (n) => `${n.toFixed(2)}%`;
  var isoDate = (day) => new Date(day).toISOString().slice(0, 10);
  var Timeline = class {
    /**
     * onRange gets the first and last day to zoom to, or nothing for all time; onCompare the one of `others`
     * to compare with, or '' to stop.
     */
    constructor(p, others, onRange, onCompare) {
      this.p = p;
      this.others = others;
      this.onRange = onRange;
      this.first = p.start;
      this.last = p.start + (p.games.length - 1) * DAY2;
      this.range = initialRange(Math.min(today(), this.last));
      this.title.className = "title flex v-align tc-timeline";
      this.custom.className = "box no-top-border tc-custom";
      this.figures.className = "box no-top-border";
      onPick(this.title, (field, value) => {
        if (field === "compare") onCompare(value);
        else this.set({ ...this.range, [field]: field === "mode" ? value : Number(value) });
      });
      this.title.addEventListener("click", (e) => this.onStep(e));
      this.custom.innerHTML = '<label>From <input type="date" name="from"></label> <label>to <input type="date" name="to"></label>';
      this.custom.addEventListener("change", (e) => this.onDate(e));
      this.custom.addEventListener("click", (e) => openCalendar(e));
      this.render();
    }
    p;
    others;
    onRange;
    title = document.createElement("div");
    custom = document.createElement("div");
    figures = document.createElement("div");
    range;
    first;
    last;
    players;
    get nodes() {
      return [this.title, this.custom, this.figures];
    }
    /** A chart was zoomed to these dates, or zoomed out (none): show that range. */
    zoomed(min, max) {
      if (min == null || max == null) this.range = { ...this.range, mode: "all" };
      else {
        const z = bounds(zoomedRange(this.range, min, max));
        const b = bounds(this.range);
        if (!b || b[0] !== z[0] || b[1] !== z[1]) this.range = zoomedRange(this.range, min, max);
      }
      this.render();
    }
    /** Show these players' figures, or the page's own player's again (none). */
    compare(players) {
      this.players = players;
      this.first = Math.min(this.p.start, ...(players ?? []).map((player) => player.p.start));
      const b = bounds(this.range);
      if (b && b[1] < this.first) this.set({ ...this.range, mode: "all" });
      else this.render();
    }
    set(range) {
      this.range = range;
      this.render();
      this.onRange(bounds(range));
    }
    onStep(e) {
      const stepper = e.target.closest("[data-step]");
      if (!stepper) return;
      e.preventDefault();
      const by = Number(stepper.dataset.step);
      if (canStep(this.range, by, this.first, this.last)) this.set(step(this.range, by));
    }
    onDate(e) {
      const input = e.target;
      const day = Date.parse(`${input.value}T00:00:00Z`);
      if (Number.isNaN(day) || !input.validity.valid) return;
      const range = { ...this.range, [input.name]: day };
      this.set({ ...range, mode: "custom", from: Math.min(range.from, range.to), to: Math.max(range.from, range.to) });
    }
    render() {
      const r = this.range;
      const firstYear = new Date(this.first).getUTCFullYear();
      const lastYear = new Date(this.last).getUTCFullYear();
      const years = Array.from({ length: lastYear - firstYear + 1 }, (_, i) => lastYear - i);
      const stepper = (by) => {
        const enabled = canStep(r, by, this.first, this.last);
        return `<div class="dropdown buttons${enabled ? "" : " disabled"}"><a href="#" class="step" data-step="${by}"
        aria-label="${by < 0 ? "Earlier" : "Later"}">${by < 0 ? "‹" : "›"}</a></div>`;
      };
      const buttons = [
        r.mode !== "all" ? stepper(1) : "",
        r.mode === "month" ? dropdown("month", MONTHS[r.month - 1], String(r.month), MONTHS.map((m, i) => [String(i + 1), m])) : "",
        r.mode === "year" || r.mode === "month" ? dropdown("year", String(r.year), String(r.year), years.map((y) => [String(y), String(y)])) : "",
        r.mode !== "all" ? stepper(-1) : "",
        dropdown("mode", MODES[r.mode], r.mode, Object.keys(MODES).map((m) => [m, MODES[m]])),
        this.compareButton()
      ];
      this.title.innerHTML = `<div class="grow tc-timeline-head"><h3>Timeline</h3><span>Select an area in a chart to zoom in, or pick a period with the button on the right</span></div><div class="no-shrink">${buttons.join("")}</div>`;
      const b = bounds(r);
      this.custom.style.display = r.mode === "custom" ? "" : "none";
      this.custom.querySelectorAll("input").forEach((input, i) => {
        input.min = isoDate(this.first);
        input.max = isoDate(this.last);
        const value = b ? isoDate(b[i]) : "";
        if (input.value !== value) input.value = value;
      });
      const [min, max] = b ?? [this.first, this.last];
      this.figures.innerHTML = this.players ? headToHead(this.players, min, max, !b) : `<div class="flex v-align space-around tc-figures">${figures(this.p, min, max, !b)}</div>`;
    }
    compareButton() {
      if (!this.others.length) {
        return `<div class="dropdown buttons disabled" title="Run a Full Scan on another player's profile to compare with them"><a class="plain">Compare</a></div>`;
      }
      const other = this.players?.[1].name ?? "";
      const options2 = this.others.map((name) => [name, name]);
      return dropdown("compare", other ? `vs ${other}` : "Compare", other, other ? [["", "Stop comparing"], ...options2] : options2, "Search players");
    }
  };
  function figures(p, min, max, allTime) {
    const { before, after } = rangeTotals(p, min, max);
    return FIGURES.map(([key2, label]) => {
      const percent = key2 === "completion";
      const value = percent ? pct(after[key2]) : num(after[key2]);
      return `<div class="tc-figure"><center><span class="typo-top">${value}</span>${!allTime ? gain(after[key2] - before[key2], percent) : ""}
      <br><span class="typo-bottom"><nobr>${label}</nobr></span></center></div>`;
    }).join("");
  }
  function openCalendar(e) {
    const input = e.target;
    if (!(input instanceof HTMLInputElement)) return;
    try {
      input.showPicker();
    } catch {
    }
  }
  function gain(d, percent) {
    const text = `${d >= 0 ? "+" : ""}${percent ? pct(d) : num(d)}`;
    const kind = Math.abs(d) < 5e-3 ? " same" : d < 0 ? " worse" : "";
    return `<span class="tc-change${kind}">${text}</span>`;
  }
  var TIMELINE_STYLES = `
.tc-timeline-head { display: flex; align-items: center; gap: 12px; }
.tc-timeline-head span { color: #fff; font-size: 12px; line-height: 14px; }
.tc-timeline .buttons > a.step { padding-left: 10px; background-image: none; }
.tc-timeline .buttons > a.step { font-size: 15px; line-height: 11px; padding: 6px 11px 8px; }
.tc-timeline .buttons.disabled > a { opacity: .35; cursor: default; }
.tc-timeline [data-field=compare] li > a { text-transform: none; }
.tc-custom { display: flex; gap: 16px; align-items: center; padding: 8px 10px; font-size: 13px; color: #555; }
.tc-custom input { margin-left: 6px; padding: 4px 6px; border: 1px solid #ccc; border-radius: 2px; font: inherit; cursor: pointer; }
.tc-figures { padding: 12px 6px; }
.tc-figure { flex: 1; }
.tc-figure + .tc-figure { border-left: 1px solid #e3e3e3; }
.tc-change { margin-left: 4px; font-size: 12px; font-weight: 500; color: #4a9a4e; }
.tc-change.worse { color: #b3261e; }
.tc-change.same { color: #8a8a8a; }
`;

  // src/stats.ts
  var COLOR = { line: "#336291", games: "#7d7d7d", platinums: "#667FB2", complete: "#4a9a4e" };
  var GRADES = [
    ["platinum", "Platinum", "#667FB2"],
    ["gold", "Gold", "#C2903E"],
    ["silver", "Silver", "#777777"],
    ["bronze", "Bronze", "#C46438"]
  ];
  var ZOOM_NOTE = "Select an area to zoom in";
  function statsPagePlayer() {
    const path = location.pathname.split("/").filter(Boolean);
    return path.length === 2 && path[1] === "stats" ? decodeURIComponent(path[0]) : null;
  }
  async function load(profile2) {
    const games2 = await games(profile2.accountId);
    const lists = new Map((await Promise.all(games2.map((g) => trophyList(g.npId)))).flatMap((l) => l ? [[l.npId, l]] : []));
    return { games: games2, lists };
  }
  function playedGames(games2, lists) {
    const platinums = new Set([...lists.values()].flatMap((l) => l.trophies.filter((t) => t.grade === "platinum").map((t) => `${l.npId} ${t.id}`)));
    return spans(games2, (npId, id) => platinums.has(`${npId} ${id}`));
  }
  async function addStatsCharts(onlineId) {
    const H = unsafeWindow.Highcharts;
    const progressionChart = H?.charts.find((c) => c?.renderTo.id === "trophyProgression");
    const anchor = progressionChart?.renderTo.closest(".box");
    if (!H || !progressionChart || !anchor) return;
    const profile2 = await profileByName(onlineId);
    if (!profile2?.scannedAt) {
      anchor.after(...section("More Progression", "", `<div class="small-info" style="padding: 10px;">Scan ${esc(onlineId)} with Full Scan on
      <a href="/${encodeURIComponent(onlineId)}">their profile</a> to see their trophies per month,
      completion, games, platinums, 100% games and average rarity over time, and more.</div>`));
      return;
    }
    H.setOptions({ lang: { thousandsSep: "," } });
    const { games: games2, lists } = await load(profile2);
    const p = progression(games2, lists);
    if (!p.games.length) {
      anchor.after(...section("More Progression", "", `<div class="small-info" style="padding: 10px;">PlayStation Network gave no trophies with a date for ${esc(onlineId)}.</div>`));
      return;
    }
    const monthly = document.getElementById("monthlyActivity")?.closest(".box");
    for (const el of [monthly, monthly?.previousElementSibling]) if (el) el.style.display = "none";
    const trophiesSection = section("Trophies per Month", "Click a bar to see its games", '<div id="tcTrophies" style="height: 250px;"></div>');
    const gamesSection = section("Games Timeline", "", "");
    const charts = [
      ...trophiesSection,
      ...section("Completion Progression", "", '<div id="tcCompletion" style="height: 250px;"></div>'),
      ...section("Games, Platinums and 100% Games", "", '<div id="tcGames" style="height: 250px;"></div>'),
      ...section("Average PSN Trophy Rarity", "", '<div id="tcRarity" style="height: 250px;"></div>'),
      ...gamesSection
    ];
    const title = anchor.previousElementSibling;
    const block = document.createElement("div");
    block.className = "tc-block";
    const inside = document.createElement("div");
    inside.className = "tc-block-charts";
    title.before(block);
    block.append(inside);
    inside.append(title, anchor, ...charts);
    GM_addStyle(DROPDOWN_STYLES + TIMELINE_STYLES + GAMES_TIMELINE_STYLES + GAME_LIST_STYLES + RESET_STYLES + BLOCK_STYLES + COMPARE_STYLES + COMMON_STYLES + HEAD_TO_HEAD_STYLES);
    progressionChart.reflow();
    const completion = new H.Chart(options("tcCompletion", {
      yAxis: { title: { text: null }, max: 100, labels: { format: "{value}%" }, tickPixelInterval: 40 },
      tooltip: { ...TOOLTIP, valueDecimals: 2, valueSuffix: "%" },
      series: [{ ...line("Completion", p.completion, p.start, COLOR.line), type: "area" }]
    }));
    const trophies = new H.Chart(options("tcTrophies", {
      chart: { ...CHART, renderTo: "tcTrophies", type: "column", margin: [30, 0, 25, 60] },
      xAxis: { ...X_AXIS, ...columnExtremes(intervalFor(p.start, lastDay(p)), completion.xAxis[0].min, completion.xAxis[0].max) },
      legend: { ...LEGEND, reversed: true },
      // bronze to platinum
      yAxis: { title: { text: null }, min: 0, allowDecimals: false, labels: { format: "{value:,.0f}" }, tickPixelInterval: 40 },
      tooltip: { ...TOOLTIP, crosshairs: false },
      series: GRADES.map(([, name, color]) => ({ type: "column", name, color, data: [] }))
    }));
    const counts = new H.Chart(options("tcGames", {
      chart: { ...CHART, renderTo: "tcGames", margin: [30, 0, 25, 60] },
      legend: LEGEND,
      yAxis: { title: { text: null }, min: 0, allowDecimals: false, labels: { format: "{value:,.0f}" }, tickPixelInterval: 40 },
      tooltip: TOOLTIP,
      series: [
        line("Games", p.games, p.start, COLOR.games),
        line("Platinums", p.platinums, p.start, COLOR.platinums),
        line("100% Games", p.complete, p.start, COLOR.complete)
      ]
    }));
    const rarity = new H.Chart(options("tcRarity", {
      yAxis: { title: { text: null }, floor: 0, ceiling: 100, labels: { format: "{value}%" }, tickPixelInterval: 40 },
      tooltip: { ...TOOLTIP, valueDecimals: 2, valueSuffix: "%" },
      series: [line("Average rarity", p.rarity, p.start, COLOR.line)]
    }));
    const others = (await scannedProfiles()).filter((o) => o.accountId !== profile2.accountId && !o.hidden && o.games !== 0).sort((a, b) => a.onlineId.localeCompare(b.onlineId));
    const timeline = new Timeline(p, others.map((o) => o.onlineId), (days) => zoom.to(days?.[0], days?.[1]), (name) => void compare(name));
    block.prepend(...timeline.nodes);
    moveAbove(block, ["Trophies by Time", "Trophies by Day"]);
    const played = playedGames(games2, lists);
    const link = gameLinks(onlineId, played);
    addYearRates(H, block, played, link);
    const gamesTimeline = new GamesTimeline(played, timeAxis(completion), link, (min, max) => {
      zoom.to(min, max);
      timeline.zoomed(min, max);
    });
    gamesSection[0].append(gamesTimeline.controls);
    gamesSection[1].append(gamesTimeline.element);
    for (const el of title.querySelectorAll("*")) {
      if (el.textContent.trim().toLowerCase().startsWith(ZOOM_NOTE.toLowerCase())) el.classList.add("tc-hidden");
    }
    const resetZoom = () => {
      zoom.to();
      timeline.zoomed();
    };
    for (const bar of [title, ...charts.filter((el) => el.matches(".title"))]) bar.append(resetButton(resetZoom));
    const trophyGames = new TrophyGames(H, trophies, trophiesSection[1], link, (min, max) => gamesBetween(games2, lists, min, max));
    trophyGames.reset(fillTrophies(H, trophies, trophiesSection[0], p));
    const zoom = new LinkedZoom(H, (min, max, byChart) => {
      trophyGames.reset(fillTrophies(H, trophies, trophiesSection[0], p, min, max), min, max);
      fitY(completion, min, max, { percent: true });
      fitY(counts, min, max);
      fitY(rarity, min, max, { percent: true });
      gamesTimeline.show(timeAxis(completion));
      comparison?.fit(min, max);
      block.classList.toggle("tc-zoomed", min != null);
      if (byChart) timeline.zoomed(min, max);
    });
    const single = [progressionChart, trophies, completion, counts, rarity];
    zoom.add(single);
    let comparison = null;
    let common = null;
    let picked = "";
    const compare = async (name) => {
      picked = name;
      let other = others.find((o) => o.onlineId === name);
      const theirs = other && await load(other);
      const theirP = other && theirs && progression(theirs.games, theirs.lists, other.scannedAt);
      if (!theirP?.games.length) other = void 0;
      if (picked !== name) return;
      if (comparison) {
        zoom.remove(comparison.charts);
        comparison.remove();
        comparison = null;
      }
      common?.remove();
      common = null;
      inside.classList.toggle("tc-hidden", Boolean(other));
      if (other && theirs && theirP) {
        comparison = new Comparison(H, block, [
          { name: profile2.onlineId, scannedAt: profile2.scannedAt, p: progression(games2, lists, profile2.scannedAt) },
          { name: other.onlineId, scannedAt: other.scannedAt, p: theirP }
        ], resetZoom);
        zoom.add(comparison.charts);
        const theirGames = playedGames(theirs.games, theirs.lists);
        common = new CommonGames(block, comparison.players, [played, theirGames], [link, gameLinks(other.onlineId, theirGames)]);
      } else for (const chart of single) chart.reflow();
      timeline.compare(comparison?.players);
      zoom.refresh();
    };
  }
  function addYearRates(H, target, played, link) {
    const rates = yearRates(played);
    if (!rates.length) return;
    const [title, box] = section("Completion Rate by Year Started", "Click a year to see its games", '<div id="tcYearRates" style="height: 275px;"></div>');
    target.before(title, box);
    const bars = (name, color, count) => ({
      type: "column",
      name,
      color,
      stacking: null,
      groupPadding: 0.1,
      pointPadding: 0.04,
      maxPointWidth: 40,
      dataLabels: { enabled: true, format: "{point.count}", crop: false, overflow: "none", allowOverlap: true, style: { fontSize: "10px", fontWeight: "normal", color: "#555", textOutline: "none" } },
      data: rates.map((r) => ({ y: r.started ? 100 * count(r) / r.started : null, count: count(r), started: r.started }))
    });
    const chart = new H.Chart(options("tcYearRates", {
      chart: { ...CHART, renderTo: "tcYearRates", type: "column", zoomType: null, margin: [42, 0, 38, 60] },
      legend: LEGEND,
      xAxis: { ...X_AXIS, type: "category", categories: rates.map((r) => `${r.year}<br/>of ${r.started}`) },
      yAxis: { title: { text: null }, min: 0, max: 100, labels: { format: "{value}%" }, tickPixelInterval: 40 },
      tooltip: {
        animation: false,
        shared: true,
        headerFormat: "",
        pointFormat: '<span style="color: {series.color}">●</span> {series.name}: <b>{point.count} of {point.started}</b> ({point.y:.0f}%)<br/>'
      },
      series: [bars("Platinum", COLOR.platinums, (r) => r.platinums), bars("100%", COLOR.complete, (r) => r.complete)]
    }));
    let opened = null;
    const list = new GameList(link, () => open(null));
    box.append(list.element);
    const open = (year) => {
      opened = year;
      chart.xAxis[0].removePlotBand("open");
      if (year == null) return list.close();
      list.showYear(year, gamesOfYear(played, year));
      const i = rates.findIndex((r) => r.year === year);
      chart.xAxis[0].addPlotBand({ ...OPEN_BAND, from: i - 0.5, to: i + 0.5 });
    };
    onColumnClick(chart, (value) => {
      const rate = rates[Math.round(value)];
      if (rate?.started) open(rate.year === opened ? null : rate.year);
    });
  }
  var OPEN_BAND = { id: "open", color: "rgba(51, 98, 145, .12)" };
  function onColumnClick(chart, clicked) {
    let pressedAt = 0;
    chart.container.addEventListener("mousedown", (e) => {
      pressedAt = e.clientX;
    }, true);
    chart.container.addEventListener("click", (e) => {
      const at = chart.container.getBoundingClientRect();
      const x = e.clientX - at.left;
      if (x < chart.plotLeft || e.clientY - at.top < LEGEND_ROW || Math.abs(e.clientX - pressedAt) >= DRAG_MIN) return;
      clicked(chart.xAxis[0].toValue(x));
    });
  }
  var TrophyGames = class {
    /** `gamesIn` gives the games with trophies on the days from min to max. */
    constructor(H, chart, box, link, gamesIn) {
      this.H = H;
      this.chart = chart;
      this.gamesIn = gamesIn;
      this.list = new GameList(link, () => this.close());
      box.append(this.list.element);
      onColumnClick(chart, (value) => this.click(value));
    }
    H;
    chart;
    gamesIn;
    opened = null;
    columns = null;
    visible = [-Infinity, Infinity];
    list;
    /** The chart shows other bars now. */
    reset(columns2, min = -Infinity, max = Infinity) {
      this.close();
      this.columns = columns2;
      this.visible = [min, max];
    }
    close() {
      this.opened = null;
      this.chart.xAxis[0].removePlotBand("open");
      this.list.close();
    }
    click(value) {
      if (!this.columns?.data.bronze.length) return;
      const { interval, data } = this.columns;
      const half = PER[interval].width / 2;
      const distance = (start2) => Math.abs(middleOf(start2, interval) - value);
      const start = data.bronze.map(([day]) => day).reduce((a, b) => distance(b) < distance(a) ? b : a);
      if (start === this.opened) return this.close();
      const games2 = distance(start) <= half + DAY2 ? this.gamesIn(Math.max(start, this.visible[0]), Math.min(periodEnd(start, interval), this.visible[1])) : [];
      if (!games2.length) return;
      this.close();
      this.opened = start;
      this.chart.xAxis[0].addPlotBand({ ...OPEN_BAND, from: middleOf(start, interval) - half, to: middleOf(start, interval) + half });
      this.list.showPeriod(this.H.dateFormat(PER[interval].tooltipDate, start), games2);
    }
  };
  function moveAbove(target, titles) {
    const heads = [...document.querySelectorAll("h3")].filter((h) => titles.includes(h.textContent.trim()));
    let parent = target.parentElement;
    while (parent && !heads.every((h) => parent.contains(h))) parent = parent.parentElement;
    if (!heads.length || !parent) return;
    const blockOf = (el) => {
      while (el.parentElement !== parent) el = el.parentElement;
      return el;
    };
    const place = blockOf(target);
    const blocks = /* @__PURE__ */ new Set();
    for (const head of heads) {
      const block = blockOf(head);
      if (block === place) return;
      blocks.add(block);
      if (block.matches(".title") && block.nextElementSibling?.matches(".box")) blocks.add(block.nextElementSibling);
    }
    place.before(...blocks);
  }
  function timeAxis(chart) {
    const { min, max, tickPositions, ticks } = chart.xAxis[0];
    return { min, max, ticks: tickPositions.map((at) => ({ at, label: ticks[at]?.label?.textStr ?? "" })) };
  }
  function fillTrophies(H, chart, title, p, min, max) {
    const c = columns(p, min ?? p.start, max ?? lastDay(p));
    GRADES.forEach(([grade], i) => {
      chart.series[i].options.pointRange = PER[c.interval].width;
      chart.series[i].setData(c.data[grade].map(([start, y]) => ({ x: middleOf(start, c.interval), y, name: H.dateFormat(PER[c.interval].tooltipDate, start) })), false);
    });
    if (min != null && max != null) {
      const x = columnExtremes(c.interval, min, max);
      if (x.min != null) chart.xAxis[0].setExtremes(x.min, x.max, false);
    }
    chart.tooltip.hide(0);
    chart.redraw();
    title.querySelector("h3").textContent = `Trophies per ${PER[c.interval].title}`;
    return c;
  }
  var BLOCK_STYLES = `
.tc-block { margin: 30px 0 10px; border: 2px solid #336291; background: #e7e7e7; }
.tc-block > .box { border-width: 0 0 2px; border-color: #cecfcf; }
.tc-block-charts { padding: 10px; }
`;
  var RESET_STYLES = `
.tc-block:not(.tc-zoomed) .tc-reset, .tc-block .tc-hidden { display: none; }
.shrink + .tc-reset, .no-shrink + .tc-reset { margin-left: 5px; }
`;

  // src/main.ts
  forgetOldValues();
  var page = readProfilePage();
  if (page) {
    GM_addStyle(STYLES);
    void new ScanBox(page).init();
  } else void continueScan();
  var statsPlayer = statsPagePlayer();
  if (statsPlayer) void addStatsCharts(statsPlayer);
  var advisor = advisorPlayer();
  if (advisor) improveAdvisor(advisor);
})();
