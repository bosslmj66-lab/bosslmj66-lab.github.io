/**
 * 하늘정원더파티 예약장부 — 견적서 웹앱 연동용 Google Apps Script
 * 사용법: 배포 -> 새 배포 -> 웹 앱 / 실행: 나 / 액세스: 모든 사용자
 * 배포 주소(/exec)를 index.html 의 SHEET_API_URL 에 넣으면 공유 장부가 됩니다.
 *
 * 2026-12-14 추가: 손님용 홍보 페이지용 실시간 예약 마감 조회
 *   - GET ?action=availability&date=YYYY-MM-DD → 그 날짜 시간대(1·2·3부)별 '예약된 홀' 목록만
 *   - 고객명·연락처·금액 등 개인정보는 절대 돌려주지 않는다(token 없이 열리는 유일한 장부 조회)
 *
 * 2026-12-11 추가: 직원용 비밀번호(token) 잠금
 *   - 예약실·출장 케이터링 웹앱은 요청마다 token(직원 비밀번호)을 보내야 한다.
 *   - token 이 없거나 틀리면 {ok:false, error:'unauthorized'} 만 돌려주고 시트는 읽지 않는다.
 *   - 비교는 SHA-256(소금 + token) 해시로만 하므로 소스에 비밀번호 평문이 남지 않는다.
 *   - 예외: 매일 브리핑을 넣는 외부 자동화의 saveBriefing 만 token 없이 허용(장부에는 접근 불가).
 *
 * 2026-12-10 추가: 웹앱의 보관 폴더·메뉴판 백업용 「보관함_백업」 탭
 *   - GET  ?action=archive → 저장된 백업 전체 {ok, archive:{키:값}, savedAt}
 *   - POST {action:'saveArchive', items:{키:값,...}} → 보낸 키만 덮어쓰기(다른 키 보존)
 *   - 셀 한도(5만 자) 때문에 4만 자씩 '키#1','키#2' 로 나눠 저장하고 읽을 때 합친다
 *
 * 2026-12-08 추가: 계약서·주간 행사표용 '예상인원' · '서비스·추가사항' 열(15·16번째) 추가
 *   - 기존 14열 데이터는 그대로 두고 머리글만 넓혀 쓰므로 안전하다
 *
 * 2026-12-07 추가: 📊 리뷰·브리핑 탭용 브리핑 저장/읽기
 *   - 시트 `브리핑` 에 섹션별 JSON 을 저장한다(workflows 가 매일 09:00/09:05 에 POST)
 *   - GET  ?action=briefing  → 저장된 브리핑 전체
 *   - POST {action:'saveBriefing', section:'calendar'|'daily', data:{...}}
 */
var SHEET_NAME = '예약장부';
var HEADERS = ['관리ID', '등록일시', '행사날짜', '시간(부)', '단독홀', '행사종류', '고객명', '연락처', '보증인원', '상차림', '상태', '메모', '최종견적(원)', '수정일시', '예상인원', '서비스·추가사항'];

var ARCHIVE_SHEET = '보관함_백업';
var ARCHIVE_HEADERS = ['키', '내용', '수정일시'];
var ARCHIVE_CHUNK = 40000;   // 셀 한도(50,000자) 안쪽으로 나눠 저장
var ARCHIVE_MAX = 900000;    // 한 번에 받는 백업 총 길이 상한

var BRIEFING_SHEET = '브리핑';
var BRIEFING_HEADERS = ['섹션', '내용', '수정일시'];
var BRIEFING_SECTIONS = ['calendar', 'daily'];

// ── 직원용 비밀번호(token) 잠금 ─────────────────────────────────
// token 은 SHA-256(ACCESS_SALT + token) 로만 비교한다. 평문은 여기에 두지 않는다.
var ACCESS_SALT = 'haneul-access-e970531fcf42';
var ACCESS_HASH = '58d84d815187983f034a4608c728de147dcbab08868e9616adf934397edf04d3';

function tokenOk_(t) {
  try {
    var v = String(t == null ? '' : t).trim();
    if (!v) return false;
    var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, ACCESS_SALT + v, Utilities.Charset.UTF_8);
    var hex = '';
    for (var i = 0; i < raw.length; i++) {
      var b = (raw[i] + 256) % 256;
      hex += (b < 16 ? '0' : '') + b.toString(16);
    }
    return hex === ACCESS_HASH;
  } catch (e) {
    return false;
  }
}

