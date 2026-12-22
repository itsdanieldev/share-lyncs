// Lyncs — 동승자가 로그인 없이 차에서 듣는 노래의 가사를 보는 페이지
//
//  소유자 아이폰 Spotify(CarPlay) ─▶ Spotify 서버 ─▶ Lyncs 클라우드 함수(1초 캐시)
//                                                        ─▶ [이 페이지, ?room=KEY] ─▶ LRCLIB 가사 + 싱크
//
//  ?room=KEY 가 없으면 소유자 화면: 처음 한 번 Spotify 연결 → 동승자용 QR 코드
//  위치 보간: 받은위치 + 경과시간 × 재생속도  (PC 위젯과 같은 방식)
//  테스트:   ?mock 을 붙이면 Spotify 없이 가짜 재생으로 화면을 확인할 수 있다

"use strict";

const $ = (id) => document.getElementById(id);

const FN = "https://ptvtjsbykjcgtgrpdvuj.supabase.co/functions/v1/lyncs";
const SCOPES = "user-read-currently-playing user-read-playback-state";
const BASE_URL = location.origin + location.pathname; // 쿼리 없는 주소 = Spotify Redirect URI
const PARAMS = new URLSearchParams(location.search);
const ROOM = PARAMS.get("room") || "";
const MOCK = PARAMS.has("mock");
// 설정 링크(#setup=CODE)로 열면 코드를 기억하고 주소창에서는 지운다. 처음 연결할 때만 필요
const HASH_SETUP = new URLSearchParams(location.hash.slice(1)).get("setup") || "";
if (HASH_SETUP) {
  sessionStorage.setItem("lyncs.setup", HASH_SETUP);
  history.replaceState(null, "", location.pathname + location.search);
}
const POLL_PLAYING_MS = 2000; // 사이사이는 보간하므로 2초면 충분 (무료 사용량 아끼기)
const POLL_PAUSED_MS = 5000;
const CURRENT_LINE_AT = 0.38; // 현재 줄을 가사 영역 위에서 38% 지점에
const PRELUDE_MIN = 3;
const IDLE_MS = 5000; // 컨트롤 자동 숨김
const BROWSE_MS = 6000; // 손으로 가사를 넘긴 뒤 이만큼 지나면 다시 현재 줄을 따라간다
const REDUCED_MOTION = matchMedia("(prefers-reduced-motion: reduce)").matches;

const st = {
  trackId: null,
  track: null, // {id, title, artist, artists, album, duration, art}
  basePos: 0,
  rate: 0,
  baseAt: performance.now(),
  mode: "none", // synced | plain | none
  lines: [],
  els: [],
  current: -2,
  offset: parseFloat(localStorage.getItem("lyncs.offset") || "0"),
  bgFront: "bgA",
  pollTimer: 0,
  retryTimer: 0,
  browseUntil: 0, // 사용자가 스크롤 중이면 그때까지 자동 따라가기를 멈춘다
  touching: false,
};

// =====================================================================
// 소유자: Spotify 연결 (PKCE — 비밀키 없이 로그인하고, 받은 코드는 Lyncs 함수가 보관)
// =====================================================================
const owner = {
  get clientId() { return localStorage.getItem("lyncs.clientId") || ""; },
  set clientId(v) { localStorage.setItem("lyncs.clientId", v); },
  get key() { return localStorage.getItem("lyncs.ownerKey") || ""; },
  set key(v) { localStorage.setItem("lyncs.ownerKey", v); },
  get room() { return localStorage.getItem("lyncs.room") || ""; },
  set room(v) { localStorage.setItem("lyncs.room", v); },
};

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function callFn(body) {
  const r = await fetch(FN, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `서버 오류 ${r.status}`);
  return j;
}

async function startLogin() {
  const clientId = $("clientId").value.trim();
  if (!/^[0-9a-f]{32}$/i.test(clientId)) {
    $("setupError").textContent = "Client ID는 영문과 숫자 32자리예요. 대시보드에서 다시 복사해 주세요.";
    return;
  }
  const setupCode = $("setupCode").value.trim();
  if (!owner.key && !setupCode) {
    $("setupError").textContent = "설정 코드를 넣어 주세요. 처음 연결할 때만 필요해요.";
    return;
  }
  owner.clientId = clientId;
  sessionStorage.setItem("lyncs.setup", setupCode);
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  sessionStorage.setItem("lyncs.verifier", verifier);
  const q = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: BASE_URL,
    code_challenge_method: "S256",
    code_challenge: challenge,
    scope: SCOPES,
  });
  location.assign(`https://accounts.spotify.com/authorize?${q}`);
}

