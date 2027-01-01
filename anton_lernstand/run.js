// ANTON Lernstand – Home Assistant add-on
// Reads learning progress from anton.app (read-only, via @udondan/anton)
// and publishes it to Home Assistant via MQTT discovery.

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import mqtt from 'mqtt';

const OPTIONS_FILE = process.env.OPTIONS_FILE ?? '/data/options.json';
const FIXTURE = process.env.ANTON_FIXTURE; // test mode: JSON file instead of anton.app
const BASE = 'anton_lernstand';
const DISCOVERY = 'homeassistant';
const AVAIL_TOPIC = `${BASE}/availability`;
const STATE_FILE = process.env.STATE_FILE ?? '/data/state.json'; // session + captcha pause, survives restarts
const CAPTCHA_PAUSE_H = [6, 12, 24]; // pause after captcha_required, growing on repeat
const CMD_TOPIC = `${BASE}/abruf/jetzt`; // button "Jetzt abrufen": one attempt, ignores the pause

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ── options ──────────────────────────────────────────────────────────────────
function loadOptions() {
  const o = JSON.parse(readFileSync(OPTIONS_FILE, 'utf-8'));
  if (!FIXTURE && !/^\S{4,}$/.test(o.login_code ?? '')) {
    throw new Error('Option "login_code" fehlt oder ist ungültig.');
  }
  return {
    loginCode: String(o.login_code ?? '').trim(),
    group: o.group ? String(o.group).trim() : undefined,
    intervalMin: Math.min(1440, Math.max(15, Number(o.scan_interval_minutes) || 60)),
    timelineDays: Math.min(365, Math.max(7, Number(o.timeline_days) || 90)),
    diagnose: o.diagnose === true,
    deviceId: String(o.device_id ?? '').trim(),
  };
}

// ── MQTT credentials from the Supervisor ─────────────────────────────────────
async function mqttConfig() {
  if (process.env.MQTT_URL) return { url: process.env.MQTT_URL };
  const res = await fetch('http://supervisor/services/mqtt', {
    headers: { Authorization: `Bearer ${process.env.SUPERVISOR_TOKEN}` },
  });
  if (!res.ok) throw new Error(`MQTT-Dienst nicht verfügbar (HTTP ${res.status})`);
  const { data } = await res.json();
  return {
    url: `${data.ssl ? 'mqtts' : 'mqtt'}://${data.host}:${data.port}`,
    username: data.username,
    password: data.password,
  };
}

// ── data source ──────────────────────────────────────────────────────────────
let anton = null;
let mode = null; // 'child' (code of a learner account) or 'parent' (family group)

// Analysis functions of @udondan/anton (not exported via the package entry, loaded by file path).
async function analysisLib() {
  const base = new URL('./node_modules/@udondan/anton/dist/', import.meta.url);
  const [an, act] = await Promise.all([import(new URL('analysis.js', base)), import(new URL('activity.js', base))]);
  return { getWeeklySummary: an.getWeeklySummary, projectToSubjectName: an.projectToSubjectName, getSubjectSummary: act.getSubjectSummary, getActivityTimeline: act.getActivityTimeline };
}

function weekMonday() {
  const now = new Date();
  const day = now.getUTCDay();
  now.setUTCDate(now.getUTCDate() + (day === 0 ? -6 : 1 - day));
  return isoDate(now);
}

// ── persistent state (no login code stored, only its hash) ───────────────────
const codeHash = (code) => createHash('sha256').update(String(code)).digest('hex').slice(0, 16);
function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf-8')) || {}; } catch { return {}; }
}
function saveState(st) {
  try { writeFileSync(STATE_FILE, JSON.stringify(st)); } catch (err) { log('Status-Datei nicht schreibbar:', err.message); }
}
const state = loadState();