function unauthorized_() {
  return out_({ ok: false, error: 'unauthorized' });
}

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  try {
    if (ss.getSpreadsheetTimeZone() !== 'Asia/Seoul') ss.setSpreadsheetTimeZone('Asia/Seoul');
  } catch (e) {}
  var sh = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  var cur = sh.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  var same = true;
  for (var i = 0; i < HEADERS.length; i++) {
    if (String(cur[i]).trim() !== HEADERS[i]) { same = false; break; }
  }
  if (!same) {
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function briefingSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(BRIEFING_SHEET);
  if (!sh) {
    sh = ss.insertSheet(BRIEFING_SHEET);
    sh.getRange(1, 1, 1, BRIEFING_HEADERS.length).setValues([BRIEFING_HEADERS]);
    sh.setFrozenRows(1);
  } else if (String(sh.getRange(1, 1).getValue()) !== BRIEFING_HEADERS[0]) {
    sh.getRange(1, 1, 1, BRIEFING_HEADERS.length).setValues([BRIEFING_HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ── 보관함 백업 (보관 폴더·메뉴판 JSON) ────────────────────────────
function archiveSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(ARCHIVE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(ARCHIVE_SHEET);
    sh.getRange(1, 1, 1, ARCHIVE_HEADERS.length).setValues([ARCHIVE_HEADERS]);
    sh.setFrozenRows(1);
  } else if (String(sh.getRange(1, 1).getValue()) !== ARCHIVE_HEADERS[0]) {
    sh.getRange(1, 1, 1, ARCHIVE_HEADERS.length).setValues([ARCHIVE_HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function archiveRead_() {
  var sh = archiveSheet_();
  var last = sh.getLastRow();
  var out = {};
  var latest = '';
  if (last < 2) return { archive: out, savedAt: latest };
  var data = sh.getRange(2, 1, last - 1, ARCHIVE_HEADERS.length).getValues();
  var chunks = {};
  for (var i = 0; i < data.length; i++) {
    var rawKey = String(data[i][0] || '').trim();
    if (!rawKey) continue;
    var m = /^(.*)#(\d+)$/.exec(rawKey);
    var base = m ? m[1] : rawKey;
    var order = m ? Number(m[2]) : 1;
    if (!chunks[base]) chunks[base] = {};
    chunks[base][order] = String(data[i][1] || '');
    var ts = fmtTs_(data[i][2]);
    if (ts && ts > latest) latest = ts;
  }
  for (var key in chunks) {
    if (!Object.prototype.hasOwnProperty.call(chunks, key)) continue;
    var orders = Object.keys(chunks[key]).map(Number).sort(function (a, b) { return a - b; });
    var parts = [];
    for (var k = 0; k < orders.length; k++) parts.push(chunks[key][orders[k]]);
    try {
      out[key] = JSON.parse(parts.join(''));
    } catch (e) {
      out[key] = null;
    }
  }
  return { archive: out, savedAt: latest };
}

function saveArchive_(items) {
  var sh = archiveSheet_();
  var now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  var keep = {};
  var rows = [];
  var total = 0;
  for (var key in items) {
    if (!Object.prototype.hasOwnProperty.call(items, key)) continue;
    var name = String(key).trim();
    if (!name) continue;
    var json = JSON.stringify(items[key]);
    total += json.length;
    if (total > ARCHIVE_MAX) throw new Error('archive too large (' + total + '자)');
    keep[name] = true;
    var n = Math.max(1, Math.ceil(json.length / ARCHIVE_CHUNK));
    for (var c = 0; c < n; c++) {
      rows.push([n > 1 ? (name + '#' + (c + 1)) : name, json.substr(c * ARCHIVE_CHUNK, ARCHIVE_CHUNK), now]);
    }
  }
  var last = sh.getLastRow();
  var kept = [];
  if (last >= 2) {
    var old = sh.getRange(2, 1, last - 1, ARCHIVE_HEADERS.length).getValues();
    for (var i = 0; i < old.length; i++) {
      var rk = String(old[i][0] || '').trim();
      if (!rk) continue;
      var base = rk.replace(/#\d+$/, '');
      if (keep[base]) continue;
      kept.push([old[i][0], old[i][1], old[i][2]]);
    }
    sh.getRange(2, 1, last - 1, ARCHIVE_HEADERS.length).clearContent();
  }
  var all = kept.concat(rows);
  if (all.length) sh.getRange(2, 1, all.length, ARCHIVE_HEADERS.length).setValues(all);
  return { keys: Object.keys(keep), savedAt: now };
}

function fmt_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd');
  return v === null || v === undefined ? '' : String(v);
}

function fmtTs_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
  return v === null || v === undefined ? '' : String(v);
}

function rows_(sh) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  var data = sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
  var list = [];
  for (var i = 0; i < data.length; i++) {
    var r = data[i];
    var rowId = String(r[0]).trim();
    if (!rowId && String(r.join('')).trim() === '') continue;
    list.push({
      id: rowId || ('sheet_' + (i + 2)),
      createdAt: fmtTs_(r[1]),
      date: fmt_(r[2]),
      slot: String(r[3] || ''),
      hall: String(r[4] || ''),
      type: String(r[5] || ''),
      customer: String(r[6] || ''),
      phone: String(r[7] || ''),
      guests: Number(r[8]) || 0,
      deco: String(r[9] || ''),
      status: String(r[10] || ''),
      memo: String(r[11] || ''),
      estimate: Number(r[12]) || 0,
      updatedAt: fmtTs_(r[13]),
      expectedGuests: Number(r[14]) || 0,
      service: String(r[15] || '')
    });
  }
  return list;
}

// ── 브리핑 저장/읽기 ──────────────────────────────────────────────
function briefingRow_(sh, section) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var keys = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i][0]).trim() === section) return i + 2;
  }
  return 0;
}