// Spotify 로그인에서 돌아왔을 때 (?code=...) → Lyncs 함수에 연결 정보 저장
async function finishLoginIfReturning() {
  const err = PARAMS.get("error");
  const code = PARAMS.get("code");
  if (!err && !code) return false;
  history.replaceState(null, "", BASE_URL); // 주소창에서 code 지우기
  if (err) throw new Error(err === "access_denied" ? "Spotify 연결을 취소했어요." : `Spotify 오류: ${err}`);
  const res = await callFn({
    action: "connect",
    client_id: owner.clientId,
    code,
    code_verifier: sessionStorage.getItem("lyncs.verifier") || "",
    redirect_uri: BASE_URL,
    owner_key: owner.key || undefined,
    setup_code: owner.key ? undefined : sessionStorage.getItem("lyncs.setup") || "",
  }).catch((e) => {
    throw new Error(e.message === "already_connected"
      ? "이미 다른 기기에서 연결되어 있어요. 처음 연결한 기기에서 다시 연결해 주세요."
      : e.message === "bad_setup_code"
        ? "설정 코드가 맞지 않아요. 받은 설정 링크로 다시 열어 주세요."
        : `연결하지 못했어요: ${e.message}`);
  });
  sessionStorage.removeItem("lyncs.setup");
  owner.key = res.owner_key;
  owner.room = res.room_key;
  return true;
}

// =====================================================================
// 재생 정보 (동승자: Lyncs 함수에서 받음)
// =====================================================================
async function fetchPlayback() {
  if (MOCK) return mockPlayback();
  const sent = performance.now();
  const r = await fetch(`${FN}?room=${encodeURIComponent(ROOM)}`);
  const recv = performance.now();
  const j = await r.json().catch(() => ({}));
  if (r.status === 403) throw new Error("bad_room");
  if (r.status === 404) throw new Error("not_connected");
  if (!r.ok) throw new Error(j.error || `서버 오류 ${r.status}`);
  // 서버가 응답한 순간 기준 위치이므로, 오가는 시간의 절반만큼 이미 진행됐다고 본다
  return { ...j, recvAt: (sent + recv) / 2 };
}

let mockStart = performance.now();
function mockPlayback() {
  return {
    is_playing: true,
    progress_ms: performance.now() - mockStart,
    recvAt: performance.now(),
    item: {
      id: "",
      name: "밤편지",
      duration_ms: 253000,
      artists: [{ name: "아이유" }],
      album: { name: "Palette", images: [] },
    },
  };
}

async function poll() {
  clearTimeout(st.pollTimer);
  let next = POLL_PLAYING_MS;
  try {
    const p = await fetchPlayback();
    applyPlayback(p);
    if (!p.is_playing) next = POLL_PAUSED_MS;
  } catch (e) {
    next = 5000;
    if (e.message === "bad_room") {
      localStorage.removeItem("lyncs.viewRoom"); // 링크가 바뀌었으니 기억한 방도 지운다
      return showStatus("이 링크는 더 이상 쓸 수 없어요", "소유자에게 새 QR 코드를 받아 주세요");
    }
    if (e.message === "not_connected") {
      showStatus("아직 Spotify가 연결되지 않았어요", "소유자가 Lyncs에서 Spotify를 연결하면 자동으로 시작돼요");
    } else if (!st.track) {
      showStatus("연결하지 못했어요", "인터넷 연결을 확인해 주세요. 자동으로 다시 시도할게요");
    }
  }
  if (document.visibilityState === "visible") st.pollTimer = setTimeout(poll, next);
}