// Reuse the stored session; log in only if there is none or the token was rejected.
async function childEvents(opts) {
  const h = codeHash(opts.loginCode);
  const dev = codeHash(DEVICE_LOG_ID);
  const cached = state.session && state.session.code === h && (state.session.device ?? dev) === dev ? state.session : null;
  if (cached) {
    try {
      return { session: cached, events: await ownEvents(cached) };
    } catch (err) {
      if (!err.tokenInvalid) throw err;
      log('Gespeicherter Token abgelaufen – neue Anmeldung.');
    }
  }
  const s = await login(opts.loginCode);
  if (state.finishUser !== s.logId) { // other account: start counting again
    state.finishUser = s.logId;
    delete state.finishCount;
  }
  state.session = { code: h, device: dev, logId: s.logId, authToken: s.authToken, displayName: s.displayName };
  saveState(state);
  log('Angemeldet, Token gespeichert.');
  return { session: state.session, events: await ownEvents(state.session) };
}

async function login(code) {
  const body = {
    deviceLogId: DEVICE_LOG_ID,
    isDebug: false,
    useAuthToken: true,
    authToken: 'noStoredAuthTokenFound',
    path: '/../server-apis-db2/apis/login/step1/step1',
    params: { value: code, checkCaptcha: false },
  };
  const r = await fetch('https://d-apis-db.anton.app/?p=login/step1/step1', { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
  const s = await r.json().catch(() => null);
  if (s && s.status === 'captcha_required') {
    const e = new Error('ANTON verlangt ein Captcha – Anmeldung pausiert');
    e.captcha = true;
    throw e;
  }
  if (s && s.status === 'error_blocked') {
    const e = new Error('ANTON blockiert Anmeldungen von dieser Internet-Adresse – Anmeldung pausiert');
    e.captcha = true; // same handling: pause, never retry right away
    e.blocked = true;
    throw e;
  }
  if (s && s.status === 'error_invalid_device') {
    const e = new Error('Geräte-ID wird von ANTON abgelehnt – Option device_id prüfen');
    e.config = true;
    throw e;
  }
  if (!r.ok || !s || s.status !== 'ok' || typeof s.logId !== 'string' || !s.authToken) {
    const st = s && typeof s.status === 'string' && s.status !== 'ok' ? `, ${s.status.slice(0, 40)}` : '';
    throw new Error(`Anmeldung fehlgeschlagen (HTTP ${r.status}${st}${s && s.message ? `, ${String(s.message).slice(0, 80)}` : ''})`);
  }
  return s;
}

async function ownEvents(session) {
  const res = await subscribe(session.logId, { 'params[authToken]': session.authToken, authToken: session.authToken });
  const d = res.data;
  if (res.status !== 200 || !d || d.error === true || !Array.isArray(d.events)) {
    if (d && /authToken/i.test(String(d.message ?? ''))) {
      const e = new Error('Token abgelaufen');
      e.tokenInvalid = true;
      throw e;
    }
    throw new Error(`Ereignisse nicht abrufbar (HTTP ${res.status}${d && d.message ? `, ${String(d.message).slice(0, 80)}` : ''})`);
  }
  return d.events;
}

// anton.app can change its (unofficial) API without an error: the request still works, but the
// events are missing or look different and every value would silently become 0.
// ANTON never deletes finished levels, so fewer than before means the format has changed.
export function checkEvents(events, finish, before = 0) {
  if (finish.length === 0 && before > 0) {
    throw new Error(`Antwort ohne Lernergebnisse (${events.length} Ereignisse, zuletzt ${before} Ergebnisse) – ANTON-Schnittstelle geändert?`);
  }
  if (finish.length < before * 0.5) {
    throw new Error(`Nur ${finish.length} statt ${before} Lernergebnisse – ANTON-Schnittstelle geändert?`);
  }
  const last = [...finish].sort((a, b) => (a.created < b.created ? -1 : 1)).slice(-20);
  const broken = last.filter((e) => !e.puid || Number.isNaN(Date.parse(e.created)) || !Number.isFinite(Number(e.total ?? NaN)) || !Number.isFinite(Number(e.corrects ?? NaN)));
  if (last.length && broken.length === last.length) {
    throw new Error('Lernergebnisse ohne Aufgaben oder Treffer – ANTON-Schnittstelle geändert?');
  }
}

async function fetchChildMode(opts, session, events) {
  const lib = await analysisLib();
  const finish = events.filter((e) => e.event === 'finishLevel' && typeof e.created === 'string');
  checkEvents(events, finish, state.finishCount ?? 0);
  if (finish.length !== state.finishCount) {
    state.finishCount = finish.length;
    saveState(state);
  }
  const name = session.displayName || 'Kind';
  const since = isoDate(addDays(new Date(), -opts.timelineDays));
  const monday = weekMonday();
  const prevMonday = isoDate(addDays(new Date(`${monday}T00:00:00Z`), -7));
  const weekly = lib.getWeeklySummary(name, monday, finish, new Set());
  const prev = lib.getWeeklySummary(name, prevMonday, finish, new Set());
  return [{
    id: session.logId,
    name,
    weekly,
    prev,
    subjects: lib.getSubjectSummary(name, finish).subjects,
    timeline: lib.getActivityTimeline(name, finish.filter((e) => e.created.slice(0, 10) >= since), since),
    extra: buildExtra(finish, weekly, prev, lib.projectToSubjectName),
  }];
}

// Detection on top of the library: development vs. last week, topics to repeat, last 14 days.
const MIN_LEVELS = 5; // levels per week needed for a comparison
const REPEAT_BELOW = 0.75; // accuracy below this marks a topic for repetition
function buildExtra(finish, weekly, prev, subjectName) {
  const acc = (evs) => {
    const t = evs.reduce((s, e) => s + (Number(e.total) || 0), 0);
    return t > 0 ? evs.reduce((s, e) => s + (Number(e.corrects) || 0), 0) / t : null;
  };

  // development
  let entwicklung = 'zu wenig Daten';
  const dq = (weekly.averageAccuracy - prev.averageAccuracy) * 100;
  if (weekly.levelsCompleted >= MIN_LEVELS && prev.levelsCompleted >= MIN_LEVELS) {
    entwicklung = dq >= 5 ? 'besser' : dq <= -5 ? 'schlechter' : 'gleich';
  }

  // topics to repeat (last 30 days, latest attempt per level)
  const since30 = isoDate(addDays(new Date(), -30));
  const latest = new Map();
  for (const e of finish) {
    if (e.created.slice(0, 10) < since30) continue;
    const p = latest.get(e.puid);
    if (!p || e.created > p.created) latest.set(e.puid, e);
  }
  const byTopic = new Map();
  for (const e of latest.values()) {
    const key = e.blockTitle || e.levelTitle || e.puid;
    if (!byTopic.has(key)) byTopic.set(key, []);
    byTopic.get(key).push(e);
  }
  const themen = [...byTopic.entries()]
    .map(([thema, evs]) => ({
      thema,
      fach: subjectName(String(evs[0].puid).split('/')[0]),
      quote: Math.round((acc(evs) ?? 0) * 100),
      level: evs.length,
      zuletzt: evs.map((e) => e.created).sort().pop().slice(0, 10),
    }))
    .filter((t) => t.quote < REPEAT_BELOW * 100)
    .sort((a, b) => a.quote - b.quote)
    .slice(0, 6);

  // last 14 days
  const perDay = new Map();
  for (const e of finish) {
    const d = e.created.slice(0, 10);
    const r = perDay.get(d) ?? { min: 0, level: 0, c: 0, t: 0 };
    r.min += (Number(e.duration) || 0) / 60;
    r.level += 1;
    r.c += Number(e.corrects) || 0;
    r.t += Number(e.total) || 0;
    perDay.set(d, r);
  }
  const tage = [];
  for (let i = 13; i >= 0; i--) {
    const d = isoDate(addDays(new Date(), -i));
    const r = perDay.get(d);
    tage.push({ datum: d, min: r ? Math.round(r.min) : 0, level: r ? r.level : 0, quote: r && r.t ? Math.round((r.c / r.t) * 100) : null });
  }

  return {
    entwicklung,
    entwicklung_attrs: {
      quote_diff: Math.round(dq * 10) / 10,
      lernzeit_diff_min: minutes(weekly.totalDurationSeconds) - minutes(prev.totalDurationSeconds),
      level_diff: weekly.levelsCompleted - prev.levelsCompleted,
      mindest_level: MIN_LEVELS,
    },
    themen,
    tage,
  };
}

async function fetchData(opts) {
  if (FIXTURE) return JSON.parse(readFileSync(FIXTURE, 'utf-8'));

  if (mode !== 'parent') {
    const { session, events } = await childEvents(opts);
    const isParent = events.some((e) => e.event === 'isGroupMember');
    if (!isParent) {
      if (mode !== 'child') log('Kinder-Konto erkannt – Lernstand wird direkt aus diesem Konto gelesen.');
      mode = 'child';
      return fetchChildMode(opts, session, events);
    }
    log('Eltern-Konto mit Familiengruppe erkannt.');
    mode = 'parent';
  }

  if (!anton) {
    const { Anton } = await import('@udondan/anton');
    anton = new Anton({ loginCode: opts.loginCode, groupName: opts.group });
    await anton.connect();
    log('Bei anton.app angemeldet.');
  }
  const since = isoDate(addDays(new Date(), -opts.timelineDays));
  const children = anton.listChildren({ groupName: opts.group });
  const out = [];
  for (const c of children) {
    const args = { childName: c.displayName, groupName: opts.group };
    out.push({
      id: c.publicId,
      name: c.displayName,
      weekly: await anton.getWeeklySummary(args),
      subjects: (await anton.getSubjectSummary(args)).subjects,
      timeline: await anton.getActivityTimeline({ ...args, since }),
    });
  }
  return out;
}

// ── diagnose (logs only structure and status, never code, token or names) ──
// anton.app counts logins per device and asks for a CAPTCHA after too many. The built-in ID is shared
// by every installation of @udondan/anton, so an own ID from a browser (localStorage `deviceLogId`
// of anton.app) is strongly recommended. anton.app rejects made-up IDs (error_invalid_device).
const BUILTIN_DEVICE_ID = 'D-YT8Q-uusgorxroQWveIBP2afCCXK3pYR';
const DEVICE_ID_PATTERN = /^D-[A-Za-z0-9]{4}-[A-Za-z0-9]{27}$/;
let DEVICE_LOG_ID = BUILTIN_DEVICE_ID;
const HEADERS = {
  'Content-Type': 'application/json',
  Accept: '*/*',
  Origin: 'https://anton.app',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.91 Safari/537.36',
  'Accept-Language': 'de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7',
};

function describe(label, httpStatus, data) {
  const d = data && typeof data === 'object' ? data : {};
  const ev = Array.isArray(d.events) ? d.events : null;
  const evTypes = ev ? [...new Set(ev.map((e) => e.event))].slice(0, 15) : null;
  log(
    `[Diagnose] ${label}: HTTP ${httpStatus}`,
    JSON.stringify({
      keys: Object.keys(d).slice(0, 25),
      status: d.status ?? null,
      error: d.error ?? null,
      message: typeof d.message === 'string' ? d.message.slice(0, 120) : null,
      events: ev ? ev.length : null,
      eventTypes: evTypes,
      groupMemberEvents: ev ? ev.filter((e) => e.event === 'isGroupMember').length : null,
    }),
  );
}

async function subscribe(logId, extra = {}) {
  const p = new URLSearchParams({
    path: 'subscribe',
    'params[logId]': logId,
    'params[filter][name]': 'subscribeUser',
    'params[inserted]': '1970-01-01',
    'params[readOnly]': 'true',
    deviceLogId: DEVICE_LOG_ID,
    ...extra,
  });
  const r = await fetch(`https://apis-db-logger-s-lb-2.anton.app/apisLogger/subscribe/?${p}`, { headers: HEADERS });
  let data = null;
  try { data = await r.json(); } catch { /* not json */ }
  return { status: r.status, data };
}

async function diagnose(opts) {
  log('[Diagnose] Start – Code, Token und Namen werden nicht ausgegeben.');
  const body = {
    deviceLogId: DEVICE_LOG_ID,
    isDebug: false,
    useAuthToken: true,
    authToken: 'noStoredAuthTokenFound',
    path: '/../server-apis-db2/apis/login/step1/step1',
    params: { value: opts.loginCode, checkCaptcha: false },
  };
  const r = await fetch('https://d-apis-db.anton.app/?p=login/step1/step1', { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
  let s = null;
  try { s = await r.json(); } catch { /* not json */ }
  describe('1 Login', r.status, s);
  if (!s || typeof s !== 'object') return;
  log(`[Diagnose] 1 Login: logId vorhanden=${typeof s.logId === 'string'} (Präfix ${typeof s.logId === 'string' ? s.logId.slice(0, 2) : '-'}), authToken vorhanden=${typeof s.authToken === 'string' && s.authToken.length > 0}, grade=${s.grade ?? '-'}`);
  if (typeof s.logId !== 'string') return;

  const a = await subscribe(s.logId);
  describe('2 Ereignisse ohne Token', a.status, a.data);
  const b = await subscribe(s.logId, { 'params[authToken]': s.authToken, authToken: s.authToken });
  describe('3 Ereignisse mit Token', b.status, b.data);
}

// ── helpers ──────────────────────────────────────────────────────────────────
const isoDate = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const minutes = (s) => Math.round((Number(s) || 0) / 60);
const pct = (x) => Math.round((Number(x) || 0) * 1000) / 10;
const slug = (s) =>
  String(s)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '') || 'x';

const TREND_DE = {
  improving: 'besser',
  declining: 'schlechter',
  stable: 'gleich',
  insufficient_data: 'zu wenig Daten',
};

// Build the list of sensors for one child. Every entry: key, name, value, extra discovery fields.
function sensorsFor(child) {
  const w = child.weekly ?? {};
  const t = child.timeline ?? {};
  const days = t.dailyActivity ?? [];
  const today = isoDate(new Date());
  const todayRow = days.find((d) => d.date === today);
  const last = days.length ? days[days.length - 1].date : null;
  const daysSince = last ? Math.round((Date.parse(today) - Date.parse(last)) / 86400000) : null;

  const list = [
    { key: 'heute_lernzeit', name: 'Lernzeit heute', value: minutes(todayRow?.durationSeconds), unit: 'min', icon: 'mdi:timer-outline' },
    { key: 'heute_level', name: 'Level heute', value: todayRow?.levelsCompleted ?? 0, icon: 'mdi:check-circle-outline' },
    { key: 'woche_lernzeit', name: 'Lernzeit Woche', value: minutes(w.totalDurationSeconds), unit: 'min', icon: 'mdi:timer-sand' },
    { key: 'woche_level', name: 'Level Woche', value: w.levelsCompleted ?? 0, icon: 'mdi:format-list-checks' },
    { key: 'woche_sterne', name: 'Sterne Woche', value: w.starsEarned ?? 0, icon: 'mdi:star', attrs: { max: w.starsMax ?? 0 } },
    { key: 'woche_trefferquote', name: 'Trefferquote Woche', value: pct(w.averageAccuracy), unit: '%', icon: 'mdi:bullseye-arrow',
      attrs: { faecher: w.subjectsCovered ?? [], zugewiesen: w.assignedLevelsCompleted ?? 0, selbst_gewaehlt: w.selfDirectedLevelsCompleted ?? 0, woche_ab: w.weekStartAt } },
    { key: 'serie', name: 'Lernserie', value: t.currentStreak ?? 0, unit: 'd', icon: 'mdi:fire', attrs: { laengste_serie: t.longestStreak ?? 0 } },
    { key: 'aktive_tage', name: `Aktive Tage (${child.timelineDays ?? 90} T.)`, value: t.activeDays ?? 0, unit: 'd', icon: 'mdi:calendar-check',
      attrs: { luecken: (t.gaps ?? []).slice(-5) } },
    { key: 'letzte_aktivitaet', name: 'Zuletzt gelernt', value: last, device_class: 'date', icon: 'mdi:calendar-clock' },
    { key: 'tage_ohne_lernen', name: 'Tage ohne Lernen', value: daysSince, unit: 'd', icon: 'mdi:calendar-remove' },
  ];

  if (child.prev && child.extra) {
    const p = child.prev;
    const x = child.extra;
    list.push(
      { key: 'vorwoche_lernzeit', name: 'Lernzeit Vorwoche', value: minutes(p.totalDurationSeconds), unit: 'min', icon: 'mdi:timer-sand-complete' },
      { key: 'vorwoche_level', name: 'Level Vorwoche', value: p.levelsCompleted ?? 0, icon: 'mdi:format-list-checks' },
      { key: 'vorwoche_trefferquote', name: 'Trefferquote Vorwoche', value: pct(p.averageAccuracy), unit: '%', icon: 'mdi:bullseye' },
      { key: 'entwicklung', name: 'Entwicklung', value: x.entwicklung, icon: 'mdi:trending-up', attrs: x.entwicklung_attrs },
      { key: 'wiederholen', name: 'Themen zum Wiederholen', value: x.themen.length, icon: 'mdi:book-refresh', attrs: { themen: x.themen, grenze_prozent: REPEAT_BELOW * 100 } },
      { key: 'verlauf', name: 'Verlauf 14 Tage', value: x.tage.reduce((s, d) => s + d.min, 0), unit: 'min', icon: 'mdi:chart-bar', attrs: { tage: x.tage } },
    );
  }

  for (const s of child.subjects ?? []) {
    list.push({
      key: `fach_${slug(s.subject)}`,
      name: `Trefferquote ${s.subjectName || s.subject}`,
      value: pct(s.averageAccuracy),
      unit: '%',
      icon: 'mdi:school-outline',
      attrs: {
        trend: TREND_DE[s.trend] ?? s.trend,
        level_gesamt: s.totalLevelsCompleted,
        sterne_schnitt: Math.round((s.averageStars ?? 0) * 10) / 10,
        lernzeit_gesamt_min: minutes(s.totalDurationSeconds),
        sitzungen_kuerzlich: s.recentSessions,
      },
    });
  }
  return list;
}

// ── MQTT publishing ──────────────────────────────────────────────────────────
const announced = new Set();

function publishChild(client, child) {
  const cid = slug(child.id);
  const dev = {
    identifiers: [`${BASE}_${cid}`],
    name: `ANTON ${child.name}`,
    manufacturer: 'anton.app (inoffiziell)',
    model: 'Lernstand',
  };
  for (const s of sensorsFor(child)) {
    const uid = `${BASE}_${cid}_${s.key}`;
    const stateTopic = `${BASE}/${cid}/${s.key}`;
    if (!announced.has(uid)) {
      const cfg = {
        name: s.name,
        unique_id: uid,
        object_id: `anton_${slug(child.name)}_${s.key}`,
        state_topic: `${stateTopic}/state`,
        json_attributes_topic: `${stateTopic}/attr`,
        availability_topic: AVAIL_TOPIC,
        icon: s.icon,
        device: dev,
      };
      if (s.unit) {
        cfg.unit_of_measurement = s.unit;
        cfg.state_class = 'measurement';
      }
      if (s.device_class) cfg.device_class = s.device_class;
      client.publish(`${DISCOVERY}/sensor/${uid}/config`, JSON.stringify(cfg), { retain: true });
      announced.add(uid);
    }
    client.publish(`${stateTopic}/state`, s.value == null ? 'None' : String(s.value), { retain: true });
    client.publish(`${stateTopic}/attr`, JSON.stringify(s.attrs ?? {}), { retain: true });
  }
}

function publishService(client, ok, message, stateValue, at) {
  const uid = `${BASE}_abruf`;
  if (!announced.has(uid)) {
    client.publish(
      `${DISCOVERY}/sensor/${uid}/config`,
      JSON.stringify({
        name: 'ANTON Abruf',
        unique_id: uid,
        object_id: 'anton_abruf',
        state_topic: `${BASE}/abruf/state`,
        json_attributes_topic: `${BASE}/abruf/attr`,
        availability_topic: AVAIL_TOPIC,
        icon: 'mdi:cloud-sync-outline',
        device: { identifiers: [BASE], name: 'ANTON Lernstand', manufacturer: 'anton.app (inoffiziell)', model: 'Add-on' },
      }),
      { retain: true },
    );
    announced.add(uid);
  }
  client.publish(`${BASE}/abruf/state`, stateValue ?? (ok ? 'ok' : 'fehler'), { retain: true });
  // pause_bis is always present (null = no pause), so templates and checks find the attribute
  const attr = { zeitpunkt: at, meldung: message, pause_bis: state.pauseUntil ?? null };
  attr.geraete_id = DEVICE_LOG_ID === BUILTIN_DEVICE_ID ? 'eingebaut (geteilt)' : 'eigene';
  client.publish(`${BASE}/abruf/attr`, JSON.stringify(attr), { retain: true });
}

function publishButton(client) {
  client.publish(
    `${DISCOVERY}/button/${BASE}_jetzt/config`,
    JSON.stringify({
      name: 'ANTON Jetzt abrufen',
      unique_id: `${BASE}_jetzt`,
      object_id: 'anton_jetzt_abrufen',
      command_topic: CMD_TOPIC,
      payload_press: 'PRESS',
      availability_topic: AVAIL_TOPIC,
      icon: 'mdi:cloud-refresh',
      device: { identifiers: [BASE], name: 'ANTON Lernstand', manufacturer: 'anton.app (inoffiziell)', model: 'Add-on' },
    }),
    { retain: true },
  );
}

// ── main loop ────────────────────────────────────────────────────────────────
async function main() {
  const opts = loadOptions();
  if (opts.deviceId) {
    if (DEVICE_ID_PATTERN.test(opts.deviceId)) {
      DEVICE_LOG_ID = opts.deviceId;
      log('Eigene Geräte-ID wird verwendet.');
    } else {
      log('Option device_id hat das falsche Format (erwartet D-XXXX-…, 27 Zeichen nach dem zweiten Bindestrich) – eingebaute ID wird verwendet.');
    }
  } else {
    log('Hinweis: keine eigene Geräte-ID gesetzt – die eingebaute ID teilen sich alle Installationen (Captcha-Gefahr). Siehe Dokumentation, Option device_id.');
  }
  // A captcha pause belongs to the device ID it happened with. After switching to another ID
  // (e.g. from the shared built-in one to an own one) one attempt is allowed again.
  const devKey = codeHash(DEVICE_LOG_ID);
  const pauseDev = state.pauseDevice ?? codeHash(BUILTIN_DEVICE_ID); // pauses of 2026.12.5/6 came from the built-in ID
  if (state.pauseUntil && pauseDev !== devKey) {
    log('Geräte-ID geändert – Captcha-Pause der alten ID aufgehoben.');
    delete state.pauseUntil;
    delete state.captchaCount;
    delete state.pauseDevice;
    delete state.pauseReason;
    saveState(state);
  }
  if (opts.diagnose && !FIXTURE && !(state.pauseUntil && Date.now() < Date.parse(state.pauseUntil))) {
    try {
      await diagnose(opts);
    } catch (err) {
      const msg = (err && err.message) || String(err);
      log('[Diagnose] Abbruch:', opts.loginCode ? msg.split(opts.loginCode).join('***') : msg);
    }
  }
  const mc = await mqttConfig();
  const client = mqtt.connect(mc.url, {
    username: mc.username,
    password: mc.password,
    clientId: `${BASE}_${Math.random().toString(16).slice(2, 8)}`,
    will: { topic: AVAIL_TOPIC, payload: 'offline', retain: true, qos: 1 },
  });
  await new Promise((resolve, reject) => {
    client.once('connect', resolve);
    client.once('error', reject);
  });
  log(`MQTT verbunden (${mc.url}). Intervall ${opts.intervalMin} min.`);
  client.publish(AVAIL_TOPIC, 'online', { retain: true, qos: 1 });
  publishButton(client);

  let lastData = null;
  let lastReport = null; // result of the last real fetch
  const report = (ok, message, stateValue) => {
    lastReport = { ok, message, stateValue, at: new Date().toISOString() };
    publishService(client, ok, message, stateValue, lastReport.at);
  };
  // HA restart: re-announce discovery and states when HA comes back online.
  client.subscribe(`${DISCOVERY}/status`);
  client.on('message', (topic, payload) => {
    if (topic === `${DISCOVERY}/status` && payload.toString() === 'online' && lastData) {
      log('Home Assistant online – Discovery wird erneut gesendet.');
      announced.clear();
      client.publish(AVAIL_TOPIC, 'online', { retain: true, qos: 1 });
      publishButton(client);
      for (const c of lastData) publishChild(client, { ...c, timelineDays: opts.timelineDays });
      if (lastReport) publishService(client, lastReport.ok, lastReport.message, lastReport.stateValue, lastReport.at);
    }
  });

  let running = false;
  let configError = null; // rejected device ID: no further logins until the options change (restart)
  const cycle = async (force = false) => {
    if (running) return;
    if (force !== true && configError) {
      report(false, configError);
      return;
    }
    if (force !== true && state.pauseUntil && Date.now() < Date.parse(state.pauseUntil)) {
      report(false, `Anmeldung pausiert bis ${state.pauseUntil}`, state.pauseReason ?? 'captcha');
      return;
    }
    running = true;
    try {
      const data = await fetchData(opts);
      lastData = data;
      configError = null;
      if (state.pauseUntil || state.captchaCount) {
        log('Abruf klappt wieder – Captcha-Pause beendet.');
        delete state.pauseUntil;
        delete state.captchaCount;
        delete state.pauseDevice;
        delete state.pauseReason;
        saveState(state);
      }
      for (const c of data) publishChild(client, { ...c, timelineDays: opts.timelineDays });
      report(true, `${data.length} Kind(er) aktualisiert`);
      log(`Aktualisiert: ${data.length} Kind(er).`);
    } catch (err) {
      anton = null; // force fresh login next time
      const msg = (err && err.message) || String(err);
      // never log the login code
      const safe = opts.loginCode ? msg.split(opts.loginCode).join('***') : msg;
      if (err && err.captcha) {
        const n = Math.min((state.captchaCount ?? 0), CAPTCHA_PAUSE_H.length - 1);
        state.captchaCount = (state.captchaCount ?? 0) + 1;
        state.pauseUntil = new Date(Date.now() + CAPTCHA_PAUSE_H[n] * 3600000).toISOString();
        state.pauseDevice = codeHash(DEVICE_LOG_ID);
        state.pauseReason = err.blocked ? 'gesperrt' : 'captcha';
        delete state.session;
        saveState(state);
        log(`${safe} – keine Anmeldeversuche bis ${state.pauseUntil}.`);
        report(false, safe.slice(0, 250), err.blocked ? 'gesperrt' : 'captcha');
      } else {
        if (err && err.config) {
          delete state.session;
          configError = safe.slice(0, 250);
        }
        log('Fehler beim Abruf:', safe);
        report(false, safe.slice(0, 250));
      }
    } finally {
      running = false;
    }
  };

  // button "Jetzt abrufen": exactly one attempt, even during a captcha pause
  client.subscribe(CMD_TOPIC);
  client.on('message', (topic) => {
    if (topic !== CMD_TOPIC) return;
    log('Abruf per Knopf ausgelöst (Captcha-Pause wird dafür übersprungen).');
    cycle(true);
  });

  await cycle();
  if (process.env.ANTON_ONCE) {
    client.end(false, () => process.exit(0));
    return;
  }
  setInterval(cycle, opts.intervalMin * 60000);

  const stop = () => {
    log('Beende …');
    client.publish(AVAIL_TOPIC, 'offline', { retain: true, qos: 1 }, () => client.end(false, () => process.exit(0)));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (!process.env.ANTON_TEST) {
  main().catch((err) => {
    log('Startfehler:', err.message);
    process.exit(1);
  });
}