function saveBriefing_(section, data) {
  var name = String(section || '').trim();
  if (BRIEFING_SECTIONS.indexOf(name) < 0) throw new Error('unknown section: ' + name);
  var json = JSON.stringify(data || {});
  if (json.length > 45000) json = JSON.stringify({ error: 'briefing too large', size: json.length });
  var sh = briefingSheet_();
  var now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  var row = briefingRow_(sh, name);
  var values = [[name, json, now]];
  if (row) sh.getRange(row, 1, 1, BRIEFING_HEADERS.length).setValues(values);
  else sh.getRange(sh.getLastRow() + 1, 1, 1, BRIEFING_HEADERS.length).setValues(values);
  return now;
}

function readBriefing_() {
  var sh = briefingSheet_();
  var last = sh.getLastRow();
  var merged = {};
  var latest = '';
  if (last >= 2) {
    var data = sh.getRange(2, 1, last - 1, BRIEFING_HEADERS.length).getValues();
    for (var i = 0; i < data.length; i++) {
      var section = String(data[i][0]).trim();
      if (BRIEFING_SECTIONS.indexOf(section) < 0) continue;
      var parsed = null;
      try {
        parsed = JSON.parse(String(data[i][1] || '{}'));
      } catch (e) {
        parsed = null;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      for (var key in parsed) {
        if (Object.prototype.hasOwnProperty.call(parsed, key)) merged[key] = parsed[key];
      }
      var ts = fmtTs_(data[i][2]);
      if (ts && ts > latest) latest = ts;
      merged[section] = merged[section] || {};
      merged[section].savedAt = ts;
    }
  }
  return { sections: merged, savedAt: latest };
}

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var action = String(params.action || '');
    var token = params.token || '';
    if (action === 'auth') {
      return tokenOk_(token) ? out_({ ok: true, auth: true, serverTime: new Date().toISOString() }) : unauthorized_();
    }
    // 손님용 홍보 페이지(promo.html)의 실시간 예약 마감 확인 — token 없이 허용하되
    // 돌려주는 것은 그 날짜의 시간대별 '예약된 홀' 뿐이다(개인정보는 절대 넣지 않는다).
    if (action === 'availability') return out_(avail_(params)); if (!tokenOk_(token)) return unauthorized_();
    if (action === 'briefing') {
      var brief = readBriefing_();
      return out_({ ok: true, briefing: brief.sections, savedAt: brief.savedAt, serverTime: new Date().toISOString() });
    }
    if (action === 'inquiries') return inqGet_(params); if (action === 'archive') {
      var arch = archiveRead_();
      return out_({ ok: true, archive: arch.archive, savedAt: arch.savedAt, serverTime: new Date().toISOString() });
    }
    return out_({ ok: true, bookings: rows_(sheet_()), serverTime: new Date().toISOString() });
  } catch (err) {
    return out_({ ok: false, error: String(err) });
  }
}

/* ── 실시간 예약 마감 (?action=availability&date=YYYY-MM-DD) ─────────────
 * 2026-12-14 추가. 손님용 홍보 페이지가 날짜를 고를 때 부른다.
 *   돌려주는 값: { ok:true, date:'2026-12-15',
 *                  booked:{ '1부 (11:30)':['gold','combo'], '2부 (15:00)':[], '3부 (18:30)':[] } }
 *   고객명·연락처·행사종류·금액·메모·관리ID 등은 어떤 경우에도 넣지 않는다.
 *   상태가 '취소'/'계약취소' 인 행은 예약 가능으로 본다.
 *   시간(부)을 읽을 수 없는 행(예: '출장')은 마감으로 치지 않고 건너뛴다. */
var AVAIL_SLOTS = ['1부 (11:30)', '2부 (15:00)', '3부 (18:30)'];
var AVAIL_HALLS = ['aria', 'violet', 'green', 'gold', 'combo'];
var AVAIL_CACHE_SEC = 60;

function avail_(params) {
  var date = String((params && params.date) || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: 'bad date' };
  var booked = {};
  for (var s = 0; s < AVAIL_SLOTS.length; s++) booked[AVAIL_SLOTS[s]] = [];

  // 같은 날짜를 여러 손님이 짧은 사이에 조회하므로 60초만 기억한다(시트 읽기 절약)
  var cache = null, cacheKey = 'avail_' + date;
  try {
    cache = CacheService.getScriptCache();
    var hit = cache.get(cacheKey);
    if (hit) {
      var parsed = JSON.parse(hit);
      if (parsed && parsed.booked) return { ok: true, date: date, booked: parsed.booked, cached: true };
    }
  } catch (e) { cache = null; }

  var sh = sheet_();
  var last = sh.getLastRow();
  if (last >= 2) {
    var data = sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
    for (var i = 0; i < data.length; i++) {
      var r = data[i];
      if (fmt_(r[2]) !== date) continue;                 // 행사날짜
      var status = String(r[10] == null ? '' : r[10]).trim(); // 상태
      if (status.indexOf('취소') >= 0) continue;          // 취소·계약취소는 예약 가능
      var slotKey = availSlotKey_(r[3]);                  // 시간(부)
      if (!slotKey) continue;
      var halls = availHalls_(r[4]);                      // 단독홀
      for (var h = 0; h < halls.length; h++) {
        if (booked[slotKey].indexOf(halls[h]) < 0) booked[slotKey].push(halls[h]);
      }
    }
  }
  if (cache) { try { cache.put(cacheKey, JSON.stringify({ booked: booked }), AVAIL_CACHE_SEC); } catch (e) {} }
  return { ok: true, date: date, booked: booked };
}