function applyPlayback(p) {
  const it = p.item;
  if (!it) {
    st.rate = 0;
    if (st.trackId !== null) {
      st.trackId = null;
      st.track = null;
      renderTrack();
    }
    if (!st.track) showStatus("재생 중인 노래가 없어요", "Spotify에서 노래를 틀면 가사가 여기에 나와요");
    return;
  }

  const artists = (it.artists || it.show && [it.show] || []).map((a) => a.name);
  const track = {
    id: it.id || `${it.name}|${artists[0]}`,
    spotifyId: it.id || "",
    title: it.name,
    artist: artists[0] || "",
    artists: artists.join(", "),
    album: it.album?.name || "",
    duration: (it.duration_ms || 0) / 1000,
    art: (it.album?.images || it.images || [])[0]?.url || "",
    url: it.url || "",
    isrc: it.isrc || "",
    trackNumber: it.track_number || null,
    totalTracks: it.album?.total_tracks || null,
    albumType: it.album?.album_type || "",
    albumUrl: it.album?.url || "",
    releaseDate: it.album?.release_date || "",
    releasePrecision: it.album?.release_date_precision || "day",
  };

  // 위치 갱신: 작은 오차(0.25초 미만)는 무시해서 줄이 앞뒤로 떨리지 않게
  const pos = (p.progress_ms || 0) / 1000 + (performance.now() - p.recvAt) / 1000 * (p.is_playing ? 1 : 0);
  const predicted = position();
  const changed = track.id !== st.trackId;
  if (changed || !p.is_playing !== !st.rate || Math.abs(pos - predicted) > 0.25) {
    st.basePos = pos;
    st.baseAt = performance.now();
  }
  st.rate = p.is_playing ? 1 : 0;

  if (changed) {
    st.trackId = track.id;
    st.track = track;
    renderTrack();
    loadLyrics(track);
    if (!$("info").hidden) renderInfo(); // 정보 화면을 연 채로 곡이 바뀌면 새 곡으로
  }
}

function position() {
  let p = st.basePos + ((performance.now() - st.baseAt) / 1000) * st.rate;
  const dur = st.track?.duration || 0;
  if (dur) p = Math.min(p, dur);
  return Math.max(0, p);
}

// =====================================================================
// 가사 (LRCLIB) — PC 버전 lyrics_source.py / lrc.py 와 같은 규칙
// =====================================================================
const LRCLIB = "https://lrclib.net/api";

function norm(s) {
  return (s || "").toLowerCase().replace(/\(.*?\)|\[.*?\]/g, "").replace(/[^\p{L}\p{N}]/gu, "");
}

// "Through the Night (밤편지)" → ["throughthenight", "밤편지"],  "IU(아이유)" → ["iu", "아이유"]
// 한국 Spotify 계정은 한글 이름을, LRCLIB 에는 영어+괄호 한글 이름이 많아서 양쪽을 다 비교한다
function variants(s) {
  const v = new Set();
  const full = norm(s);
  if (full) v.add(full);
  for (const m of (s || "").matchAll(/\((.*?)\)|\[(.*?)\]/g)) {
    const x = norm(m[1] || m[2]);
    if (x && !/^(feat|ft|with|prod)/.test(x)) v.add(x);
  }
  return [...v];
}

function nameMatch(a, b, exact, partial) {
  let best = 0;
  for (const x of variants(a)) for (const y of variants(b)) {
    if (x === y) return exact;
    if (Math.min(x.length, y.length) >= 2 && (x.includes(y) || y.includes(x))) best = partial;
  }
  return best;
}

// 후보 가사가 지금 곡과 얼마나 맞는지. 제목이 전혀 안 맞으면 -1 (절대 고르지 않음)
function score(rec, t) {
  const title = nameMatch(rec.trackName, t.title, 30, 15);
  if (!title) return -1;
  let s = title + (rec.syncedLyrics ? 50 : rec.plainLyrics ? 10 : 0);
  s += nameMatch(rec.artistName, t.artist, 20, 10);
  if (t.duration) s -= Math.min(100, Math.max(0, Math.abs((rec.duration || 0) - t.duration) - 2) * 5);
  return s;
}