// '3부' · '3부 (18:30)' · '18:30' · '17시' → '3부 (18:30)' / 못 읽으면 ''
function availSlotKey_(v) {
  var s = String(v == null ? '' : v).trim();
  if (!s) return '';
  for (var i = 0; i < 3; i++) {
    if (s.indexOf((i + 1) + '부') >= 0) return AVAIL_SLOTS[i];
  }
  var m = /(\d{1,2})\s*(?::|시)/.exec(s);
  if (!m) return '';
  var hour = Number(m[1]);
  if (hour >= 10 && hour <= 13) return AVAIL_SLOTS[0];
  if (hour >= 14 && hour <= 16) return AVAIL_SLOTS[1];
  if (hour >= 17 && hour <= 21) return AVAIL_SLOTS[2];
  return '';
}

// '골드+그린 통합홀' → ['gold','green','combo'] / '전체' → 5곳 모두 / 못 읽으면 []
function availHalls_(v) {
  var s = String(v == null ? '' : v).trim();
  if (!s) return [];
  var out = [];
  function add(list) {
    for (var i = 0; i < list.length; i++) if (out.indexOf(list[i]) < 0) out.push(list[i]);
  }
  if (s.indexOf('전체') >= 0) return AVAIL_HALLS.slice();
  if (s.indexOf('아리아') >= 0) add(['aria']);
  if (s.indexOf('바이올렛') >= 0 || s.indexOf('바이오렛') >= 0) add(['violet']);
  if (s.indexOf('그린') >= 0) add(['green', 'combo']);
  if (s.indexOf('골드') >= 0) add(['gold', 'combo']);
  return out;
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var action = String(body.action || '');
    var token = body.token || ((e && e.parameter && e.parameter.token) || '');
    if (action === 'auth') {
      return tokenOk_(token) ? out_({ ok: true, auth: true, serverTime: new Date().toISOString() }) : unauthorized_();
    }
    // 매일 브리핑을 넣는 외부 자동화만 token 없이 허용(장부에는 접근하지 않는다)
    if (action !== 'saveBriefing' && !tokenOk_(token)) return unauthorized_();
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      if (action === 'saveBriefing') {
        var savedAt = saveBriefing_(body.section, body.data);
        return out_({ ok: true, section: String(body.section || ''), savedAt: savedAt });
      }
      if (action === 'saveArchive') {
        var archSaved = saveArchive_(body.items || {});
        return out_({ ok: true, keys: archSaved.keys, savedAt: archSaved.savedAt });
      }
      if (action === 'inquiryRead') return inqMark_(body); var sh = sheet_();
      if (action === 'delete') del_(sh, String(body.id || ''));
      else if (action === 'sync') {
        var syncConflicts = sync_(sh, body.bookings || []);
        if (syncConflicts && syncConflicts.length) {
          return out_({ ok: false, error: 'conflict', conflict: syncConflicts, bookings: rows_(sh), serverTime: new Date().toISOString() });
        }
      } else if (action === 'upsert' && body.booking) {
        var conflict = up_(sh, body.booking);
        if (conflict) return out_({ ok: false, error: 'conflict', conflict: conflict, serverTime: new Date().toISOString() });
      } else return out_({ ok: false, error: 'unknown action: ' + action });
      return out_({ ok: true, bookings: rows_(sh), serverTime: new Date().toISOString() });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return out_({ ok: false, error: String(err) });
  }
}

function find_(sh, id) {
  if (!id) return 0;
  var m = /^sheet_(\d+)$/.exec(id);
  if (m) return Number(m[1]);
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === id) return i + 2;
  }
  return 0;
}

// ── 예약 중복 검증 (2026-12-31) — 프런트 index.html 의 겹침 규칙과 같게 ──────
// 시간(부) 구간: 1부 11:30~14:00 · 2부 15:00~17:30 · 3부 18:30~21:00, 직접입력은 시각 파싱(기본 150분)
function bkSlotRange_(slot) {
  var s = String(slot == null ? '' : slot).trim();
  if (!s) return null;
  if (/^1\s*부/.test(s)) return [11 * 60 + 30, 14 * 60];
  if (/^2\s*부/.test(s)) return [15 * 60, 17 * 60 + 30];
  if (/^3\s*부/.test(s)) return [18 * 60 + 30, 21 * 60];
  var mRange = /(\d{1,2}):(\d{2})\s*[~\-–]\s*(\d{1,2}):(\d{2})/.exec(s);
  if (mRange) {
    var a = Number(mRange[1]) * 60 + Number(mRange[2]);
    var b = Number(mRange[3]) * 60 + Number(mRange[4]);
    return [a, b > a ? b : a + 150];
  }
  var mOne = /(\d{1,2}):(\d{2})/.exec(s);
  if (mOne) {
    var st = Number(mOne[1]) * 60 + Number(mOne[2]);
    return [st, st + 150];
  }
  return null;
}