async function lrclib(path, params) {
  const r = await fetch(`${LRCLIB}${path}?${new URLSearchParams(params)}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`LRCLIB ${r.status}`);
  return r.json();
}

async function searchCandidates(t) {
  const out = [];
  const add = (list) => { for (const r of list || []) if (r && !out.some((o) => o.id === r.id)) out.push(r); };
  add([await lrclib("/get", {
    track_name: t.title, artist_name: t.artist, album_name: t.album, duration: Math.round(t.duration),
  })]);
  add(await lrclib("/search", { track_name: t.title, artist_name: t.artist }));
  add(await lrclib("/search", { track_name: t.title })); // 아티스트 표기가 달라도 찾도록 제목만으로도
  add(await lrclib("/search", { q: `${t.artist} ${t.title}` }));
  return out;
}

function pickBest(candidates, t) {
  let best = null, bestScore = -Infinity;
  for (const c of candidates) {
    const sc = score(c, t);
    if (sc > bestScore) { best = c; bestScore = sc; }
  }
  return bestScore >= 60 ? best : null; // 제목 일치 + 가사 있음 정도는 되어야 채택
}

// 같은 곡의 영어 이름 (한국 계정에서 한글로 올 때 한 번 더 찾기 위해)
async function englishNames(t) {
  if (MOCK || !t.spotifyId) return null;
  const r = await fetch(`${FN}?room=${encodeURIComponent(ROOM)}&en=${encodeURIComponent(t.spotifyId)}`);
  if (!r.ok) return null;
  const j = await r.json();
  const en = { ...t, title: j.name || t.title, artist: j.artist || t.artist, album: j.album || t.album };
  return en.title !== t.title || en.artist !== t.artist ? en : null;
}

async function findLyrics(t) {
  const key = `lyncs.ly.${t.id}`;
  const cached = localStorage.getItem(key);
  if (cached) return JSON.parse(cached);

  let best = pickBest(await searchCandidates(t), t);
  if (!best) {
    const en = await englishNames(t).catch(() => null);
    if (en) best = pickBest(await searchCandidates(en), en);
  }
  const rec = best
    ? { synced: best.syncedLyrics || "", plain: best.plainLyrics || "", instrumental: !!best.instrumental }
    : { none: true };
  try { localStorage.setItem(key, JSON.stringify(rec)); } catch { /* 저장공간 부족: 캐시 없이 진행 */ }
  return rec;
}

function parseLrc(text) {
  if (!text) return [];
  let offset = 0;
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const s = raw.trim();
    const off = s.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i);
    if (off) { offset = parseInt(off[1], 10) / 1000; continue; }
    const re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/y;
    const stamps = [];
    let m, end = 0; // 실패한 exec 는 lastIndex 를 0으로 되돌리므로 끝 위치를 따로 기억
    while ((m = re.exec(s))) {
      stamps.push(+m[1] * 60 + +m[2] + (m[3] ? +m[3].padEnd(3, "0").slice(0, 3) / 1000 : 0));
      end = re.lastIndex;
    }
    if (!stamps.length) continue;
    const lyric = s.slice(end).replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, "").trim();
    for (const t of stamps) out.push({ t: Math.max(0, t - offset), text: lyric });
  }
  return out.sort((a, b) => a.t - b.t);
}

async function loadLyrics(track) {
  clearTimeout(st.retryTimer);
  showLoading();
  let rec;
  try {
    rec = await findLyrics(track);
  } catch {
    if (st.trackId !== track.id) return;
    showStatus("가사를 불러오지 못했어요", "인터넷에 연결되면 자동으로 다시 불러올게요");
    st.retryTimer = setTimeout(() => st.trackId === track.id && loadLyrics(track), 8000);
    return;
  }
  if (st.trackId !== track.id) return; // 그 사이 곡이 바뀜

  if (rec.instrumental) return showStatus("♪ 연주곡", "");
  const synced = parseLrc(rec.synced);
  if (synced.length) {
    if (synced[0].t >= PRELUDE_MIN) synced.unshift({ t: 0, text: "" });
    return setLines("synced", synced);
  }
  if (rec.plain) {
    return setLines("plain", rec.plain.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((text) => ({ t: 0, text })));
  }
  showStatus("이 곡은 가사가 등록되어 있지 않아요", "");
}

// =====================================================================
// 화면
// =====================================================================
function renderTrack() {
  const t = st.track;
  $("song").textContent = t ? t.title : "";
  $("artist").textContent = t ? t.artists : "";
  if (t?.art) {
    $("cover").src = t.art;
    const back = st.bgFront === "bgA" ? "bgB" : "bgA";
    $(back).onload = () => { $(back).classList.add("on"); $(st.bgFront).classList.remove("on"); st.bgFront = back; };
    $(back).src = t.art;
  } else {
    $("cover").removeAttribute("src");
    $("bgA").classList.remove("on");
    $("bgB").classList.remove("on");
  }
}

function setLines(mode, lines) {
  st.mode = mode;
  st.lines = lines;
  st.current = -2;
  $("status").hidden = true;
  const ol = $("lines");
  ol.classList.toggle("plain", mode === "plain");
  ol.innerHTML = "";
  st.els = lines.map((ln) => {
    const li = document.createElement("li");
    if (ln.text) li.textContent = ln.text;
    else { li.textContent = "♪ ♪ ♪"; li.classList.add("gap"); }
    ol.appendChild(li);
    return li;
  });
  st.browseUntil = 0;
  $("follow").hidden = true;
  padLines();
  $("viewport").scrollTop = 0;
}

// 첫 줄도 현재 줄 위치(38%)까지, 마지막 줄도 그 위치까지 올라올 수 있게 위아래 여백
function padLines() {
  const vh = $("viewport").clientHeight;
  const ol = $("lines");
  ol.style.paddingTop = `${Math.round(vh * CURRENT_LINE_AT)}px`;
  ol.style.paddingBottom = `${Math.round(vh * (1 - CURRENT_LINE_AT))}px`;
}

function browsing() {
  return st.touching || performance.now() < st.browseUntil;
}

// 손가락이나 휠로 가사를 넘기면 잠시 자동 스크롤을 멈춘다
function startBrowsing() {
  if (st.mode === "none") return;
  st.browseUntil = performance.now() + BROWSE_MS;
  $("follow").hidden = false;
}

function follow(smooth = true) {
  st.browseUntil = 0;
  st.touching = false;
  $("follow").hidden = true;
  scrollToCurrent(smooth);
}

function scrollToCurrent(smooth = true) {
  const target = st.els[Math.max(0, st.current)];
  if (!target) return;
  const vp = $("viewport");
  const top = target.offsetTop + target.offsetHeight / 2 - vp.clientHeight * CURRENT_LINE_AT;
  vp.scrollTo({ top: Math.max(0, top), behavior: smooth && !REDUCED_MOTION ? "smooth" : "auto" });
}

function clearLines() {
  st.mode = "none";
  st.lines = [];
  st.els = [];
  st.current = -2;
  $("lines").innerHTML = "";
}

function showStatus(main, sub) {
  clearLines();
  const s = $("status");
  s.hidden = false;
  s.classList.remove("loading");
  $("statusMain").textContent = main;
  $("statusSub").textContent = sub;
}

function showLoading() {
  clearLines();
  const s = $("status");
  s.hidden = false;
  s.classList.add("loading");
  $("statusMain").textContent = "";
  $("statusSub").textContent = "";
}

function lineIndexAt(pos) {
  const L = st.lines;
  if (st.mode === "plain") {
    const dur = st.track?.duration || 0;
    if (!dur || !L.length) return -1;
    return Math.max(0, Math.min(L.length - 1, Math.floor(((pos / dur - 0.08) / 0.84) * L.length)));
  }
  let lo = 0, hi = L.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (L[mid].t <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function highlight(idx) {
  if (idx === st.current) return;
  st.current = idx;
  st.els.forEach((el, i) => {
    el.classList.toggle("current", i === idx);
    el.classList.toggle("past", i < idx);
  });
  if (!browsing()) scrollToCurrent();
}

function frame() {
  const pos = position();
  if (st.mode !== "none") highlight(lineIndexAt(pos + st.offset));
  // 넘겨 보던 시간이 끝나면 현재 줄로 돌아간다
  if (st.browseUntil && !st.touching && performance.now() >= st.browseUntil) follow();
  const dur = st.track?.duration || 0;
  $("fill").style.width = dur ? `${(pos / dur) * 100}%` : "0";
  const sec = Math.floor(pos);
  $("time").textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  requestAnimationFrame(frame);
}

// =====================================================================
// 노래 정보 (Spotify 정보 + 작곡·작사는 MusicBrainz, 열 때만 찾아본다)
// =====================================================================
const MB = "https://musicbrainz.org/ws/2";
const CREDIT_ROLES = [["composer", "작곡"], ["lyricist", "작사"], ["writer", "작사·작곡"], ["arranger", "편곡"]];

function formatDate(d, precision) {
  const [y, m, day] = (d || "").split("-").map(Number);
  if (!y) return "";
  if (precision === "year" || !m) return `${y}년`;
  if (precision === "month" || !day) return `${y}년 ${m}월`;
  return `${y}년 ${m}월 ${day}일`;
}

function formatDuration(sec) {
  const s = Math.round(sec || 0);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// MusicBrainz 는 바쁘면 503 을 주므로 잠깐 쉬었다가 몇 번 더 시도한다 (초당 1회 제한)
async function mbGet(path) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${MB}${path}${path.includes("?") ? "&" : "?"}fmt=json`);
    if (r.status === 404) return null;
    if (r.ok) return r.json();
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  throw new Error("musicbrainz busy");
}

// ISRC(곡 고유 번호) → 녹음 → 작품(곡)의 작곡·작사가
async function findCredits(isrc) {
  const key = `lyncs.cr.${isrc}`;
  const cached = localStorage.getItem(key);
  if (cached) return JSON.parse(cached);
  const out = {};
  const add = (role, name) => { if (name && !(out[role] ||= []).includes(name)) out[role].push(name); };
  const hit = await mbGet(`/isrc/${encodeURIComponent(isrc)}?inc=work-rels+artist-rels`);
  const recs = hit?.recordings || [];
  for (const r of recs) for (const rel of r.relations || []) if (rel.type === "arranger") add("arranger", rel.artist?.name);
  const work = recs.flatMap((r) => r.relations || []).find((rel) => rel.type === "performance" && rel.work)?.work;
  if (work) {
    await new Promise((res) => setTimeout(res, 1100));
    const w = await mbGet(`/work/${work.id}?inc=artist-rels`);
    for (const rel of w?.relations || []) add(rel.type, rel.artist?.name);
  }
  try { localStorage.setItem(key, JSON.stringify(out)); } catch { /* 저장공간 부족 */ }
  return out;
}

function infoRow(label, value, muted = false) {
  const dt = document.createElement("dt");
  dt.textContent = label;
  const dd = document.createElement("dd");
  dd.textContent = value;
  if (muted) dd.classList.add("muted");
  $("infoList").append(dt, dd);
}