// '골드엔젤+그린로즈 통합홀'·'통합' → 골드·그린 둘 다 차지, '골드엔젤홀' → 골드 ...
function bkHallKeys_(hall) {
  var h = String(hall == null ? '' : hall).trim();
  if (!h) return [];
  if (h.indexOf('통합') >= 0 || (h.indexOf('골드') >= 0 && h.indexOf('그린') >= 0)) return ['gold', 'green'];
  if (h.indexOf('골드') >= 0) return ['gold'];
  if (h.indexOf('그린') >= 0) return ['green'];
  if (h.indexOf('바이올렛') >= 0 || h.indexOf('퍼플') >= 0 || h.indexOf('바이오렛') >= 0) return ['violet'];
  if (h.indexOf('아리아') >= 0) return ['aria'];
  return [h];
}

// 출장(케이터링) 행은 홀 장부의 잠금·충돌과 무관하다
function bkIsCatering_(b) {
  var hall = String((b && b.hall) || '').trim();
  var slot = String((b && b.slot) || '').trim();
  return hall === '출장' || hall.indexOf('출장') === 0 || slot.indexOf('출장') >= 0;
}

// 두 예약이 같은 날짜·취소 아님·홀 겹침·시간 겹침이면 true
function bkIsConflict_(a, b) {
  if (!a || !b) return false;
  if (String(a.status || '').indexOf('취소') >= 0 || String(b.status || '').indexOf('취소') >= 0) return false;
  var dA = String(a.date || '').trim();
  var dB = String(b.date || '').trim();
  if (!dA || !dB || dA !== dB) return false;
  if (bkIsCatering_(a) || bkIsCatering_(b)) return false;
  var hA = bkHallKeys_(a.hall);
  var hB = bkHallKeys_(b.hall);
  var hallOverlap = false;
  for (var i = 0; i < hA.length; i++) { if (hB.indexOf(hA[i]) >= 0) { hallOverlap = true; break; } }
  if (!hallOverlap) return false;
  var rA = bkSlotRange_(a.slot);
  var rB = bkSlotRange_(b.slot);
  if (rA && rB) return rA[0] < rB[1] && rB[0] < rA[1];
  return String(a.slot || '').trim() === String(b.slot || '').trim();
}

function bkConflictInfo_(ex) {
  return {
    id: String(ex.id || ''), date: String(ex.date || ''), slot: String(ex.slot || ''),
    hall: String(ex.hall || ''), customer: String(ex.customer || ''), status: String(ex.status || '')
  };
}

// list 안에서 target 과 겹치는 첫 예약의 충돌 정보(없으면 null). 같은 id 는 자기 자신이라 건너뛴다.
function bkFindConflict_(list, target) {
  var targetId = String((target && target.id) || '').trim();
  for (var i = 0; i < list.length; i++) {
    var ex = list[i];
    if (!ex) continue;
    if (targetId && String(ex.id || '').trim() === targetId) continue;
    if (bkIsConflict_(ex, target)) return bkConflictInfo_(ex);
  }
  return null;
}

function up_(sh, b) {
  var id = String(b.id || ('bk_' + Date.now()));
  var row = find_(sh, id);
  // 같은 날짜·시간·홀(골드↔통합·그린↔통합 포함)에 취소 아닌 예약이 있으면 쓰지 않고 충돌 정보를 돌려준다
  var existing = rows_(sh);
  if (row) {
    // 수정 중인 바로 그 줄은 비교에서 뺀다 (id 가 sheet_N 인 경우 포함)
    existing = existing.filter(function (ex) { return String(ex.id) !== 'sheet_' + row; });
  }
  var conflict = bkFindConflict_(existing, { id: id, date: b.date || '', slot: b.slot || '', hall: b.hall || '', status: b.status || '' });
  if (conflict) return conflict;
  var now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  var isSheetId = id.indexOf('sheet_') === 0;
  var created = (row && !isSheetId) ? fmtTs_(sh.getRange(row, 2).getValue()) : (b.createdAt || now);
  var values = [[
    isSheetId ? ('bk_' + Date.now()) : id, created, b.date || '', b.slot || '', b.hall || '', b.type || '',
    b.customer || '', b.phone || '', Number(b.guests) || 0, b.deco || '',
    b.status || '', b.memo || '', Number(b.estimate) || 0, now,
    Number(b.expectedGuests) || 0, b.service || ''
  ]];
  if (row) sh.getRange(row, 1, 1, HEADERS.length).setValues(values);
  else sh.getRange(sh.getLastRow() + 1, 1, 1, HEADERS.length).setValues(values);
  return null;
}

function del_(sh, id) {
  var row = find_(sh, id);
  if (row) sh.deleteRow(row);
}

// 시트를 통째로 다시 쓴다. 다만 겹치는 예약은 들어오는 행을 거절하고, 겹치는 기존 시트 행은 지우지 않고 보존한다.
// 돌려주는 값: 거절한 충돌 정보 배열(없으면 []).
function sync_(sh, list) {
  var now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  var existing = rows_(sh);
  var incomingIds = {};
  for (var k = 0; k < list.length; k++) {
    var incId = String((list[k] && list[k].id) || '').trim();
    if (incId) incomingIds[incId] = true;
  }
  var stale = [];
  for (var e = 0; e < existing.length; e++) {
    var exId = String(existing[e].id || '').trim();
    if (!exId || !incomingIds[exId]) stale.push(existing[e]);
  }
  var accepted = [];
  var conflicts = [];
  for (var i = 0; i < list.length; i++) {
    var b = list[i];
    if (!b) continue;
    var cf = bkFindConflict_(accepted, b) || bkFindConflict_(stale, b);
    if (cf) { conflicts.push(cf); continue; }
    accepted.push(b);
  }
  // 이번에 겹침이 확인된 기존 시트 행은 보존한다
  var protectedStale = stale.filter(function (p) {
    for (var c = 0; c < conflicts.length; c++) if (String(conflicts[c].id) === String(p.id)) return true;
    return false;
  });
  var finalList = protectedStale.concat(accepted);
  var rows = [];
  for (var j = 0; j < finalList.length; j++) {
    var r = finalList[j];
    rows.push([
      String(r.id || ''), r.createdAt || now, r.date || '', r.slot || '', r.hall || '',
      r.type || '', r.customer || '', r.phone || '', Number(r.guests) || 0, r.deco || '',
      r.status || '', r.memo || '', Number(r.estimate) || 0, r.updatedAt || now,
      Number(r.expectedGuests) || 0, r.service || ''
    ]);
  }
  var last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, HEADERS.length).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, HEADERS.length).setValues(rows);
  return conflicts;
}
// ── 📩 온라인 상담 문의 (홍보 페이지 → 구글 폼 응답 시트) ─────────────────
// 손님이 promo.html 에서 「이 견적으로 빠른 상담 신청」을 누르면 구글 폼에 응답이 남고,
// 그 응답이 이 스프레드시트의 「설문지 응답 시트1」 탭으로 들어온다.
//   GET  ?action=inquiries            → 최근 상담 문의 목록(최신 먼저)
//   POST {action:'inquiryRead', ids:[...], read:true|false} → 확인 완료(숨김) 표시
// 확인 상태는 응답 시트를 건드리지 않고 「상담문의_확인」 탭에 따로 적는다.
var INQ_SHEET_NAMES = ['설문지 응답 시트1', 'Form Responses 1', '상담문의', '온라인상담'];
var INQ_STATE_SHEET = '상담문의_확인';
var INQ_STATE_HEADERS = ['응답ID', '확인일시'];
var INQ_SKIP_SHEETS = ['예약장부', '보관함_백업', '브리핑', INQ_STATE_SHEET];
var INQ_TEST_NAMES = ['테스트', '채널점검', '알림테스트', 'test'];
var INQ_LIMIT = 200;

function inqSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  for (var i = 0; i < INQ_SHEET_NAMES.length; i++) {
    var named = ss.getSheetByName(INQ_SHEET_NAMES[i]);
    if (named) return named;
  }
  var all = ss.getSheets();
  for (var j = 0; j < all.length; j++) {
    var s = all[j];
    if (INQ_SKIP_SHEETS.indexOf(s.getName()) >= 0) continue;
    var cols = s.getLastColumn();
    if (!cols) continue;
    var head = s.getRange(1, 1, 1, cols).getValues()[0].join('|');
    if (/(성함|이름|name)/i.test(head) && /(연락처|전화|phone)/i.test(head)) return s;
  }
  return null;
}

function inqCheckSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(INQ_STATE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(INQ_STATE_SHEET);
    sh.getRange(1, 1, 1, INQ_STATE_HEADERS.length).setValues([INQ_STATE_HEADERS]);
    sh.setFrozenRows(1);
    return sh;
  }
  if (String(sh.getRange(1, 1).getValue()).trim() !== INQ_STATE_HEADERS[0]) {
    sh.getRange(1, 1, 1, INQ_STATE_HEADERS.length).setValues([INQ_STATE_HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function inqReadMap_() {
  var sh = inqCheckSheet_();
  var map = {};
  var last = sh.getLastRow();
  if (last < 2) return map;
  var data = sh.getRange(2, 1, last - 1, INQ_STATE_HEADERS.length).getValues();
  for (var i = 0; i < data.length; i++) {
    var id = String(data[i][0] || '').trim();
    if (id) map[id] = fmtTs_(data[i][1]) || '확인';
  }
  return map;
}

function inqMarkRead_(ids, read) {
  var want = {};
  var n = 0;
  for (var i = 0; i < ids.length; i++) {
    var id = String(ids[i] || '').trim();
    if (id) { want[id] = true; n++; }
  }
  if (!n) return 0;
  var sh = inqCheckSheet_();
  var now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  var keep = [];
  var last = sh.getLastRow();
  if (last >= 2) {
    var old = sh.getRange(2, 1, last - 1, INQ_STATE_HEADERS.length).getValues();
    for (var k = 0; k < old.length; k++) {
      var oid = String(old[k][0] || '').trim();
      if (!oid) continue;
      if (want[oid]) continue;               // 이번에 바뀌는 건 뺀다
      keep.push([oid, old[k][1]]);
    }
    sh.getRange(2, 1, last - 1, INQ_STATE_HEADERS.length).clearContent();
  }
  var rows = keep;
  if (read !== false) {
    for (var id2 in want) {
      if (Object.prototype.hasOwnProperty.call(want, id2)) rows.push([id2, now]);
    }
  }
  if (rows.length) sh.getRange(2, 1, rows.length, INQ_STATE_HEADERS.length).setValues(rows);
  return n;
}

function inqHash_(text) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8);
  var hex = '';
  for (var i = 0; i < 8; i++) {
    var b = (raw[i] + 256) % 256;
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

// 「2026. 12. 12 오후 5:22:34」 같은 문자열도 Date 도 'YYYY-MM-DD HH:mm' 로 맞춘다
function inqStamp_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
  var s = String(v || '').trim();
  if (!s) return '';
  var m = /(\d{4})\D{1,3}(\d{1,2})\D{1,3}(\d{1,2})/.exec(s);
  if (!m) return s.slice(0, 16);
  var h = 0, mi = 0;
  var t = /(\d{1,2}):(\d{2})/.exec(s);
  if (t) { h = Number(t[1]); mi = Number(t[2]); }
  if (/오후|PM/i.test(s) && h < 12) h += 12;
  if (/오전|AM/i.test(s) && h === 12) h = 0;
  return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) + ' ' + ('0' + h).slice(-2) + ':' + ('0' + mi).slice(-2);
}

// 「· 항목: 값」 줄을 [항목, 값] 로 뽑는다
function inqLines_(text) {
  var rows = [];
  String(text || '').split('\n').forEach(function (line) {
    line = String(line).replace(/^\s*[·•ㆍ\-]\s*/, '').trim();
    if (!line) return;
    var i = line.indexOf(':');
    if (i <= 0) return;
    var k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
    if (k && v) rows.push([k, v]);
  });
  return rows;
}

function inqNum_(v) {
  var m = String(v == null ? '' : v).replace(/,/g, '').match(/\d+/);
  return m ? Number(m[0]) : 0;
}

function inqIsoDate_(text) {
  var m = /(\d{4})[-.\/](\d{1,2})[-.\/](\d{1,2})/.exec(String(text || ''));
  if (!m) return '';
  return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
}

function inqBuild_(id, at, name, phone, kind, summary, msg, readAt) {
  var rows = inqLines_(summary);
  var f = {};
  for (var i = 0; i < rows.length; i++) f[rows[i][0]] = rows[i][1];
  var sumTxt = String(summary || '');
  var kindTxt = String(kind || '');
  var type = /출장|케이터링/.test(kindTxt) ? 'catering'
    : /홀|연회/.test(kindTxt) ? 'hall'
    : (/출장|케이터링/.test(sumTxt) ? 'catering' : 'hall');
  // '행사' 줄은 '행사종류 · 날짜 (요일) · 2부 (15:00)'(홀) 또는 '날짜 · 장소'(출장) 꼴이다.
  // 값 안의 '가족연·소규모' 같은 행사 이름을 쪼개지 않도록 구분자는 앞뒤 공백이 있는 ' · ' 만 쓴다.
  var eventRaw = String(f['행사'] || '');
  var eventParts = eventRaw ? eventRaw.split(/\s+·\s+/).map(function (x) { return String(x || '').trim(); }).filter(function (x) { return x !== ''; }) : [];
  function isDatePart_(x) { return /^\d{4}[-./]\d{1,2}[-./]\d{1,2}/.test(x) || /^날짜\s*미정/.test(x); }
  function isSlotPart_(x) { return /^\d+\s*부/.test(x) || /\d{1,2}:\d{2}/.test(x); }
  var eventType = '';
  var time = '';
  var place = '';
  if (type === 'hall') {
    for (var p = 0; p < eventParts.length; p++) {
      var part = eventParts[p];
      if (/^시간\s*미정/.test(part)) continue;
      if (isSlotPart_(part)) { if (!time) time = part.replace(/^\d{4}[-./]\d{1,2}[-./]\d{1,2}\s*/, ''); continue; }
      if (isDatePart_(part)) continue;
      if (/미정$/.test(part)) continue;
      if (!eventType) eventType = part;
    }
  } else {
    eventType = String(f['행사 성격'] || '').trim();
    if (/^(미선택|미정)$/.test(eventType)) eventType = '';
    var placeParts = [];
    for (var q = 0; q < eventParts.length; q++) {
      var cp = eventParts[q];
      if (/^시간\s*미정/.test(cp)) continue;
      if (isSlotPart_(cp)) { if (!time) time = cp.replace(/^\d{4}[-./]\d{1,2}[-./]\d{1,2}\s*/, ''); continue; }
      if (isDatePart_(cp)) continue;
      placeParts.push(cp);
    }
    place = placeParts.join(' · ').trim();
  }
  var eventName = type === 'hall' ? eventType : '';
  var dateISO = inqIsoDate_(sumTxt);
  var guestsTxt = String(f['인원'] || '');
  var adult = 0, child = 0;
  var ma = /성인\s*([\d,]+)/.exec(guestsTxt);
  var mc = /소인\s*([\d,]+)/.exec(guestsTxt);
  if (ma) adult = inqNum_(ma[1]);
  if (mc) child = inqNum_(mc[1]);
  if (!adult && !child) adult = inqNum_(guestsTxt);
  var hallRaw = String(f['희망 홀'] || '');
  var hall = hallRaw ? String(hallRaw.split('(')[0]).replace(/홀\s*$/, '').trim() : '';
  var menuRaw = String(f['메뉴'] || '');
  var menuPrice = inqNum_(menuRaw);
  var menuName = menuRaw ? String(menuRaw.split('(')[0]).trim() : '';
  var amount = inqNum_(f['예상 금액'] || '');
  var sound = String(f['음향장비'] || '').trim();
  var soundName = /밴드/.test(sound) ? '밴드' : (/노래방기기/.test(sound) ? '노래방기기' : '');
  var soundFee = soundName ? inqNum_(sound) : 0;
  var travelNote = /출장비\s*별도/.test(sumTxt) ? '별도' : '';
  var banner = String(f['현수막'] || '').trim();
  var drinkNote = String(f['음료·주류'] || '').trim();
  var test = INQ_TEST_NAMES.indexOf(String(name).trim()) >= 0
    || String(phone).indexOf('010-0000') === 0
    || /무시하세요|점검용/.test(String(msg) + ' ' + sumTxt);
  return {
    id: id, at: at, name: name, phone: phone, kind: kindTxt, type: type,
    date: dateISO, eventType: eventType, eventName: eventName, time: time, place: place,
    adult: adult, child: child, guests: adult + child, hall: hall,
    rental: inqNum_(f['홀 대관료'] || ''), deco: inqNum_(f['상차림'] || ''),
    sound: sound, soundName: soundName, soundFee: soundFee, travelNote: travelNote,
    banner: banner, drinkNote: drinkNote,
    menu: menuName, menuPrice: menuPrice, amount: amount,
    rows: rows, summary: sumTxt, msg: String(msg || ''),
    test: !!test, read: !!readAt, readAt: readAt || ''
  };
}

function inqList_(offset, limit) {
  var off = Math.max(0, Math.floor(Number(offset) || 0));
  var lim = Number(limit) > 0 ? Math.min(Math.floor(Number(limit)), INQ_LIMIT) : INQ_LIMIT;
  var sh = inqSheet_();
  if (!sh) return { items: [], total: 0, offset: off, limit: lim, hasMore: false };
  var last = sh.getLastRow();
  if (last < 2) return { items: [], total: 0, offset: off, limit: lim, hasMore: false };
  var cols = Math.max(sh.getLastColumn(), 5);
  var head = sh.getRange(1, 1, 1, cols).getValues()[0].map(function (h) { return String(h || '').trim(); });
  function colIdx(re, dflt) {
    for (var i = 0; i < head.length; i++) { if (re.test(head[i])) return i; }
    return dflt;
  }
  var iTs = colIdx(/타임스탬프|timestamp|날짜|시간/i, 0);
  var iName = colIdx(/성함|이름|name/i, 1);
  var iPhone = colIdx(/연락처|전화|phone/i, 2);
  var iKind = colIdx(/구분/, 3);
  var iSum = colIdx(/견적/, 4);
  var iMsg = colIdx(/문의|추가/, -1);
  var data = sh.getRange(2, 1, last - 1, cols).getValues();
  var readMap = inqReadMap_();
  var total = 0;
  var list = [];
  for (var i = data.length - 1; i >= 0; i--) {
    var r = data[i];
    var name = String(r[iName] == null ? '' : r[iName]).trim();
    var phone = String(r[iPhone] == null ? '' : r[iPhone]).trim();
    var summary = String(r[iSum] == null ? '' : r[iSum]);
    var msg = iMsg >= 0 ? String(r[iMsg] == null ? '' : r[iMsg]) : '';
    if (!name && !phone && !summary) continue;
    if (total >= off && list.length < lim) {
      var at = inqStamp_(r[iTs]);
      var kind = String(r[iKind] == null ? '' : r[iKind]).trim();
      var id = 'q' + inqHash_([at, name, phone].join('|'));
      list.push(inqBuild_(id, at, name, phone, kind, summary, msg, readMap[id]));
    }
    total++;
  }
  return { items: list, total: total, offset: off, limit: lim, hasMore: (off + list.length) < total };
} function inqGet_(params) {
  var inqSh = inqSheet_();
  var p = params || {};
  var res = inqList_(p.offset != null ? p.offset : 0, p.limit != null ? p.limit : INQ_LIMIT);
  return out_({ ok: true, inquiries: res.items, total: res.total, offset: res.offset, limit: res.limit, hasMore: res.hasMore, sheet: inqSh ? inqSh.getName() : '', serverTime: new Date().toISOString() });
}

function inqMark_(body) {
  var marked = inqMarkRead_(body.ids || [], body.read !== false);
  var res = inqList_(0, INQ_LIMIT);
  return out_({ ok: true, updated: marked, inquiries: res.items, total: res.total, offset: res.offset, limit: res.limit, hasMore: res.hasMore, serverTime: new Date().toISOString() });
}