const ALBUM_TYPES = { single: "싱글", compilation: "컴필레이션", album: "앨범" };

function renderInfo() {
  const t = st.track;
  if (!t) { closeInfo(); return; }
  if (t.art) $("infoCover").src = t.art; else $("infoCover").removeAttribute("src");
  $("infoTitle").textContent = t.title;
  $("infoArtist").textContent = t.artists;
  $("infoList").innerHTML = "";
  if (t.album) infoRow(ALBUM_TYPES[t.albumType] || "앨범", t.album);
  const date = formatDate(t.releaseDate, t.releasePrecision);
  if (date) infoRow("발매일", date);
  if (t.trackNumber) infoRow("트랙", t.totalTracks ? `${t.trackNumber} / ${t.totalTracks}` : String(t.trackNumber));
  if (t.duration) infoRow("길이", formatDuration(t.duration));
  const link = $("infoSpotify");
  link.hidden = !t.url;
  if (t.url) link.href = t.url;
  $("infoCreditsNote").textContent = "";
  if (!t.isrc) return;

  infoRow("작곡·작사", "찾는 중…", true);
  const shownFor = t.id;
  findCredits(t.isrc).then((cr) => {
    if (st.track?.id !== shownFor || $("info").hidden) return;
    const rows = CREDIT_ROLES.filter(([role]) => cr[role]?.length);
    const list = $("infoList");
    list.lastChild.remove(); list.lastChild.remove(); // "찾는 중" 줄 지우기
    if (!rows.length) return infoRow("작곡·작사", "등록된 정보가 없어요", true);
    for (const [role, label] of rows) infoRow(label, cr[role].join(", "));
    $("infoCreditsNote").textContent = "작곡·작사 정보: MusicBrainz";
  }).catch(() => {
    if (st.track?.id !== shownFor || $("info").hidden) return;
    const dd = $("infoList").lastChild;
    dd.textContent = "지금은 불러오지 못했어요. 잠시 뒤 다시 열어 주세요";
  });
}

let infoReturnFocus = null;
function openInfo() {
  if (!st.track) return;
  infoReturnFocus = document.activeElement;
  $("info").hidden = false;
  renderInfo();
  $("infoClose").focus();
}

function closeInfo() {
  $("info").hidden = true;
  infoReturnFocus?.focus?.();
}

// ---------- 컨트롤 ----------
function setOffset(v) {
  st.offset = Math.round(v * 10) / 10;
  localStorage.setItem("lyncs.offset", String(st.offset));
  $("offset").textContent = `${st.offset > 0 ? "+" : ""}${st.offset.toFixed(1)}s`;
}

let idleTimer = 0;
function wake() {
  document.body.classList.remove("idle");
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add("idle"), IDLE_MS);
}

// 화면 꺼짐 방지 (차에서 계속 켜 두기)
let wakeLock = null;
async function keepScreenOn() {
  try {
    if ("wakeLock" in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => (wakeLock = null));
    }
  } catch { /* 배터리 절약 모드 등에서는 거부될 수 있음 */ }
}

function bindControls() {
  $("offMinus").addEventListener("click", () => setOffset(st.offset - 0.1));
  $("offPlus").addEventListener("click", () => setOffset(st.offset + 0.1));
  $("offset").addEventListener("click", () => setOffset(0));
  $("fullscreen").addEventListener("click", () => {
    const el = document.documentElement;
    if (document.fullscreenElement) document.exitFullscreen();
    else (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el);
  });
  for (const ev of ["pointerdown", "keydown"]) {
    document.addEventListener(ev, () => { wake(); keepScreenOn(); });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !$("player").hidden) { keepScreenOn(); poll(); }
  });
  window.addEventListener("resize", () => { padLines(); if (!browsing()) scrollToCurrent(false); });

  const vp = $("viewport");
  vp.addEventListener("touchstart", () => { st.touching = true; startBrowsing(); }, { passive: true });
  vp.addEventListener("touchend", () => { st.touching = false; startBrowsing(); }, { passive: true });
  vp.addEventListener("touchcancel", () => { st.touching = false; startBrowsing(); }, { passive: true });
  vp.addEventListener("wheel", startBrowsing, { passive: true });
  vp.addEventListener("keydown", (e) => { if (/Arrow|Page|Home|End|Space/.test(e.code)) startBrowsing(); });
  $("follow").addEventListener("click", () => follow());

  $("nowBtn").addEventListener("click", openInfo);
  $("infoClose").addEventListener("click", closeInfo);
  $("info").addEventListener("click", (e) => { if (e.target === $("info")) closeInfo(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("info").hidden) closeInfo(); });
}

// =====================================================================
// 시작
// =====================================================================
function forgetOwner() {
  for (const k of ["lyncs.ownerKey", "lyncs.room"]) localStorage.removeItem(k);
}

function showOnly(id) {
  for (const sec of ["setup", "taken", "owner", "player"]) $(sec).hidden = sec !== id;
}

function showSetup(message = "") {
  showOnly("setup");
  $("redirectUri").textContent = BASE_URL;
  $("clientId").value = owner.clientId;
  $("setupCode").value = sessionStorage.getItem("lyncs.setup") || "";
  $("setupCodeStep").hidden = !!owner.key; // 다시 연결할 때는 소유자 키로 충분
  $("setupError").textContent = message;
}

function roomUrl(room) {
  return `${BASE_URL}?room=${encodeURIComponent(room)}`;
}

function showOwner(message = "") {
  showOnly("owner");
  const url = roomUrl(owner.room);
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  $("qr").innerHTML = qr.createSvgTag({ cellSize: 8, margin: 0, scalable: true });
  $("roomLink").textContent = url;
  $("openHere").href = url;
  $("ownerError").textContent = message;
}

function showPlayer() {
  showOnly("player");
  showStatus("연결하는 중", "");
  wake();
  keepScreenOn();
  poll();
}

async function copy(btn, text) {
  try { await navigator.clipboard.writeText(text); btn.textContent = "복사됨"; }
  catch { btn.textContent = "직접 복사"; }
  setTimeout(() => (btn.textContent = "복사"), 2000);
}

function bindOwner() {
  $("login").addEventListener("click", startLogin);
  $("copyUri").addEventListener("click", () => copy($("copyUri"), BASE_URL));
  $("copyLink").addEventListener("click", () => copy($("copyLink"), roomUrl(owner.room)));
  // 아이폰 공유 시트(카카오톡, 메시지, AirDrop 등)로 보내기. 공유 시트가 없는 브라우저는 복사로 대신
  $("shareLink").addEventListener("click", async () => {
    const url = roomUrl(owner.room);
    if (navigator.share) {
      try {
        await navigator.share({ title: "Lyncs", text: "지금 차에서 나오는 노래 가사를 여기서 볼 수 있어요", url });
      } catch { /* 사용자가 공유를 취소함 */ }
      return;
    }
    const btn = $("shareLink");
    try { await navigator.clipboard.writeText(url); btn.textContent = "링크를 복사했어요. 메신저에 붙여 넣으세요"; }
    catch { btn.textContent = "아래 링크를 길게 눌러 복사하세요"; }
    setTimeout(() => (btn.textContent = "링크 보내기"), 3000);
  });
  $("reconnect").addEventListener("click", () => showSetup());
  // 실수로 누르지 않게 두 번 눌러야 해제 (확인 창 대신)
  let armTimer = 0;
  $("disconnect").addEventListener("click", async () => {
    const btn = $("disconnect");
    if (!btn.classList.contains("armed")) {
      btn.classList.add("armed");
      btn.textContent = "한 번 더 누르면 연결을 해제해요";
      armTimer = setTimeout(() => { btn.classList.remove("armed"); btn.textContent = "Spotify 연결 해제"; }, 4000);
      return;
    }
    clearTimeout(armTimer);
    btn.disabled = true;
    try {
      await callFn({ action: "disconnect", owner_key: owner.key });
      forgetOwner();
      showSetup("연결을 해제했어요. Lyncs 서버에 저장된 Spotify 연결 정보를 지웠어요. Spotify 계정 설정의 '앱 관리'에서 접근 권한도 제거할 수 있어요.");
    } catch (e) {
      $("ownerError").textContent = `연결을 해제하지 못했어요: ${e.message}`;
    } finally {
      btn.disabled = false;
      btn.classList.remove("armed");
      btn.textContent = "Spotify 연결 해제";
    }
  });
  $("rotate").addEventListener("click", async () => {
    $("rotate").disabled = true;
    try {
      owner.room = (await callFn({ action: "rotate", owner_key: owner.key })).room_key;
      showOwner("새 링크를 만들었어요. 동승자는 새 QR 코드를 찍어 주세요.");
    } catch (e) {
      $("ownerError").textContent = `링크를 바꾸지 못했어요: ${e.message}`;
    } finally {
      $("rotate").disabled = false;
    }
  });
}

async function main() {
  setOffset(st.offset);
  bindControls();
  bindOwner();
  requestAnimationFrame(frame);

  if (ROOM) localStorage.setItem("lyncs.viewRoom", ROOM); // 다음에 기본 주소로 열어도 이 방으로
  if (MOCK || ROOM) return showPlayer(); // 동승자 화면

  // 소유자 화면
  try {
    if (await finishLoginIfReturning()) return showOwner("Spotify를 연결했어요.");
  } catch (e) {
    return showSetup(e.message);
  }
  if (owner.key && owner.room) {
    // 링크가 바뀌었을 수 있으니 최신 키를 받아 온다
    try {
      owner.room = (await callFn({ action: "room", owner_key: owner.key })).room_key;
    } catch (e) {
      if (e.message === "not_connected" || e.message === "not_owner") {
        forgetOwner(); // 연결이 해제됐거나 다른 기기가 새로 연결함
        return showSetup();
      }
      /* 오프라인이면 저장된 값 사용 */
    }
    return showOwner();
  }
  // 예전에 링크로 들어왔던 동승자 기기: 기본 주소로 열어도 그 가사 화면으로 바로 간다
  const viewRoom = localStorage.getItem("lyncs.viewRoom");
  if (viewRoom) return location.replace(roomUrl(viewRoom));
  try {
    const { connected } = await fetch(`${FN}?status`).then((r) => r.json());
    connected ? showOnly("taken") : showSetup();
  } catch {
    showSetup("Lyncs 서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.");
  }
}

main();
