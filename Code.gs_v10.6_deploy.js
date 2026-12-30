/**
 * Google Apps Script 웹 앱: 주식 시세 프록시 + 목표가·손절가 알림 장부 API (v10.2)
 * v10.2 추가: 시장 온도 대칭 감점·지수 20일선 레짐 감점, KRX 호가단위·저항 캡·비용 후 손익비 필터,
 *              점수식 신호 품질 보완(장강도·이격·60일선 역배열·3일 수급·종목 뉴스 필터), 위험공시 하드 확장,
 *              검증기 v2(스냅샷 45열·결과 28열·be_stop·MFE/MAE·T+1/3/5/10·시장별 알파), doGet 상태변경 POST 전용
 * v10 추가: P0 보안(ADMIN_API_KEY — alerts/addalert/removealert/checkalerts·검증기 모드 보호, doPost 지원)
 *           P1 ?mode=tomorrow 정확화(dataDate·isHoliday·preMarket 적용 조건, 유동성 30억·테마당 2종목 서버 강제,
 *              후보 28개 확대, scoreE 15점제, cum5d 추격·벌점, 위험공시 부정어 필터, dataQuality, plan/ATR)
 *           구글 시트 「AI 주식 검증장부」 4탭(선정스냅샷·결과·벤치마크·성적표) + 일일 트리거
 * v8 추가: ?mode=tomorrow 장전 선물(NQ=F)·환율 preMarket (네이버 NQ=F가 비면 Yahoo Finance 대체)
 * v7 추가: 테마·급등주 뉴스(상승 사유) + ?mode=value (저평가 가치투자 TOP 5)
 * - 단일 종목: ?q=삼성전자 또는 ?q=NVDA (JSON / JSONP)
 *   → fundamentals, disclosures, dartStatus, dartDisclosures, dartMessage
 * - 급등주 목록: ?mode=movers (선택: &market=KOSPI|KOSDAQ&limit=10)
 * - 테마 랭킹/주도주: ?mode=themes (선택: &limit=5, 1~8)
 * - 내일장 유망주 포착(종합 100점, 정예 TOP 5): ?mode=tomorrow (선택: &limit=5, 1~10)
 * - 저평가 가치투자: ?mode=value (선택: &limit=5)
 * - [관리자 키 필요] 알림 목록: ?mode=alerts&key=...
 * - [관리자 키 필요] 알림 추가/수정: JSON POST {mode:'addalert', key, code, name, currency, target, stop} (GET도 동일 key)
 * - [관리자 키 필요] 알림 삭제: ?mode=removealert&key=...&code=005930 (또는 &id=UUID)
 * - [관리자 키 필요] 알림 시세 점검: ?mode=checkalerts&key=...
 * - [관리자 키 필요] 검증기: ?mode=verifierStatus|runVerifierSnapshot|runVerifierBackfill&key=...
 */

var ALERT_SHEET_NAME = "AI 주식 원칙 분석기 알림 장부";
var ALERT_TAB_NAME = "알림장부";
var ALERT_PROP_KEY = "ALERT_SHEET_ID";
var ALERT_HEADERS = ["id", "code", "name", "currency", "target", "stop", "createdAt", "updatedAt", "status"];

// OpenDART corpCode 30일 장기 캐시 설정
var DART_CORP_TAB_NAME = "DART_CORP_CACHE";
var DART_CORP_CACHE_KEY = "DART_CORP_CACHE_UPDATED_AT";
var DART_CORP_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// OpenDART 주요 공시 필터 정규식
var DART_MAJOR_REGEX = /유상증자|전환사채|신주인수권|공급계약|단일판매|영업.*실적|잠정|손익구조|매출액|최대주주|합병|분할|자기주식|감자|소송|횡령|배임|유형자산|타법인|주식.*취득|배당|불성실|상장폐지|투자판단/;

var PROTECTED_MODES = {
  alerts: true,
  addalert: true,
  removealert: true,
  checkalerts: true,
  verifierstatus: true,
  runverifiersnapshot: true,
  runverifierbackfill: true
};

// [v10.6] 분석기 버전 (criteria.version) — 모멘텀형/눌림목형 진입 규칙 분리(+5%/+3% 갭 포기).
//         기존 매매 규칙·플랜 공식(computeTomorrowPlan_·40/40/20·비용 0.23%)은 v10.2 그대로.
var ANALYZER_VERSION = "10.6";

var LIQUIDITY_MIN_TRADING_VALUE = 3000000000;      // [v10.5] 30억 원 — 내일장·급등주·가치투자 공통 유동성 하드 플로어
var LIQUIDITY_MIN_TRADING_VALUE_MILLION = 3000;   // [v10.5] 30억 원 = 3,000백만 원 — 네이버 급등주 API(accumulatedTradingValue) 단위
var MAX_LOSS_PCT = -5;                             // [v10.5] 1회 최대 손실 한도 -5% (진입가 대비 손절 허용선)
var MAX_CONCURRENT_POSITIONS = 5;                  // [v10.5] 최대 동시 보유 종목 수 5
var RISK_RULES_VERSION = "v1";
function buildRiskLimitsMeta_() {
  return {
    version: RISK_RULES_VERSION,
    maxLossPct: MAX_LOSS_PCT,
    maxConcurrentPositions: MAX_CONCURRENT_POSITIONS,
    liquidityMinTradingValue: LIQUIDITY_MIN_TRADING_VALUE,
    label: "1회 최대 손실 -5% · 최대 동시 보유 5종목 · 거래대금 30억 원 이상"
  };
}

// [v10.6] 모멘텀형 / 눌림목형 진입 규칙 분리 — 숫자만 바꾸면 되도록 한 곳에 모은다.
var ENTRY_STYLE_RULES = {
  version: "v1",
  momentumHigh20Ratio: 0.97,        // entry1 ≥ high20 × 0.97 이면 20일 고점 돌파 근접
  momentumMinCloseStrengthPct: 75,  // 종가 위치((종가−저가)/(고가−저가)×100) 75% 이상일 때만 모멘텀형
  momentumGapAbandonPct: 5,         // 모멘텀형 갭 포기 기준 +5%
  pullbackGapAbandonPct: 3          // 눌림목형 갭 포기 기준 +3% (TOMORROW_PLAN.gapAbandonPct 기본값 유지)
};
function buildEntryStyleRulesMeta_() {
  return {
    version: ENTRY_STYLE_RULES.version,
    momentumHigh20Ratio: ENTRY_STYLE_RULES.momentumHigh20Ratio,
    momentumMinCloseStrengthPct: ENTRY_STYLE_RULES.momentumMinCloseStrengthPct,
    momentumGapAbandonPct: ENTRY_STYLE_RULES.momentumGapAbandonPct,
    pullbackGapAbandonPct: ENTRY_STYLE_RULES.pullbackGapAbandonPct,
    momentumLabel: "모멘텀형",
    pullbackLabel: "눌림목형"
  };
}
/**
 * [v10.6] 진입 유형 분류 — 순수 헬퍼(부작용 없음).
 *   momentum: high20 > 0 && entry1 >= high20 × momentumHigh20Ratio(0.97) && closeStrengthPct >= 75
 *   pullback: 그 외 기본값 (high20=0·entry1 없음·closeStrengthPct 누락/NaN 이면 안전하게 pullback)
 *   gapAbandon 은 entry1 × (1 + gapPct/100) 을 KRX 호가단위(nearest)로 반올림해 재계산한다.
 */
function classifyEntryStyle_(plan, high20, closeStrengthPct) {
  var p = plan || {};
  var entry1 = Number(p.entry1) || 0;
  var h20 = Number(high20) || 0;
  var csProvided = !(closeStrengthPct === null || closeStrengthPct === undefined || closeStrengthPct === "");
  var cs = csProvided ? Number(closeStrengthPct) : NaN;
  var csOk = isFinite(cs) && cs >= ENTRY_STYLE_RULES.momentumMinCloseStrengthPct;
  var ratioOk = (h20 > 0 && entry1 > 0 && entry1 >= h20 * ENTRY_STYLE_RULES.momentumHigh20Ratio);
  var isMomentum = ratioOk && csOk;
  var gapPct = isMomentum ? ENTRY_STYLE_RULES.momentumGapAbandonPct : ENTRY_STYLE_RULES.pullbackGapAbandonPct;
  var gapAbandon = entry1 > 0 ? roundToTickKrx_(entry1 * (1 + gapPct / 100), "nearest") : 0;
  var reason;
  if (isMomentum) {
    reason = "20일 고점 근접(entry1 ≥ high20×" + ENTRY_STYLE_RULES.momentumHigh20Ratio + ") + 종가 강도 " + round2(cs) + "% ≥ " + ENTRY_STYLE_RULES.momentumMinCloseStrengthPct + "% — 돌파 추종";
  } else if (!(h20 > 0)) {
    reason = "20일 고점 정보 없음 — 눌림목형 기본";
  } else if (!ratioOk) {
    reason = "20일 고점 대비 " + round2((entry1 / h20 - 1) * 100) + "% (근접 기준 " + round2((ENTRY_STYLE_RULES.momentumHigh20Ratio - 1) * 100) + "% 미달) — 눌림목형";
  } else if (!csProvided || !isFinite(cs)) {
    reason = "종가 강도 정보 없음 — 눌림목형 기본";
  } else {
    reason = "종가 강도 " + round2(cs) + "% < " + ENTRY_STYLE_RULES.momentumMinCloseStrengthPct + "% — 눌림목형";
  }
  var guide = isMomentum
    ? "돌파 추종: 시가가 갭 포기선(+" + gapPct + "%) 미만이면 1차 진입 밴드에서 추격, 2차 눌림 분할은 축소·비활성 권장"
    : "눌림 분할: 1차 진입 밴드 + 2차 눌림(5일선·ATR 지지) 분할 유지, 시가 +" + gapPct + "% 이상이면 추격 포기";
  var policy = isMomentum ? "축소/비활성 권장 — 돌파 추종" : "분할 유지 — 5일선·ATR 지지";
  return {
    entryStyle: isMomentum ? "momentum" : "pullback",
    entryStyleLabel: isMomentum ? "모멘텀형" : "눌림목형",
    entryStyleReason: reason,
    entryGuide: guide,
    gapAbandonPct: gapPct,
    gapAbandon: gapAbandon,
    entry2Policy: policy,
    entryStyleRulesVersion: ENTRY_STYLE_RULES.version
  };
}
/**
 * [v10.6] plan 에 진입 유형 필드를 붙인다.
 *   가격·손절·목표·riskPct·rrT1Net 등 기존 계산은 불변, gapAbandon 만 유형 기준(+5% / +3%)으로 재계산.
 *   기존 필드 이름·타입은 그대로 두고 아래 9개 필드만 추가한다.
 */
function applyEntryStyle_(plan, high20, closeStrengthPct) {
  if (!plan) return plan;
  var es = classifyEntryStyle_(plan, high20, closeStrengthPct);
  plan.entryStyle = es.entryStyle;
  plan.entryStyleLabel = es.entryStyleLabel;
  plan.entryStyleReason = es.entryStyleReason;
  plan.entryGuide = es.entryGuide;
  plan.gapAbandonPct = es.gapAbandonPct;
  plan.gapAbandon = es.gapAbandon;
  plan.entry2Policy = es.entry2Policy;
  plan.entryStyleRulesVersion = es.entryStyleRulesVersion;
  return plan;
}

// [v10.2] 내일장 진입·목표 플랜 상수 (기존 v10.1 값 그대로, criteria.plan에 노출)
var TOMORROW_PLAN = {
  atrStopMult: 1.5,
  minStopPct: 4,
  maxStopPct: 10,
  t1R: 1.5,
  t2R: 2.4,
  t3R: 3.5,
  gapAbandonPct: 3,
  entryBandPct: 1,
  minT1NetRR: 1.0,
  minT2NetRR: 2.0,
  costPct: 0.23
};

/**
 * [v10.2] KRX 호가단위 반올림 헬퍼 (프런트 roundToTick 표와 동일)
 *   p < 2000 → 1 / < 5000 → 5 / < 20000 → 10 / < 50000 → 50 / < 200000 → 100 / < 500000 → 500 / 그 외 1000
 * dir: "nearest"(기본) | "down" | "up"
 */
function roundToTickKrx_(price, dir) {
  var p = Number(price) || 0;
  if (!(p > 0)) return 0;
  var tick = 1000;
  if (p < 2000) tick = 1;
  else if (p < 5000) tick = 5;
  else if (p < 20000) tick = 10;
  else if (p < 50000) tick = 50;
  else if (p < 200000) tick = 100;
  else if (p < 500000) tick = 500;
  var mode = String(dir || "nearest").toLowerCase();
  if (mode === "down") return Math.floor(p / tick) * tick;
  if (mode === "up") return Math.ceil(p / tick) * tick;
  return Math.round(p / tick) * tick;
}

/**
 * [v10] 관리자 키: ScriptProperties ADMIN_API_KEY
 */
function getAdminApiKey_() {
  try {
    return String(PropertiesService.getScriptProperties().getProperty("ADMIN_API_KEY") || "").trim();
  } catch (e) {
    return "";
  }
}

function isAuthorizedRequest_(params) {
  var expected = getAdminApiKey_();
  if (!expected) return false;
  var supplied = (params && params.key !== undefined && params.key !== null) ? String(params.key).trim() : "";
  if (!supplied || supplied.length !== expected.length) return false;
  var diff = 0;
  for (var i = 0; i < expected.length; i++) {
    diff |= (expected.charCodeAt(i) ^ supplied.charCodeAt(i));
  }
  return diff === 0;
}

function dispatchMode_(params) {
  var mode = String((params && params.mode) || "").trim().toLowerCase();
  if (mode === "movers") return handleMovers(params);
  if (mode === "themes") return handleThemes(params);
  if (mode === "tomorrow") return handleTomorrow(params);
  if (mode === "value") return handleValue(params);
  if (mode === "alerts") return handleListAlerts();
  if (mode === "addalert") return handleAddAlert(params);
  if (mode === "removealert") return handleRemoveAlert(params);
  if (mode === "checkalerts") return handleCheckAlerts();
  if (mode === "verifierstatus") return handleVerifierStatus();
  if (mode === "runverifiersnapshot") return handleRunVerifierSnapshot();
  if (mode === "runverifierbackfill") return handleRunVerifierBackfill();
  var q = String((params && params.q) || "").trim();
  if (!q) return { ok: false, error: "검색어(q)를 입력해 주세요." };
  return handleSingleQuote(q);
}

function doGet(e) {
  const params = (e && e.parameter) || {};
  const callback = String(params.callback || "").trim();
  const mode = String(params.mode || "").trim().toLowerCase();
  let result;
  let plainJsonOnly = false;
  try {
    var postOnlyModes = {
      addalert: true,
      removealert: true,
      runverifiersnapshot: true,
      runverifierbackfill: true
    };
    if (postOnlyModes[mode]) {
      // [v10.2] 상태 변경 mode는 GET 금지 (키가 URL·로그에 남지 않도록 POST 전용)
      plainJsonOnly = true;
      result = { ok: false, error: "post_only" };
    } else if (PROTECTED_MODES[mode] && !isAuthorizedRequest_(params)) {
      plainJsonOnly = true;
      result = { ok: false, error: "unauthorized" };
    } else {
      result = dispatchMode_(params);
    }
  } catch (err) {
    result = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  return buildOutput(result, plainJsonOnly ? "" : callback);
}

function doPost(e) {
  const params = {};
  let raw = "";
  try {
    raw = (e && e.postData && e.postData.contents) ? String(e.postData.contents) : "";
  } catch (err) {
    raw = "";
  }
  if (e && e.parameter) {
    Object.keys(e.parameter).forEach(function (k) { params[k] = e.parameter[k]; });
  }
  if (raw) {
    try {
      const body = JSON.parse(raw);
      if (body && typeof body === "object" && !Array.isArray(body)) {
        Object.keys(body).forEach(function (k) { params[k] = body[k]; });
      }
    } catch (err2) {
      return buildOutput({ ok: false, error: "invalid_json" }, "");
    }
  }
  const mode = String(params.mode || "").trim().toLowerCase();
  let result;
  try {
    if (PROTECTED_MODES[mode] && !isAuthorizedRequest_(params)) {
      result = { ok: false, error: "unauthorized" };
    } else {
      result = dispatchMode_(params);
    }
  } catch (err3) {
    result = { ok: false, error: err3 && err3.message ? err3.message : String(err3) };
  }
  return buildOutput(result, "");
}

/**
 * JSON 또는 JSONP 응답 생성
 */
function buildOutput(data, callback) {
  const json = JSON.stringify(data);
  if (callback && /^[a-zA-Z0-9_.$]+$/.test(callback)) {
    return ContentService
      .createTextOutput(callback + "(" + json + ");")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 공통 HTTP GET 유틸 (UrlFetchApp)
 */
function fetchJson(url) {
  const res = UrlFetchApp.fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    muteHttpExceptions: true,
    followRedirects: true
  });
  const code = res.getResponseCode();
  const text = res.getContentText("UTF-8");
  if (code < 200 || code >= 300) {
    throw new Error("HTTP " + code + " 응답 오류 (" + url + ")");
  }
  return JSON.parse(text);
}

function fetchJsonBatch_(items, chunkSize) {
  var out = {};
  if (!Array.isArray(items) || !items.length) return out;
  var size = (typeof chunkSize === "number" && chunkSize > 0) ? chunkSize : 20;

  for (var i = 0; i < items.length; i += size) {
    var slice = items.slice(i, i + size);
    var reqs = slice.map(function(it) {
      return {
        url: it.url,
        method: "get",
        headers: it.headers || { "User-Agent": "Mozilla/5.0" },
        muteHttpExceptions: true,
        followRedirects: true
      };
    });

    var resps = null;
    try {
      resps = UrlFetchApp.fetchAll(reqs);
    } catch (e) {
      resps = null;
    }

    for (var j = 0; j < slice.length; j++) {
      var it = slice[j];
      var parsed = null;
      var resp = (resps && resps[j]) ? resps[j] : null;
      if (resp) {
        try {
          var code = resp.getResponseCode();
          var text = resp.getContentText("UTF-8");
          if (code >= 200 && code < 300) {
            parsed = (it.parse === "text") ? text : JSON.parse(text);
          }
        } catch (parseErr) {
          parsed = null;
        }
      }
      if (parsed === null || parsed === undefined) {
        try {
          if (it.parse === "text") {
            var fbRes = UrlFetchApp.fetch(it.url, {
              headers: it.headers || { "User-Agent": "Mozilla/5.0" },
              muteHttpExceptions: true,
              followRedirects: true
            });
            var fbCode = fbRes.getResponseCode();
            var fbText = fbRes.getContentText("UTF-8");
            parsed = (fbCode >= 200 && fbCode < 300) ? fbText : null;
          } else {
            parsed = fetchJson(it.url);
          }
        } catch (fbErr) {
          parsed = null;
        }
      }
      out[it.key] = parsed;
    }
  }
  return out;
}

/**
 * 콤마 제거 후 Number 변환
 */
function toNumber(val, fallback) {
  if (val === null || val === undefined || val === "") {
    return fallback !== undefined ? fallback : 0;
  }
  const n = Number(String(val).replace(/,/g, "").trim());
  return isNaN(n) ? (fallback !== undefined ? fallback : 0) : n;
}

/**
 * 콤마·단위(배·원·%) 제거 후 숫자 변환 ("-" / "" / "N/A" 등은 null)
 */
function toNullableNumber(val) {
  if (val === null || val === undefined) return null;
  let s = String(val).trim();
  if (!s || s === "-" || s.toUpperCase() === "N/A") return null;
  s = s.replace(/,|배|원|%|억|USD|\$/g, "").trim();
  if (!s || s === "-") return null;
  const n = Number(s);
  return (isNaN(n) || !isFinite(n)) ? null : n;
}

/**
 * 소수 2자리 반올림 유틸
 */
function round2(num) {
  return Math.round(num * 100) / 100;
}

/**
 * 금액 한글 축약 포맷 (조원 / 억원 / 만원)
 */
function formatKrwShort(n) {
  const num = Number(n);
  if (!isFinite(num) || num <= 0) return "";
  if (num >= 1e12) {
    return (num / 1e12).toFixed(1) + "조원";
  }
  if (num >= 1e8) {
    return Math.round(num / 1e8).toLocaleString("ko-KR") + "억원";
  }
  return Math.round(num / 1e4).toLocaleString("ko-KR") + "만원";
}

/**
 * CacheService 안전 읽기/쓰기 유틸
 */
function readScriptCacheJson(key) {
  try {
    const raw = CacheService.getScriptCache().get(key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function writeScriptCacheJson(key, data, ttlSeconds) {
  try {
    const str = JSON.stringify(data);
    // CacheService 값당 최대 100KB 제한 보호
    if (str.length < 95000) {
      CacheService.getScriptCache().put(key, str, ttlSeconds);
    }
  } catch (e) {
    // 캐시 실패는 무시
  }
}

/**
 * 단일 종목 시세 조회 (?q=...) + v3 fundamentals / disclosures / dart 연동
 */
function handleSingleQuote(q) {
  const acUrl = "https://ac.stock.naver.com/ac?q=" + encodeURIComponent(q) + "&target=stock";
  let items = [];
  try {
    const acData = fetchJson(acUrl);
    if (acData && Array.isArray(acData.items)) {
      items = acData.items;
    }
  } catch (e) {
    items = [];
  }

  if (items.length > 0) {
    const first = items[0];
    if (first.nationCode === "KOR" && first.code) {
      const domRes = fetchNaverDomestic(first.code, first.name);
      return enrichDomesticQuote(domRes, String(first.code).trim());
    }
    const reutersCode = first.reutersCode ? String(first.reutersCode).trim() : "";
    const rawTicker = reutersCode
      ? reutersCode.replace(/\.[A-Z]+$/i, "")
      : String(first.code || "");
    if (rawTicker) {
      const yahooRes = fetchYahooQuote(rawTicker, first.name || "");
      if (yahooRes.ok) {
        return enrichForeignQuote(yahooRes, reutersCode || rawTicker);
      }
    }
  }

  // 검색 결과가 비었거나 해외 코드 변환 실패 시 영문 티커로 Yahoo 직접 조회
  const fallbackTicker = q.replace(/\s+/g, "").toUpperCase();
  if (/^[A-Z0-9.\-^=]+$/.test(fallbackTicker)) {
    const yahooDirect = fetchYahooQuote(fallbackTicker, "");
    if (yahooDirect.ok) {
      return enrichForeignQuote(yahooDirect, fallbackTicker);
    }
  }

  return { ok: false, error: "종목을 찾을 수 없습니다: " + q };
}

/**
 * 국내 단일 종목 응답에 fundamentals / disclosures / dart 필드 추가
 */
function enrichDomesticQuote(quoteObj, code) {
  const fundamentals = fetchDomesticFundamentals(code);
  const disclosures = fetchDomesticDisclosures(code);
  const dart = fetchDartDisclosures(code);

  quoteObj.fundamentals = fundamentals;
  quoteObj.disclosures = disclosures;
  quoteObj.dartStatus = dart.dartStatus;
  quoteObj.dartDisclosures = dart.dartDisclosures;
  quoteObj.dartMessage = dart.dartMessage;
  quoteObj.priceHistory = fetchPriceHistoryDaily(code, 60);
  return quoteObj;
}

/**
 * 해외 단일 종목 응답에 fundamentals / disclosures / dart 필드 추가
 */
function enrichForeignQuote(quoteObj, reutersCode) {
  const fundamentals = fetchForeignFundamentals(reutersCode);

  quoteObj.fundamentals = fundamentals;
  quoteObj.disclosures = [];
  quoteObj.dartStatus = "not_applicable";
  quoteObj.dartDisclosures = [];
  quoteObj.dartMessage = "국내 상장 종목이 아니어서 DART 공시 대상이 아닙니다.";
  quoteObj.priceHistory = fetchYahooPriceHistoryDaily(reutersCode);
  return quoteObj;
}

/**
 * 네이버 국내 주식 기본 시세 조회
 */
function fetchNaverDomestic(code, fallbackName) {
  const url = "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/basic";
  const d = fetchJson(url);

  const warning = (d.marketAlertType && d.marketAlertType.text) ? String(d.marketAlertType.text) : "";

  return {
    ok: true,
    name: d.stockName || fallbackName || "",
    code: d.itemCode || code,
    currency: "KRW",
    price: toNumber(d.closePrice),
    change: toNumber(d.compareToPreviousClosePrice),
    changePct: toNumber(d.fluctuationsRatio),
    market: d.stockExchangeName || "",
    marketStatus: d.marketStatus || "",
    localTradedAt: d.localTradedAt || "",
    warning: warning
  };
}

/**
 * 국내 종목 재무·실적·밸류에이션 조회 (source: "naver")
 */
var __tomorrowPrefetchMap = null;

function consumeTomorrowPrefetch_(key) {
  if (!__tomorrowPrefetchMap || !Object.prototype.hasOwnProperty.call(__tomorrowPrefetchMap, key)) {
    return { hit: false, value: null };
  }
  var val = __tomorrowPrefetchMap[key];
  delete __tomorrowPrefetchMap[key];
  return { hit: true, value: val };
}

function fetchDomesticFundamentals(code) {
  const cacheKey = "fund_kr_" + code;
  const cached = readScriptCacheJson(cacheKey);
  if (cached) return cached;

  try {
    const finUrl = "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/finance/annual";
    const finPf = consumeTomorrowPrefetch_("fund_fin_" + code);
    const finData = finPf.hit ? finPf.value : fetchJson(finUrl);
    const finInfo = (finData && finData.financeInfo) || {};
    const trList = Array.isArray(finInfo.trTitleList) ? finInfo.trTitleList : [];
    const rowList = Array.isArray(finInfo.rowList) ? finInfo.rowList : [];

    // 실제 확정 실적만 필터링 (isConsensus !== "Y") 후 key 오름차순 정렬
    const actualTitles = trList
      .filter(function (t) { return t && t.isConsensus !== "Y" && t.key; })
      .sort(function (a, b) {
        return String(a.key).localeCompare(String(b.key));
      });

    if (actualTitles.length === 0) {
      throw new Error("확정 연간 실적 데이터가 없습니다.");
    }

    const latest = actualTitles[actualTitles.length - 1];
    const periodKey = String(latest.key);
    const period = String(latest.title || latest.key);

    // rowList에서 특정 제목의 특정 기간 값 추출
    function findRowValue(rowTitle, key) {
      for (let i = 0; i < rowList.length; i++) {
        const r = rowList[i];
        if (!r || !r.title) continue;
        if (String(r.title).trim() === rowTitle) {
          const cell = r.columns && r.columns[key];
          return cell ? toNullableNumber(cell.value) : null;
        }
      }
      return null;
    }

    const revenue = findRowValue("매출액", periodKey);
    const operatingProfit = findRowValue("영업이익", periodKey);
    const netIncome = findRowValue("당기순이익", periodKey);
    const operatingMargin = findRowValue("영업이익률", periodKey);
    const netMargin = findRowValue("순이익률", periodKey);
    const roe = findRowValue("ROE", periodKey);
    const debtRatio = findRowValue("부채비율", periodKey);

    // history: 확정 실적 최근 최대 3개 (key 오름차순)
    const historySlice = actualTitles.slice(-3);
    const history = historySlice.map(function (t) {
      const k = String(t.key);
      return {
        period: String(t.title || k),
        revenue: findRowValue("매출액", k),
        operatingProfit: findRowValue("영업이익", k),
        netIncome: findRowValue("당기순이익", k)
      };
    });

    // integration API에서 최신 PER/PBR/EPS/BPS/배당수익률 조회
    let per = null;
    let pbr = null;
    let eps = null;
    let bps = null;
    let dividendYield = null;
    let perAsOf = null;
    let pbrAsOf = null;
    let integrationOk = false;

    try {
      const intUrl = "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/integration";
      const intPf = consumeTomorrowPrefetch_("fund_int_" + code);
      const intData = intPf.hit ? intPf.value : fetchJson(intUrl);
      const totalInfos = (intData && Array.isArray(intData.totalInfos)) ? intData.totalInfos : [];

      for (let j = 0; j < totalInfos.length; j++) {
        const info = totalInfos[j];
        if (!info || !info.code) continue;
        const c = String(info.code).trim();
        if (c === "per") {
          per = toNullableNumber(info.value);
          perAsOf = info.valueDesc ? String(info.valueDesc).trim() : null;
        } else if (c === "pbr") {
          pbr = toNullableNumber(info.value);
          pbrAsOf = info.valueDesc ? String(info.valueDesc).trim() : null;
        } else if (c === "eps") {
          eps = toNullableNumber(info.value);
        } else if (c === "bps") {
          bps = toNullableNumber(info.value);
        } else if (c === "dividendYieldRatio") {
          dividendYield = toNullableNumber(info.value);
        }
      }
      integrationOk = totalInfos.length > 0;
    } catch (e) {
      integrationOk = false;
    }

    // integration 실패 시 finance/annual 최신 확정 기간의 PER·PBR로 대체
    if (!integrationOk) {
      per = findRowValue("PER", periodKey);
      pbr = findRowValue("PBR", periodKey);
      perAsOf = period;
      pbrAsOf = period;
    }

    const result = {
      ok: true,
      source: "naver",
      sourceLabel: "네이버 금융",
      currency: "KRW",
      unit: "억원",
      period: period,
      periodKey: periodKey,
      revenue: revenue,
      operatingProfit: operatingProfit,
      netIncome: netIncome,
      operatingMargin: operatingMargin,
      netMargin: netMargin,
      roe: roe,
      debtRatio: debtRatio,
      per: per,
      pbr: pbr,
      eps: eps,
      bps: bps,
      dividendYield: dividendYield,
      perAsOf: perAsOf,
      pbrAsOf: pbrAsOf,
      history: history
    };

    writeScriptCacheJson(cacheKey, result, 300);
    return result;
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
}

/**
 * 해외 종목 재무·실적·밸류에이션 조회 (source: "naverWorld")
 */
function fetchForeignFundamentals(reutersCode) {
  const cacheKey = "fund_wd_" + reutersCode;
  const cached = readScriptCacheJson(cacheKey);
  if (cached) return cached;

  try {
    const finUrl = "https://api.stock.naver.com/stock/" + encodeURIComponent(reutersCode) + "/finance/annual";
    const finData = fetchJson(finUrl);
    const trList = (finData && Array.isArray(finData.trTitleList)) ? finData.trTitleList : [];
    const rowList = (finData && Array.isArray(finData.rowList)) ? finData.rowList : [];

    const actualTitles = trList
      .filter(function (t) { return t && t.isConsensus !== "Y" && t.key; })
      .sort(function (a, b) {
        return String(a.key).localeCompare(String(b.key));
      });

    if (actualTitles.length === 0) {
      throw new Error("확정 연간 실적 데이터가 없습니다.");
    }

    const latest = actualTitles[actualTitles.length - 1];
    const periodKey = String(latest.key);
    const period = String(latest.title || latest.key);

    function findWorldRowValue(rowTitles, key) {
      const targets = Array.isArray(rowTitles) ? rowTitles : [rowTitles];
      for (let i = 0; i < rowList.length; i++) {
        const r = rowList[i];
        if (!r || !r.title) continue;
        const t = String(r.title).trim();
        if (targets.indexOf(t) !== -1) {
          const cell = r.columns && r.columns[key];
          return cell ? toNullableNumber(cell.value) : null;
        }
      }
      return null;
    }

    const revenue = findWorldRowValue(["매출액"], periodKey);
    const operatingProfit = findWorldRowValue(["EBIT", "영업이익"], periodKey);
    const netIncome = findWorldRowValue(["당기순이익"], periodKey);
    const roe = findWorldRowValue(["ROE"], periodKey);
    const debtRatio = findWorldRowValue(["부채비율"], periodKey);

    const operatingMargin = (revenue !== null && revenue !== 0 && operatingProfit !== null)
      ? round2((operatingProfit / revenue) * 100)
      : null;
    const netMargin = (revenue !== null && revenue !== 0 && netIncome !== null)
      ? round2((netIncome / revenue) * 100)
      : null;

    const historySlice = actualTitles.slice(-3);
    const history = historySlice.map(function (t) {
      const k = String(t.key);
      return {
        period: String(t.title || k),
        revenue: findWorldRowValue(["매출액"], k),
        operatingProfit: findWorldRowValue(["EBIT", "영업이익"], k),
        netIncome: findWorldRowValue(["당기순이익"], k)
      };
    });

    // 해외 basic API의 stockItemTotalInfos에서 per·pbr·eps·bps·dividendYieldRatio 조회
    let per = null;
    let pbr = null;
    let eps = null;
    let bps = null;
    let dividendYield = null;
    let perAsOf = null;
    let pbrAsOf = null;
    let basicOk = false;

    try {
      const basicUrl = "https://api.stock.naver.com/stock/" + encodeURIComponent(reutersCode) + "/basic";
      const basicData = fetchJson(basicUrl);
      const totalInfos = (basicData && Array.isArray(basicData.stockItemTotalInfos))
        ? basicData.stockItemTotalInfos
        : [];

      for (let j = 0; j < totalInfos.length; j++) {
        const info = totalInfos[j];
        if (!info || !info.code) continue;
        const c = String(info.code).trim();
        if (c === "per") {
          per = toNullableNumber(info.value);
          perAsOf = info.keyDesc ? String(info.keyDesc).trim() : null;
        } else if (c === "pbr") {
          pbr = toNullableNumber(info.value);
          pbrAsOf = info.keyDesc ? String(info.keyDesc).trim() : null;
        } else if (c === "eps") {
          eps = toNullableNumber(info.value);
        } else if (c === "bps") {
          bps = toNullableNumber(info.value);
        } else if (c === "dividendYieldRatio") {
          dividendYield = toNullableNumber(info.value);
        }
      }
      basicOk = totalInfos.length > 0;
    } catch (e) {
      basicOk = false;
    }

    if (!basicOk) {
      per = findWorldRowValue(["PER"], periodKey);
      pbr = findWorldRowValue(["PBR"], periodKey);
      perAsOf = period;
      pbrAsOf = period;
    }

    const result = {
      ok: true,
      source: "naverWorld",
      sourceLabel: "네이버 금융(해외)",
      currency: "USD",
      unit: "백만 USD",
      period: period,
      periodKey: periodKey,
      revenue: revenue,
      operatingProfit: operatingProfit,
      netIncome: netIncome,
      operatingMargin: operatingMargin,
      netMargin: netMargin,
      roe: roe,
      debtRatio: debtRatio,
      per: per,
      pbr: pbr,
      eps: eps,
      bps: bps,
      dividendYield: dividendYield,
      perAsOf: perAsOf,
      pbrAsOf: pbrAsOf,
      history: history
    };

    writeScriptCacheJson(cacheKey, result, 300);
    return result;
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
}

/**
 * 네이버 금융 국내 최근 공시 최대 5건
 */
function fetchDomesticDisclosures(code) {
  try {
    const url = "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/disclosure";
    const data = fetchJson(url);
    if (!Array.isArray(data)) return [];
    return data.slice(0, 5).map(function (item) {
      const dt = item && item.datetime ? String(item.datetime) : "";
      return {
        title: item && item.title ? String(item.title).trim() : "",
        date: dt.length >= 10 ? dt.slice(0, 10) : dt,
        source: "naver"
      };
    });
  } catch (e) {
    return [];
  }
}

/**
 * KST 기준 날짜를 yyyymmdd 문자열로 포맷
 */
function formatKstYmd(dateObj) {
  return Utilities.formatDate(dateObj, "Asia/Seoul", "yyyyMMdd");
}

/**
 * OpenDART corpCode 30일 장기 캐시용 시트 조회/생성
 */
function getDartCorpSheet() {
  const ss = getAlertSheet().getParent();
  let sheet = ss.getSheetByName(DART_CORP_TAB_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(DART_CORP_TAB_NAME);
    sheet.getRange(1, 1, 1, 2).setValues([["stock_code", "corp_code"]]);
    sheet.setFrozenRows(1);
  } else {
    const headerRow = sheet.getRange(1, 1, 1, 2).getValues()[0];
    if (!String(headerRow[0] || "").trim() || !String(headerRow[1] || "").trim()) {
      sheet.getRange(1, 1, 1, 2).setValues([["stock_code", "corp_code"]]);
    }
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/**
 * OpenDART 종목코드(6자리) → corp_code(8자리) 전체 매핑 조회/갱신 (30일 시트 캐시)
 */
function getDartCorpMap(apiKey) {
  const cacheKey = "dart_corp_map_v4";
  const cachedMap = readScriptCacheJson(cacheKey);
  if (cachedMap) return cachedMap;

  const props = PropertiesService.getScriptProperties();
  const updatedAtStr = props.getProperty(DART_CORP_CACHE_KEY);
  const nowMs = Date.now();
  const updatedMs = updatedAtStr ? Date.parse(updatedAtStr) : NaN;
  const isFresh = !isNaN(updatedMs) && (nowMs - updatedMs) < DART_CORP_TTL_MS;

  const sheet = getDartCorpSheet();
  const lastRow = sheet.getLastRow();

  // 30일 이내 & 시트에 데이터가 있으면 시트에서 읽어 반환
  if (isFresh && lastRow >= 2) {
    const values = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
    const mapFromSheet = {};
    for (let i = 0; i < values.length; i++) {
      const sc = String(values[i][0] || "").replace(/^'/, "").trim();
      const cc = String(values[i][1] || "").replace(/^'/, "").trim();
      if (/^\d{6}$/.test(sc) && /^\d{8}$/.test(cc)) {
        mapFromSheet[sc] = cc;
      }
    }
    writeScriptCacheJson(cacheKey, mapFromSheet, 21600);
    return mapFromSheet;
  }

  // 아니면 OpenDART corpCode.xml 새로 다운로드 및 파싱
  const url = "https://opendart.fss.or.kr/api/corpCode.xml?crtfc_key=" + encodeURIComponent(apiKey);
  const res = UrlFetchApp.fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    muteHttpExceptions: true,
    followRedirects: true
  });
  if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
    throw new Error("OpenDART corpCode HTTP " + res.getResponseCode());
  }

  const zipBlob = res.getBlob();
  zipBlob.setContentType("application/zip");
  const unzipped = Utilities.unzip(zipBlob);
  if (!unzipped || unzipped.length === 0) {
    throw new Error("OpenDART corpCode 압축 해제 실패");
  }

  const xmlText = unzipped[0].getDataAsString("UTF-8");
  const blocks = xmlText.split("<list>");
  const corpMap = {};
  const rowsToWrite = [];

  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i];
    const scMatch = block.match(/<stock_code>(\d{6})<\/stock_code>/);
    if (!scMatch || !scMatch[1]) continue;
    const ccMatch = block.match(/<corp_code>(\d{8})<\/corp_code>/);
    if (!ccMatch || !ccMatch[1]) continue;
    const sc = scMatch[1];
    const cc = ccMatch[1];
    if (!corpMap[sc]) {
      corpMap[sc] = cc;
      rowsToWrite.push(["'" + sc, "'" + cc]);
    }
  }

  // 시트 초기화 후 한 번에 쓰기
  sheet.clearContents();
  sheet.getRange(1, 1, 1, 2).setValues([["stock_code", "corp_code"]]);
  if (rowsToWrite.length > 0) {
    sheet.getRange(2, 1, rowsToWrite.length, 2).setValues(rowsToWrite);
  }
  sheet.setFrozenRows(1);

  props.setProperty(DART_CORP_CACHE_KEY, new Date().toISOString());
  writeScriptCacheJson(cacheKey, corpMap, 21600);
  return corpMap;
}

/**
 * OpenDART corp_code(8자리) 조회 (CacheService 21600초 + 30일 시트 캐시)
 */
function getDartCorpCode(stockCode, apiKey) {
  const sc = String(stockCode || "").trim();
  if (!sc) return "";

  const cacheKey = "dart_corp_" + sc;
  try {
    const cached = CacheService.getScriptCache().get(cacheKey);
    if (cached) return cached;
  } catch (e) {
    // 캐시 무시
  }

  const corpMap = getDartCorpMap(apiKey);
  const foundCorpCode = corpMap[sc] || "";

  if (foundCorpCode) {
    try {
      CacheService.getScriptCache().put(cacheKey, foundCorpCode, 21600);
    } catch (e) {
      // 캐시 무시
    }
  }

  return foundCorpCode;
}

/**
 * 금감원 OpenDART 최근 3개월 주요 공시 조회
 */
function fetchDartDisclosures(code) {
  const rawKey = PropertiesService.getScriptProperties().getProperty("DART_API_KEY");
  const apiKey = rawKey ? String(rawKey).trim() : "";
  if (!apiKey) {
    return {
      dartStatus: "key_not_set",
      dartDisclosures: [],
      dartMessage: ""
    };
  }

  const listCacheKey = "dart_list_" + code;
  const cachedList = readScriptCacheJson(listCacheKey);
  if (cachedList) return cachedList;

  try {
    const corpCode = getDartCorpCode(code, apiKey);
    if (!corpCode) {
      const notFound = {
        dartStatus: "corp_not_found",
        dartDisclosures: [],
        dartMessage: "금감원 고유번호를 찾지 못했습니다."
      };
      writeScriptCacheJson(listCacheKey, notFound, 600);
      return notFound;
    }

    const now = new Date();
    const beginDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const endStr = formatKstYmd(now);
    const beginStr = formatKstYmd(beginDate);

    const url = "https://opendart.fss.or.kr/api/list.json" +
      "?crtfc_key=" + encodeURIComponent(apiKey) +
      "&corp_code=" + encodeURIComponent(corpCode) +
      "&bgn_de=" + beginStr +
      "&end_de=" + endStr +
      "&page_count=100&page_no=1";

    const data = fetchJson(url);
    const status = data && data.status ? String(data.status) : "";

    if (status === "013") {
      const emptyRes = {
        dartStatus: "ok",
        dartDisclosures: [],
        dartMessage: "최근 3개월 공시 없음"
      };
      writeScriptCacheJson(listCacheKey, emptyRes, 600);
      return emptyRes;
    }

    if (status !== "000") {
      const errRes = {
        dartStatus: "error",
        dartDisclosures: [],
        dartMessage: (data && data.message) ? String(data.message) : "OpenDART 조회 오류"
      };
      writeScriptCacheJson(listCacheKey, errRes, 600);
      return errRes;
    }

    const list = Array.isArray(data.list) ? data.list : [];
    const sorted = list.slice().sort(function (a, b) {
      return String(b.rcept_dt || "").localeCompare(String(a.rcept_dt || ""));
    });

    const major = sorted.filter(function (item) {
      return item && item.report_nm && DART_MAJOR_REGEX.test(String(item.report_nm));
    });

    const selected = major.length > 0 ? major.slice(0, 10) : sorted.slice(0, 5);
    const mapped = selected.map(function (item) {
      const dt = item.rcept_dt ? String(item.rcept_dt) : "";
      const dateStr = dt.length === 8
        ? dt.slice(0, 4) + "-" + dt.slice(4, 6) + "-" + dt.slice(6, 8)
        : dt;
      const rceptNo = item.rcept_no ? String(item.rcept_no) : "";
      return {
        title: item.report_nm ? String(item.report_nm).trim() : "",
        date: dateStr,
        rceptNo: rceptNo,
        url: rceptNo ? ("https://dart.fss.or.kr/dsaf001/main.do?rcpNo=" + rceptNo) : "",
        corpName: item.corp_name ? String(item.corp_name).trim() : "",
        source: "dart"
      };
    });

    const okRes = {
      dartStatus: "ok",
      dartDisclosures: mapped,
      dartMessage: mapped.length === 0 ? "최근 3개월 주요 공시 없음" : ""
    };
    writeScriptCacheJson(listCacheKey, okRes, 600);
    return okRes;
  } catch (err) {
    const failRes = {
      dartStatus: "error",
      dartDisclosures: [],
      dartMessage: err && err.message ? err.message : "OpenDART 조회 오류"
    };
    writeScriptCacheJson(listCacheKey, failRes, 600);
    return failRes;
  }
}

/**
 * Yahoo Finance 해외 주식 시세 조회
 */
function fetchYahooQuote(ticker, naverName) {
  try {
    const url = "https://query1.finance.yahoo.com/v8/finance/chart/" +
      encodeURIComponent(ticker) + "?range=1d&interval=1d";
    const data = fetchJson(url);
    const meta = data && data.chart && data.chart.result && data.chart.result[0] && data.chart.result[0].meta;
    if (!meta || meta.regularMarketPrice === undefined) {
      return { ok: false, error: "종목을 찾을 수 없습니다: " + ticker };
    }

    const price = Number(meta.regularMarketPrice) || 0;
    const prev = meta.chartPreviousClose !== undefined ? Number(meta.chartPreviousClose) : price;
    const change = Math.round((price - prev) * 100) / 100;
    const changePct = meta.regularMarketChangePercent !== undefined
      ? Number(meta.regularMarketChangePercent)
      : (prev > 0 ? Math.round(((price - prev) / prev) * 10000) / 100 : 0);

    return {
      ok: true,
      name: meta.shortName || meta.longName || naverName || meta.symbol || ticker,
      code: meta.symbol || ticker,
      currency: meta.currency || "USD",
      price: Number(price),
      change: Number(change),
      changePct: Number(changePct),
      market: meta.fullExchangeName || meta.exchangeName || "",
      marketStatus: meta.marketState || "",
      localTradedAt: meta.regularMarketTime
        ? new Date(meta.regularMarketTime * 1000).toISOString()
        : "",
      warning: ""
    };
  } catch (e) {
    return { ok: false, error: "종목을 찾을 수 없습니다: " + ticker };
  }
}

/**
 * 급등주 목록 조회 (?mode=movers)
 */
function handleMovers(params) {
  const marketParam = (params.market || "").trim().toUpperCase();
  const limit = Math.max(1, Math.min(50, toNumber(params.limit, 10)));
  const fetchSize = Math.min(100, Math.max(limit * 3, 30));

  const fetchKospi = marketParam === "" || marketParam === "KOSPI";
  const fetchKosdaq = marketParam === "" || marketParam === "KOSDAQ";

  let rawKospi = [];
  let rawKosdaq = [];

  if (fetchKospi) {
    try {
      rawKospi = fetchNaverMovers("KOSPI", fetchSize);
    } catch (e) {
      rawKospi = [];
    }
  }
  if (fetchKosdaq) {
    try {
      rawKosdaq = fetchNaverMovers("KOSDAQ", fetchSize);
    } catch (e) {
      rawKosdaq = [];
    }
  }

  let excludedLiquidityCount = 0;
  let excludedLiquidityUnknownCount = 0;
  const excludedLiquidity = [];

  function filterLiquidity_(list) {
    const passed = [];
    (list || []).forEach(function (m) {
      const tv = toNumber(m && m.tradingValue, 0);
      const tvText = (m && m.tradingValueText) ? String(m.tradingValueText) : "";
      if (!m || m.tradingValueKnown !== true) {
        excludedLiquidityUnknownCount++;
        excludedLiquidity.push({
          code: m ? m.code : "",
          name: m ? m.name : "",
          changePct: toNumber(m && m.changePct, 0),
          tradingValue: null,
          tradingValueText: tvText,
          tradingValueUnknown: true,
          reason: "거래대금 정보 없음 — 유동성 확인 불가 제외"
        });
        return;
      }
      if (!(tv >= LIQUIDITY_MIN_TRADING_VALUE_MILLION)) {
        excludedLiquidityCount++;
        excludedLiquidity.push({
          code: m.code,
          name: m.name,
          changePct: toNumber(m.changePct, 0),
          tradingValue: tv,
          tradingValueText: tvText,
          reason: "거래대금 30억 미만 (" + (tvText || formatKrwShort(tv * 1e6)) + ")"
        });
        return;
      }
      passed.push(m);
    });
    return passed;
  }

  const kospiPassed = filterLiquidity_(rawKospi);
  const kosdaqPassed = filterLiquidity_(rawKosdaq);
  const kospi = kospiPassed.slice(0, limit);
  const kosdaq = kosdaqPassed.slice(0, limit);

  const items = kospiPassed.concat(kosdaqPassed).sort(function (a, b) {
    return b.changePct - a.changePct;
  }).slice(0, limit);

  // [v7] HTML selectTop5Movers와 같은 규칙으로 TOP 5를 뽑아 각 종목에 뉴스(최대 2건·7일) 부착
  var top5Codes = pickTop5MoverCodes(items, 5);
  var moverNewsMap = {};
  for (var mn = 0; mn < top5Codes.length; mn++) {
    var mc = String(top5Codes[mn] || "").trim();
    if (!mc) continue;
    moverNewsMap[mc] = fetchStockNewsItems(mc, 2, 7);
  }
  var itemsWithNews = items.map(function (m) {
    var codeKey = String(m && m.code || "").trim();
    if (Object.prototype.hasOwnProperty.call(moverNewsMap, codeKey)) {
      m.news = moverNewsMap[codeKey];
    }
    return m;
  });

  const fetchedCount = rawKospi.length + rawKosdaq.length;
  const passedCount = kospiPassed.length + kosdaqPassed.length;

  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    kospi: kospi,
    kosdaq: kosdaq,
    items: itemsWithNews,
    top5Codes: top5Codes,
    liquidityMinTradingValue: LIQUIDITY_MIN_TRADING_VALUE,
    criteria: {
      liquidityMinTradingValue: LIQUIDITY_MIN_TRADING_VALUE,
      liquidityMinTradingValueMillion: LIQUIDITY_MIN_TRADING_VALUE_MILLION,
      liquidityUnit: "tradingValue는 백만 원 단위",
      liquidityRule: "급등주 후보는 당일 거래대금 30억 원 이상만 통과 — 미만·정보 없음은 제외(사유는 excludedLiquidity에 기록)",
      riskLimits: buildRiskLimitsMeta_()
    },
    excludedLiquidityCount: excludedLiquidityCount,
    excludedLiquidityUnknownCount: excludedLiquidityUnknownCount,
    excludedLiquidity: excludedLiquidity.slice(0, 30),
    stats: {
      fetchedCount: fetchedCount,
      passedCount: passedCount,
      returnedCount: itemsWithNews.length,
      excludedLiquidityCount: excludedLiquidityCount,
      excludedLiquidityUnknownCount: excludedLiquidityUnknownCount
    }
  };
}

/**
 * 네이버 시장별 상승률 상위 목록 조회
 */
function fetchNaverMovers(market, limit) {
  const url = "https://m.stock.naver.com/api/stocks/up/" + market + "?page=1&pageSize=" + limit;
  const data = fetchJson(url);
  const stocks = (data && Array.isArray(data.stocks)) ? data.stocks : [];

  return stocks.map(function (s) {
    const rawTv = s ? s.accumulatedTradingValue : undefined;
    const tvStr = (rawTv === undefined || rawTv === null) ? "" : String(rawTv).replace(/,/g, "").trim();
    const tvKnown = tvStr !== "" && isFinite(Number(tvStr));
    return {
      name: s.stockName || "",
      code: s.itemCode || "",
      price: toNumber(s.closePrice),
      change: toNumber(s.compareToPreviousClosePrice),
      changePct: toNumber(s.fluctuationsRatio),
      volume: toNumber(s.accumulatedTradingVolume, 0),
      tradingValue: toNumber(s.accumulatedTradingValue, 0),
      tradingValueKnown: tvKnown,
      tradingValueText: s.accumulatedTradingValueKrwHangeul || "",
      market: market,
      marketStatus: s.marketStatus || ""
    };
  });
}

/**
 * 네이버페이 증권 테마 랭킹 + 테마별 주도주 조회 (?mode=themes)
 */
function handleThemes(params) {
  var limit = Math.max(1, Math.min(8, toNumber(params.limit, 5)));
  var cache = CacheService.getScriptCache();
  var cacheKey = "themes_resp_v5_" + limit;
  try {
    var cached = cache.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch (e) {}

  var rankUrl = "https://stock.naver.com/api/stockSecurity/rankings/v2/domestic/themes?sortType=changeRate&size=100&period=daily";
  var raw;
  try {
    raw = fetchJson(rankUrl);
  } catch (err) {
    return {
      ok: false,
      error: "테마 정보를 불러오지 못했습니다: " + ((err && err.message) ? String(err.message) : String(err))
    };
  }

  var topRaw = (raw && Array.isArray(raw.items)) ? raw.items : [];
  var sliced = topRaw.slice(0, limit);
  var themes = [];

  for (var i = 0; i < sliced.length; i++) {
    var item = sliced[i] || {};
    var no = String(item.code || "");
    var name = String(item.name || "");
    var rank = toNumber(item.ranking, i + 1);
    var changeRate = toNumber(item.changeRate, 0);
    var risingCount = toNumber(item.risingCount, 0);
    var fallingCount = toNumber(item.fallingCount, 0);
    var unchangedCount = toNumber(item.unchangedCount, 0);
    var totalCount = risingCount + fallingCount + unchangedCount;
    var riseRatio = totalCount > 0 ? round2((risingCount / totalCount) * 100) : 0;

    var totalTradingValue = toNumber(item.totalTradingValue, 0);
    var totalMarketCap = toNumber(item.totalMarketCap, 0);

    var topByChangeRate = Array.isArray(item.topByChangeRate) ? item.topByChangeRate : [];
    var topByTradingValue = Array.isArray(item.topByTradingValue) ? item.topByTradingValue : [];
    var topByMarketCap = Array.isArray(item.topByMarketCap) ? item.topByMarketCap : [];

    var detailMap = {};
    if (no) {
      try {
        var detailUrl = "https://stock.naver.com/api/domestic/market/theme/" + encodeURIComponent(no) + "/stocklist?sortType=marketCap&sortDirection=desc&size=100";
        var detailRes = fetchJson(detailUrl);
        var detailItems = (detailRes && Array.isArray(detailRes.items)) ? detailRes.items : [];
        detailItems.forEach(function(d) {
          if (d && d.itemCode) {
            detailMap[String(d.itemCode).trim()] = d;
          }
        });
      } catch (e) {
        detailMap = {};
      }
    }

    var rateMap = {};
    topByChangeRate.forEach(function(x) {
      if (x && x.code) rateMap[String(x.code)] = toNullableNumber(x.value);
    });
    var tvMap = {};
    topByTradingValue.forEach(function(x) {
      if (x && x.code) tvMap[String(x.code)] = toNullableNumber(x.value);
    });
    var capMap = {};
    topByMarketCap.forEach(function(x) {
      if (x && x.code) capMap[String(x.code)] = toNullableNumber(x.value);
    });

    var candidates = [];
    var seen = {};
    var rateSlice = topByChangeRate.slice(0, 3);
    for (var rIdx = 0; rIdx < rateSlice.length; rIdx++) {
      var rc = rateSlice[rIdx];
      if (rc && rc.code && !seen[String(rc.code)] && candidates.length < 3) {
        seen[String(rc.code)] = true;
        candidates.push({ code: String(rc.code), name: String(rc.name || "") });
      }
    }
    for (var tIdx = 0; tIdx < topByTradingValue.length && candidates.length < 3; tIdx++) {
      var tc = topByTradingValue[tIdx];
      if (tc && tc.code && !seen[String(tc.code)]) {
        seen[String(tc.code)] = true;
        candidates.push({ code: String(tc.code), name: String(tc.name || "") });
      }
    }

    var topTvCode = (topByTradingValue[0] && topByTradingValue[0].code) ? String(topByTradingValue[0].code) : "";
    var topCapCode = (topByMarketCap[0] && topByMarketCap[0].code) ? String(topByMarketCap[0].code) : "";

    var leaders = candidates.map(function(cand) {
      var code = cand.code;
      var detail = detailMap[code] || {};
      var krx = detail.krx || {};
      var price = toNumber(krx.currentPrice, 0);
      var chg = Object.prototype.hasOwnProperty.call(rateMap, code) ? rateMap[code] : null;
      var tv = Object.prototype.hasOwnProperty.call(tvMap, code) ? tvMap[code] : null;
      var cap = (Object.prototype.hasOwnProperty.call(capMap, code) && capMap[code] !== null)
        ? capMap[code]
        : toNumber(krx.marketCap, 0);

      var op = toNullableNumber(detail.operatingProfit);
      var sales = toNullableNumber(detail.sales);
      var ni = toNullableNumber(detail.netIncome);
      var assets = toNullableNumber(detail.totalAssets);
      var liabilities = toNullableNumber(detail.totalLiabilities);
      var equity = (assets !== null && liabilities !== null) ? (assets - liabilities) : null;

      var role = "상승률 상위";
      if (topTvCode && code === topTvCode) {
        role = "거래대금 1위";
      } else if (topCapCode && code === topCapCode) {
        role = "시총 1위";
      }

      return {
        code: code,
        name: String(detail.itemName || cand.name || code),
        price: price,
        changePct: chg,
        tradingValue: tv,
        tradingValueText: tv !== null ? formatKrwShort(tv) : "",
        marketCap: cap,
        marketCapText: formatKrwShort(cap),
        market: String(detail.marketType || ""),
        role: role,
        fundamentals: {
          per: toNullableNumber(detail.per),
          pbr: toNullableNumber(detail.pbr),
          roe: toNullableNumber(detail.roe),
          salesGrowth: toNullableNumber(detail.salesIncreaseRate),
          opGrowth: toNullableNumber(detail.operatingProfitIncreaseRate),
          operatingProfit: op,
          netIncome: ni,
          opMargin: (op !== null && sales !== null && sales > 0) ? round2((op / sales) * 100) : null,
          debtRatio: (assets !== null && liabilities !== null && equity !== null && equity > 0)
            ? round2((liabilities / equity) * 100) : null
        }
      };
    });

    var bigCaps = topByMarketCap.slice(0, 3).map(function(mc) {
      var capVal = toNumber(mc && mc.value, 0);
      return {
        code: String((mc && mc.code) || ""),
        name: String((mc && mc.name) || ""),
        marketCap: capVal,
        marketCapText: formatKrwShort(capVal)
      };
    });

    // [v7] 테마 대표 뉴스(최대 2건·7일 우선, 없으면 최신 1건) + 데이터 기반 상승 사유
    var themeNews = [];
    var seenNewsTitles = {};
    for (var nLead = 0; nLead < leaders.length && themeNews.length < 2; nLead++) {
      var leadNews = fetchStockNewsItems(leaders[nLead].code, 2, 7);
      for (var nItem = 0; nItem < leadNews.length && themeNews.length < 2; nItem++) {
        var nTitle = String(leadNews[nItem].title || "").trim();
        if (!nTitle || seenNewsTitles[nTitle]) continue;
        seenNewsTitles[nTitle] = true;
        themeNews.push(leadNews[nItem]);
      }
    }
    var lead0 = leaders[0] || {};
    var lead0Pct = (lead0.changePct !== null && lead0.changePct !== undefined && lead0.changePct !== "")
      ? Number(lead0.changePct) : null;
    var themeReason = "상승 " + risingCount + "/" + totalCount + "(" + riseRatio + "%)"
      + " · 거래대금 " + (formatKrwShort(totalTradingValue) || "집계중") + " 집중"
      + (lead0.name ? (" · 대장주 " + lead0.name + (lead0Pct !== null && isFinite(lead0Pct) ? (" " + (lead0Pct > 0 ? "+" : "") + lead0Pct.toFixed(2) + "%") : "")) : "");

    themes.push({
      rank: rank,
      no: no,
      name: name,
      changeRate: changeRate,
      risingCount: risingCount,
      fallingCount: fallingCount,
      unchangedCount: unchangedCount,
      totalCount: totalCount,
      riseRatio: riseRatio,
      totalTradingValue: totalTradingValue,
      totalTradingValueText: formatKrwShort(totalTradingValue),
      totalMarketCap: totalMarketCap,
      totalMarketCapText: formatKrwShort(totalMarketCap),
      leaders: leaders,
      bigCaps: bigCaps,
      reason: themeReason,
      news: themeNews
    });
  }

  var result = {
    ok: true,
    source: "naverTheme",
    sourceLabel: "네이버페이 증권 테마 랭킹",
    updatedAt: (topRaw[0] && topRaw[0].updatedAt) || new Date().toISOString(),
    marketStatus: (raw && raw.marketStatus) || "",
    items: themes
  };

  try {
    var outJson = JSON.stringify(result);
    if (outJson.length < 95000) cache.put(cacheKey, outJson, 300);
  } catch (e) {}

  return result;
}

/**
 * ?mode=tomorrow — 내일장 유망주 포착 (종합 100점, 정예 TOP 5)
 * 오늘 급등주(+12% 이상) 추격 제외 · 상위 테마 순환매/후발주 중 +1.0%~+11.99% 초입 후보를
 * 시장 온도(코스피·코스닥·원/달러·나스닥·S&P500) + 20일 차트·수위·뉴스·공시(DART/네이버)·기업정보·외인·기관 수급으로 채점.
 */
/**
 * [v10] 오늘(KST) KRX 거래일·휴장 여부 — 네이버 증권 시장 상태 API
 */
function fetchTodayMarketStatus_() {
  try {
    var res = fetchJson("https://stock.naver.com/api/stockSecurity/exchanges/market-status?exchanges=krx");
    var ex = (res && Array.isArray(res.exchanges)) ? res.exchanges : [];
    for (var i = 0; i < ex.length; i++) {
      if (String(ex[i].exchange || "").toLowerCase() !== "krx") continue;
      var sts = Array.isArray(ex[i].statuses) ? ex[i].statuses : [];
      for (var j = 0; j < sts.length; j++) {
        var s = sts[j];
        if (String(s.marketType || "") === "KOSPI" && String(s.stockType || "") === "stock") {
          return {
            today: s.today || null,
            latest: s.latest || null,
            next: s.next || null,
            serverTime: String(res.serverTime || "")
          };
        }
      }
    }
  } catch (e) {}
  return null;
}

/**
 * ?mode=tomorrow — 장전 선물(NQ=F)·환율 preMarket (v10)
 * - asOf: 실제 선물 견적 시각(ISO) / asOfKst: KST 표시용
 * - scoreDelta는 아래 조건을 모두 만족할 때만 rawScoreDelta를 반영한다:
 *     평일(월~금) 08:00~09:00 KST AND 오늘 KRX 거래일(isHoliday 아님) AND 선물 견적이 15분 이내 최신
 * - 그 외(휴장일·주말·장중·장후·오래된 선물)는 scoreDelta 0, applyReason에 사유를 남긴다.
 */
function fetchTomorrowPreMarket(macro, ctx) {
  var nowMs = (ctx && typeof ctx.nowMs === "number") ? ctx.nowMs : Date.now();
  var pre = {
    session: "PREMARKET",
    tone: "neutral",
    scoreDelta: 0,
    rawScoreDelta: 0,
    applied: false,
    applyReason: "",
    futures: null,
    futuresSource: null,
    futuresFresh: false,
    asOf: null,
    asOfKst: "",
    summary: ""
  };

  var fPct = null;
  var fTimeMs = null;
  try {
    var fRes = fetchJson("https://polling.finance.naver.com/api/realtime/worldstock/index/NQ=F");
    var f0 = fRes && Array.isArray(fRes.datas) && fRes.datas[0];
    if (f0) {
      fPct = toNumber(f0.fluctuationsRatioRaw || f0.fluctuationsRatio, 0);
      pre.futures = { name: "나스닥 선물", changePct: round2(fPct) };
      pre.futuresSource = "naver";
      var fAt = String(f0.localTradedAt || f0.tradedAt || "");
      if (fAt) {
        var fAtMs = Date.parse(fAt);
        if (!isNaN(fAtMs)) fTimeMs = fAtMs;
      }
    }
  } catch (e) {}

  // 네이버 NQ=F가 datas: [] 를 주므로 Yahoo Finance 차트로 대체
  if (pre.futures === null) {
    try {
      var yData = fetchJson("https://query1.finance.yahoo.com/v8/finance/chart/NQ=F?interval=1d&range=2d");
      var yRes = (yData && yData.chart && Array.isArray(yData.chart.result)) ? yData.chart.result[0] : null;
      if (yRes) {
        var yMeta = yRes.meta || {};
        var yPrice = toNumber(yMeta.regularMarketPrice, 0);
        var yPrev = toNumber(yMeta.previousClose, 0) || toNumber(yMeta.chartPreviousClose, 0);
        if (!(yPrice > 0 && yPrev > 0)) {
          var yQuote = (yRes.indicators && Array.isArray(yRes.indicators.quote)) ? yRes.indicators.quote[0] : null;
          var yCloses = (yQuote && Array.isArray(yQuote.close)) ? yQuote.close : [];
          var yValid = yCloses.filter(function (v) { return typeof v === "number" && v > 0; });
          if (yValid.length >= 2) {
            if (!(yPrice > 0)) yPrice = yValid[yValid.length - 1];
            yPrev = yValid[yValid.length - 2];
          }
        }
        if (yPrice > 0 && yPrev > 0) {
          fPct = ((yPrice - yPrev) / yPrev) * 100;
          pre.futures = { name: "나스닥 선물", changePct: round2(fPct) };
          pre.futuresSource = "yahoo";
          var yRt = toNumber(yMeta.regularMarketTime, 0);
          if (yRt > 0) {
            fTimeMs = yRt * 1000;
          } else if (Array.isArray(yRes.timestamp) && yRes.timestamp.length) {
            var yLastTs = toNumber(yRes.timestamp[yRes.timestamp.length - 1], 0);
            if (yLastTs > 0) fTimeMs = yLastTs * 1000;
          }
        }
      }
    } catch (e2) {}
  }

  if (fTimeMs && fTimeMs > 0) {
    pre.asOf = new Date(fTimeMs).toISOString();
    pre.asOfKst = Utilities.formatDate(new Date(fTimeMs), "Asia/Seoul", "yyyy-MM-dd HH:mm");
    var ageMs = nowMs - fTimeMs;
    pre.futuresFresh = (ageMs >= -5 * 60 * 1000) && (ageMs <= 15 * 60 * 1000);
  }

  var raw = 0;
  if (pre.futures) {
    if (fPct >= 0.6) raw += 4;
    else if (fPct > 0) raw += 2;
    else if (fPct <= -1.0) raw -= 5;
    else if (fPct < 0) raw -= 2;
  }

  var fxPct = (macro && macro.usdKrw) ? toNumber(macro.usdKrw.changePct, 0) : 0;
  if (fxPct >= 0.6) raw -= 3;
  else if (fxPct <= -0.4) raw += 2;
  raw = Math.round(clampNum(raw, -8, 6));
  pre.rawScoreDelta = raw;

  var isWeekday = !!(ctx && ctx.isWeekday);
  var mins = (ctx && typeof ctx.minutes === "number") ? ctx.minutes : -1;
  var isTradingDay = !!(ctx && ctx.isTradingDay);
  var isHoliday = !!(ctx && ctx.isHoliday);
  var inWindow = isWeekday && mins >= 8 * 60 && mins < 9 * 60;
  var apply = false;
  var reason = "";
  if (!pre.futures) {
    reason = "선물 시세 없음 — 미반영";
  } else if (!isWeekday) {
    reason = "주말 미반영";
  } else if (isHoliday || !isTradingDay) {
    reason = "휴장일 미반영";
  } else if (!inWindow) {
    if (mins >= 0 && mins < 8 * 60) reason = "장전 시간(08:00) 전 — 미반영";
    else reason = "장전 외(장중·장후) 미반영";
  } else if (!pre.futuresFresh) {
    reason = "선물 견적 15분 이상 지연 — 미반영";
  } else {
    apply = true;
    reason = "장전 반영";
  }
  pre.applied = apply;
  pre.applyReason = reason;
  pre.scoreDelta = apply ? raw : 0;

  if (pre.scoreDelta >= 3) pre.tone = "strong";
  else if (pre.scoreDelta <= -3) pre.tone = "weak";
  else pre.tone = "neutral";

  var parts = [];
  if (pre.futures) parts.push("나스닥선물 " + (pre.futures.changePct > 0 ? "+" : "") + pre.futures.changePct + "%");
  if (macro && macro.usdKrw) parts.push("환율 " + (fxPct > 0 ? "+" : "") + round2(fxPct) + "%");
  parts.push(pre.tone === "strong" ? "장전 우호" : (pre.tone === "weak" ? "장전 경계" : "장전 중립"));
  pre.summary = parts.join(" · ");
  return pre;
}

function clampNum(n, minVal, maxVal) {
  return Math.max(minVal, Math.min(maxVal, n));
}

function decodeHtmlEntities(s) {
  return String(s == null ? "" : s)
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ");
}

/**
 * 급등주 목록 원본(원 단위 거래대금 포함) — ?mode=tomorrow 전용
 */
function fetchTomorrowMovers(market, size) {
  var url = "https://m.stock.naver.com/api/stocks/up/" + market + "?page=1&pageSize=" + size;
  var pf = consumeTomorrowPrefetch_("mover_" + market);
  var data = pf.hit ? pf.value : fetchJson(url);
  var stocks = (data && Array.isArray(data.stocks)) ? data.stocks : [];
  return stocks.map(function (s) {
    return {
      code: String(s.itemCode || ""),
      name: String(s.stockName || ""),
      market: market,
      price: toNumber(s.closePrice, 0),
      changePct: toNumber(s.fluctuationsRatio, 0),
      volume: toNumber(s.accumulatedTradingVolumeRaw || s.accumulatedTradingVolume, 0),
      tradingValue: toNumber(s.accumulatedTradingValueRaw, 0),
      marketStatus: String(s.marketStatus || ""),
      tradableStatus: String(s.tradableStatus || "tradable"),
      tradableStatusCode: String(s.tradableStatusCode || "ok"),
      stockEndType: String(s.stockEndType || "stock")
    };
  });
}

function fetchTomorrowMarketMacro(avgTopThemePct) {
  var kospi = null, kosdaq = null, usdKrw = null, nasdaq = null, sp500 = null;
  var marketStatus = "CLOSE";

  try {
    var kPf = consumeTomorrowPrefetch_("macro_kospi");
    var kRes = kPf.hit ? kPf.value : fetchJson("https://polling.finance.naver.com/api/realtime/domestic/index/KOSPI");
    var k0 = kRes && Array.isArray(kRes.datas) && kRes.datas[0];
    if (k0) {
      var kVal = toNumber(k0.closePriceRaw || k0.closePrice, 0);
      var kPct = toNumber(k0.fluctuationsRatioRaw || k0.fluctuationsRatio, 0);
      marketStatus = String(k0.marketStatus || marketStatus);
      kospi = {
        name: "코스피",
        value: kVal,
        valueText: kVal ? kVal.toLocaleString("ko-KR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "",
        changePct: kPct,
        marketStatus: String(k0.marketStatus || ""),
        tradedAt: String(k0.localTradedAt || "")
      };
    }
  } catch (e) {}

  try {
    var qPf = consumeTomorrowPrefetch_("macro_kosdaq");
    var qRes = qPf.hit ? qPf.value : fetchJson("https://polling.finance.naver.com/api/realtime/domestic/index/KOSDAQ");
    var q0 = qRes && Array.isArray(qRes.datas) && qRes.datas[0];
    if (q0) {
      var qVal = toNumber(q0.closePriceRaw || q0.closePrice, 0);
      var qPct = toNumber(q0.fluctuationsRatioRaw || q0.fluctuationsRatio, 0);
      if (!marketStatus && q0.marketStatus) marketStatus = String(q0.marketStatus);
      kosdaq = {
        name: "코스닥",
        value: qVal,
        valueText: qVal ? qVal.toLocaleString("ko-KR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "",
        changePct: qPct,
        marketStatus: String(q0.marketStatus || ""),
        tradedAt: String(q0.localTradedAt || "")
      };
    }
  } catch (e) {}

  try {
    var fxPf = consumeTomorrowPrefetch_("macro_fx");
    var fxRes = fxPf.hit ? fxPf.value : fetchJson("https://m.stock.naver.com/front-api/marketIndex/prices?category=exchange&reutersCode=FX_USDKRW");
    var fx0 = Array.isArray(fxRes) ? fxRes[0] : (fxRes && Array.isArray(fxRes.result) ? fxRes.result[0] : null);
    if (fx0) {
      var fxVal = toNumber(fx0.closePrice, 0);
      var fxPct = toNumber(fx0.fluctuationsRatio, 0);
      usdKrw = {
        name: "원/달러",
        value: fxVal,
        valueText: fxVal ? fxVal.toLocaleString("ko-KR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "원" : "",
        changePct: fxPct,
        tradedAt: String(fx0.localTradedAt || "")
      };
    }
  } catch (e) {}

  try {
    var nPf = consumeTomorrowPrefetch_("macro_nasdaq");
    var nRes = nPf.hit ? nPf.value : fetchJson("https://polling.finance.naver.com/api/realtime/worldstock/index/.IXIC");
    var n0 = nRes && Array.isArray(nRes.datas) && nRes.datas[0];
    if (n0) {
      var nVal = toNumber(n0.closePriceRaw || n0.closePrice, 0);
      var nPct = toNumber(n0.fluctuationsRatioRaw || n0.fluctuationsRatio, 0);
      nasdaq = {
        name: String(n0.indexName || "나스닥 종합"),
        value: nVal,
        valueText: nVal ? nVal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "",
        changePct: nPct,
        tradedAt: String(n0.localTradedAt || "")
      };
    }
  } catch (e) {}

  try {
    var sPf = consumeTomorrowPrefetch_("macro_sp500");
    var sRes = sPf.hit ? sPf.value : fetchJson("https://polling.finance.naver.com/api/realtime/worldstock/index/.INX");
    var s0 = sRes && Array.isArray(sRes.datas) && sRes.datas[0];
    if (s0) {
      var sVal = toNumber(s0.closePriceRaw || s0.closePrice, 0);
      var sPct = toNumber(s0.fluctuationsRatioRaw || s0.fluctuationsRatio, 0);
      sp500 = {
        name: String(s0.indexName || "S&P 500"),
        value: sVal,
        valueText: sVal ? sVal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "",
        changePct: sPct,
        tradedAt: String(s0.localTradedAt || "")
      };
    }
  } catch (e) {}

  // [v10.2] 지수 추세(MA5·MA20) — 오늘 기준 45일 전~오늘 종가 이력, 실패 시 null
  var todayYmdKst = Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd");
  var kospiTrend = computeIndexTrend_("KOSPI", todayYmdKst);
  var kosdaqTrend = computeIndexTrend_("KOSDAQ", todayYmdKst);
  if (kospi) kospi.trend = kospiTrend;
  if (kosdaq) kosdaq.trend = kosdaqTrend;

  // [v10.2] 시장 온도 대칭 감점 — 상승 가점과 같은 폭으로 하락 감점
  var temp = 50;
  if (kospi) {
    if (kospi.changePct > 0) { temp += 8; if (kospi.changePct > 1) temp += 4; }
    else if (kospi.changePct < 0) { temp -= 8; if (kospi.changePct < -1) temp -= 4; }
  }
  if (kosdaq) {
    if (kosdaq.changePct > 0) { temp += 8; if (kosdaq.changePct > 1) temp += 4; }
    else if (kosdaq.changePct < 0) { temp -= 8; if (kosdaq.changePct < -1) temp -= 4; }
  }
  if (nasdaq) {
    if (nasdaq.changePct > 0) { temp += 6; if (nasdaq.changePct > 1) temp += 3; }
    else if (nasdaq.changePct < 0) { temp -= 6; if (nasdaq.changePct < -1) temp -= 3; }
  }
  if (sp500) {
    if (sp500.changePct > 0) temp += 5;
    else if (sp500.changePct < 0) temp -= 5;
  }
  if (usdKrw) {
    if (usdKrw.changePct < 0) temp += 4;
    else if (usdKrw.changePct > 0.5) temp -= 4;
  }
  if (typeof avgTopThemePct === "number") {
    if (avgTopThemePct > 3) temp += 5;
    else if (avgTopThemePct < 0) temp -= 3;
  }
  temp = Math.round(clampNum(temp, 0, 100));

  // [v10.2] 레짐 감점: KOSPI·KOSDAQ 둘 다 20일선 아래 −6, 하나만 아래 −3, 둘 다 위 0, 추세 없음 0
  var kAboveMa20 = (kospiTrend && typeof kospiTrend.aboveMa20 === "boolean") ? kospiTrend.aboveMa20 : null;
  var qAboveMa20 = (kosdaqTrend && typeof kosdaqTrend.aboveMa20 === "boolean") ? kosdaqTrend.aboveMa20 : null;
  var regimePenaltyVal = 0;
  if (kAboveMa20 !== null && qAboveMa20 !== null) {
    if (kAboveMa20 === false && qAboveMa20 === false) regimePenaltyVal = -6;
    else if (kAboveMa20 === false || qAboveMa20 === false) regimePenaltyVal = -3;
  }

  var tone = temp >= 65 ? "bullish" : (temp >= 45 ? "neutral" : "caution");

  function fmtIdx(idx) {
    if (!idx) return "";
    var s = idx.changePct > 0 ? "+" : "";
    return idx.name + " " + s + round2(idx.changePct) + "%";
  }
  var headlineParts = [];
  if (kospi) headlineParts.push(fmtIdx(kospi));
  if (kosdaq) headlineParts.push(fmtIdx(kosdaq));
  if (nasdaq) headlineParts.push("美 " + fmtIdx(nasdaq));
  if (usdKrw) {
    var fxSign = usdKrw.changePct > 0 ? "+" : "";
    headlineParts.push("원/달러 " + usdKrw.value.toLocaleString("ko-KR", { maximumFractionDigits: 1 }) + "원(" + fxSign + round2(usdKrw.changePct) + "%)");
  }
  var headline = headlineParts.join(" · ");

  var comment = tone === "bullish"
    ? "지수·테마 모멘텀이 살아 있어 후발·순환매 접근이 비교적 유리한 환경"
    : (tone === "neutral" ? "혼조·선별 장세 — 거래대금과 정배열 확인 후 소액 분할 접근 권장" : "변동성·경계 구간 — 추격매수 금지, 현금 비중 유지 권장");

  return {
    marketStatus: marketStatus,
    macro: {
      kospi: kospi,
      kosdaq: kosdaq,
      usdKrw: usdKrw,
      nasdaq: nasdaq,
      sp500: sp500,
      temperature: temp,
      tone: tone,
      headline: headline,
      comment: comment,
      regime: {
        kospiAboveMa20: kAboveMa20,
        kosdaqAboveMa20: qAboveMa20,
        penalty: regimePenaltyVal
      }
    }
  };
}

function fetchRealtimeBatch(codes) {
  var map = {};
  if (!Array.isArray(codes) || !codes.length) return map;
  var chunkSize = 30;
  var items = [];
  for (var i = 0; i < codes.length; i += chunkSize) {
    var chunk = codes.slice(i, i + chunkSize);
    if (!chunk.length) continue;
    items.push({
      key: "rt_" + i,
      url: "https://polling.finance.naver.com/api/realtime/domestic/stock/" + chunk.join(",")
    });
  }
  var batch = fetchJsonBatch_(items, 20);
  Object.keys(batch).forEach(function(k) {
    try {
      var res = batch[k];
      var datas = (res && Array.isArray(res.datas)) ? res.datas : [];
      datas.forEach(function(d) {
        if (d && d.itemCode) map[String(d.itemCode).trim()] = d;
      });
    } catch (e) {}
  });
  return map;
}

function fetchPriceHistory20(code) {
  try {
    var arr = fetchJson("https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/price?pageSize=20");
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

/**
 * [v6] 일봉 이력(최근 N거래일, 오래된 날짜 → 최신 날짜 순)
 * 네이버 모바일 시세 API: 날짜·시가·고가·저가·종가·거래량
 */
function fetchPriceHistoryDaily(code, size) {
  try {
    var n = size || 60;
    var pf = consumeTomorrowPrefetch_("price_" + code);
    var arr = pf.hit ? pf.value : fetchJson("https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/price?pageSize=" + n);
    if (!Array.isArray(arr)) return [];
    var rows = arr.map(function(r) {
      return {
        date: String(r.localTradedAt || r.localTradedTime || "").slice(0, 10),
        open: toNumber(r.openPrice, null),
        high: toNumber(r.highPrice, null),
        low: toNumber(r.lowPrice, null),
        close: toNumber(r.closePrice, null),
        volume: toNumber(r.accumulatedTradingVolume, 0)
      };
    }).filter(function(x) { return x.date && x.close !== null && x.close > 0; });
    rows.sort(function(a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
    return rows;
  } catch (e) {
    return [];
  }
}

/**
 * [v10.2] 일봉 이력 내림차순 조회 — fetchPriceHistoryDaily 결과(오름차순)를 뒤집어
 *         기존 priceHist와 같은 내림차순·같은 필드명으로 반환
 */
function fetchPriceHistoryDesc_(code, size) {
  var asc = fetchPriceHistoryDaily(code, size || 60);
  if (!Array.isArray(asc) || !asc.length) return [];
  return asc.slice().reverse().map(function(r) {
    return {
      localTradedAt: r.date,
      openPrice: r.open,
      highPrice: r.high,
      lowPrice: r.low,
      closePrice: r.close,
      accumulatedTradingVolume: r.volume
    };
  });
}

/**
 * [v10.2] 지수 일봉 추세 — 오늘 기준 45일 전~오늘 종가로 ma5·ma20·aboveMa20·chg5dPct 계산
 *        실패 시 null (예외 삼킴)
 */
function computeIndexTrend_(symbol, todayYmd) {
  try {
    var today = String(todayYmd || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return null;
    var startYmd = addDaysYmd_(today, -45).replace(/-/g, "");
    var endYmd = today.replace(/-/g, "");
    var map = fetchSiseJsonDaily_(symbol, startYmd, endYmd);
    var dates = Object.keys(map || {}).sort();
    var closes = dates.map(function(d) { return Number(map[d] && map[d].close) || 0; }).filter(function(v) { return v > 0; });
    if (closes.length < 5) return null;
    var n = closes.length;
    var last = closes[n - 1];
    var ma5 = round2(closes.slice(-5).reduce(function(a, b) { return a + b; }, 0) / 5);
    var ma20 = n >= 20 ? round2(closes.slice(-20).reduce(function(a, b) { return a + b; }, 0) / 20) : null;
    var prev5 = n >= 6 ? closes[n - 6] : null;
    return {
      ma5: ma5,
      ma20: ma20,
      aboveMa20: ma20 !== null ? (last >= ma20) : null,
      chg5dPct: (prev5 && prev5 > 0) ? round2(((last - prev5) / prev5) * 100) : null
    };
  } catch (e) {
    return null;
  }
}

/**
 * [v6] 해외 종목 일봉 이력(최근 3개월, 오래된 날짜 → 최신 날짜 순) — 야후 차트 API
 */
function fetchYahooPriceHistoryDaily(ticker) {
  var candidates = [];
  var t = String(ticker || "").trim();
  if (t) {
    candidates.push(t);
    var stripped = t.replace(/\.[A-Za-z]+$/, "");
    if (stripped && stripped !== t) candidates.push(stripped);
  }
  for (var c = 0; c < candidates.length; c++) {
    try {
      var url = "https://query1.finance.yahoo.com/v8/finance/chart/" +
        encodeURIComponent(candidates[c]) + "?range=3mo&interval=1d";
      var data = fetchJson(url);
      var result = data && data.chart && data.chart.result && data.chart.result[0];
      if (!result) continue;
      var ts = result.timestamp || [];
      var q = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
      var rows = [];
      for (var i = 0; i < ts.length; i++) {
        var close = q.close && q.close[i] !== null && q.close[i] !== undefined ? Number(q.close[i]) : null;
        if (close === null || !isFinite(close) || close <= 0) continue;
        rows.push({
          date: Utilities.formatDate(new Date(ts[i] * 1000), "America/New_York", "yyyy-MM-dd"),
          open: q.open && q.open[i] !== null ? round2(Number(q.open[i])) : null,
          high: q.high && q.high[i] !== null ? round2(Number(q.high[i])) : null,
          low: q.low && q.low[i] !== null ? round2(Number(q.low[i])) : null,
          close: round2(close),
          volume: q.volume && q.volume[i] ? Number(q.volume[i]) : 0
        });
      }
      rows.sort(function(a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
      if (rows.length) return rows.slice(-60);
    } catch (e) {}
  }
  return [];
}

function fetchInvestorTrend(code) {
  try {
    var pf = consumeTomorrowPrefetch_("trend_" + code);
    var arr = pf.hit ? pf.value : fetchJson("https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/trend");
    return Array.isArray(arr) ? arr : null;
  } catch (e) {
    return null;
  }
}

function fetchRecentNews3d(code) {
  try {
    var pf = consumeTomorrowPrefetch_("news_" + code);
    var groups = pf.hit ? pf.value : fetchJson("https://m.stock.naver.com/api/news/stock/" + encodeURIComponent(code) + "?page=1&pageSize=5");
    if (!Array.isArray(groups)) return { items: [], latestHoursAgo: null, ok: false };

    var all = [];
    groups.forEach(function(g) {
      var items = (g && Array.isArray(g.items)) ? g.items : [];
      items.forEach(function(it) { all.push(it); });
    });

    var nowMs = Date.now();
    var limitMs = 72 * 3600 * 1000;
    var parsed = [];

    for (var i = 0; i < all.length; i++) {
      var it = all[i] || {};
      var dtStr = String(it.datetime || "").trim();
      var m = dtStr.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
      var dtMs = null;
      var formatted = dtStr;
      if (m) {
        formatted = m[1] + "-" + m[2] + "-" + m[3] + " " + m[4] + ":" + m[5];
        dtMs = Date.parse(m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":00+09:00");
      }
      if (dtMs && !isNaN(dtMs) && (nowMs - dtMs) <= limitMs) {
        parsed.push({
          title: decodeHtmlEntities(it.titleFull || it.title || ""),
          office: String(it.officeName || ""),
          datetime: formatted,
          url: String(it.mobileNewsUrl || ""),
          _ms: dtMs
        });
      }
    }

    parsed.sort(function(a, b) { return b._ms - a._ms; });
    var top2 = parsed.slice(0, 2);
    var latestHoursAgo = top2.length ? ((nowMs - top2[0]._ms) / 3600000) : null;
    var cleanItems = top2.map(function(x) {
      return { title: x.title, office: x.office, datetime: x.datetime, url: x.url };
    });
    // [v10.2] 종목 뉴스 필터용 풀(최신 12건) — 표시용 items(top2)는 기존 그대로
    var pool = parsed.slice(0, 12).map(function(x) {
      return { title: x.title, office: x.office, datetime: x.datetime, url: x.url };
    });

    return { items: cleanItems, pool: pool, latestHoursAgo: latestHoursAgo, ok: true };
  } catch (e) {
    return { items: [], pool: [], latestHoursAgo: null, ok: false };
  }
}

function fetchCombinedDisclosures90d(code) {
  var combined = [];
  var cutoffMs = Date.now() - 30 * 24 * 3600 * 1000;
  var naverOk = false;
  var dartOk = false;

  try {
    var pf = consumeTomorrowPrefetch_("disc_" + code);
    var naverList = pf.hit ? pf.value : fetchJson("https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/disclosure");
    if (Array.isArray(naverList)) {
      naverOk = true;
      naverList.forEach(function(item) {
        var dtStr = String(item.datetime || "");
        var dateOnly = dtStr.length >= 10 ? dtStr.slice(0, 10) : dtStr;
        var ms = Date.parse(dateOnly);
        if (isNaN(ms) || ms >= cutoffMs) {
          combined.push({
            title: decodeHtmlEntities(item.title || ""),
            date: dateOnly,
            source: "naver",
            url: ""
          });
        }
      });
    }
  } catch (e) {}

  try {
    var dartRes = fetchDartDisclosures(code);
    if (dartRes && Array.isArray(dartRes.dartDisclosures)) {
      dartOk = (String(dartRes.dartStatus || "") === "ok");
      dartRes.dartDisclosures.forEach(function(d) {
        combined.push({
          title: decodeHtmlEntities(d.title || ""),
          date: String(d.date || ""),
          source: "dart",
          url: String(d.url || "")
        });
      });
    }
  } catch (e) {}

  combined.sort(function(a, b) { return String(b.date || "").localeCompare(String(a.date || "")); });
  return { items: combined.slice(0, 40), naverOk: naverOk, dartOk: dartOk };
}

/**
 * [v10] 내일장 진입·목표 계획 (프런트 v16과 동일 공식, 서버 스냅샷 기록용)
 */
/**
 * [v10.2] 내일장 진입·목표 계획 — KRX 호가단위 반올림 + 1차 진입 밴드(entryHigh, +1%) 포함
 *         저항 캡·손익비 필터는 applyResistanceAndRRFilter_ 에서 처리 (plan 계산 직후 호출)
 */
function computeTomorrowPlan_(c, atrRaw, ma5v) {
  var price = toNumber(c && c.price, 0);
  if (!(price > 0)) return null;
  var dayRange = Math.max(0, toNumber(c.high, 0) - toNumber(c.low, 0));
  var atrVal = (atrRaw && atrRaw > 0) ? atrRaw : Math.max(dayRange, price * 0.02);
  var atrLabel = (atrRaw && atrRaw > 0) ? "ATR14" : "간이 ATR(당일 고저폭)";
  var stopDist = Math.min(price * (TOMORROW_PLAN.maxStopPct / 100), Math.max(price * (TOMORROW_PLAN.minStopPct / 100), TOMORROW_PLAN.atrStopMult * atrVal));
  var entry1 = roundToTickKrx_(price, "nearest");
  var entryHigh = roundToTickKrx_(price * (1 + TOMORROW_PLAN.entryBandPct / 100), "up");
  var stop = roundToTickKrx_(price - stopDist, "nearest");
  if (!(stop > 0) || stop >= entry1) stop = roundToTickKrx_(price * (1 - TOMORROW_PLAN.minStopPct / 100), "nearest");
  var risk = entry1 - stop;
  var ma5 = toNumber(ma5v, 0);
  var entry2Raw = Math.max(stop + risk * 0.3, Math.min(price - 0.7 * atrVal, (ma5 > 0 && ma5 < price) ? ma5 : price - 0.7 * atrVal));
  var entry2 = roundToTickKrx_(entry2Raw, "nearest");
  // stop < entry2 < entry1 보장
  if (entry2 >= entry1) entry2 = roundToTickKrx_(entry1 - 1, "down");
  if (entry2 <= stop) entry2 = roundToTickKrx_(stop + 1, "up");
  if (entry2 >= entry1) entry2 = roundToTickKrx_(entry1 - 1, "down");
  var t1 = roundToTickKrx_(entry1 + TOMORROW_PLAN.t1R * risk, "nearest");
  var t2 = roundToTickKrx_(entry1 + TOMORROW_PLAN.t2R * risk, "nearest");
  var t3 = roundToTickKrx_(entry1 + TOMORROW_PLAN.t3R * risk, "nearest");
  var gapAbandon = roundToTickKrx_(price * (1 + TOMORROW_PLAN.gapAbandonPct / 100), "nearest");
  return {
    entry1: entry1,
    entryHigh: entryHigh,
    entry2: entry2,
    stop: stop,
    t1: t1,
    t2: t2,
    t3: t3,
    gapAbandon: gapAbandon,
    atr14: Math.round(atrVal),
    atrLabel: atrLabel,
    resistanceCapped: false,
    rrT1Net: null,
    rrT2Net: null,
    riskPct: round2(risk / entry1 * 100),
    t1Pct: round2((t1 / entry1 - 1) * 100)
  };
}

/**
 * [v10.2] 20일 고점 저항·비용 후 최소 손익비 필터 (plan 계산 직후 호출)
 *   - high20 > entry1 이고 (high20 − entry1) < 1.0R → 제외
 *   - t1 이 high20 보다 높으면 t1 = roundToTickKrx_(high20, "down") 로 저항 캡
 *   - 비용 0.23% 차감 후 T1 순손익비 < 1.0 또는 T2 < 2.0 → 제외
 * 반환: { ok, kind: ""|"resistance"|"rr", reason }
 */
function applyResistanceAndRRFilter_(plan, high20, resMult) {
  if (!plan) return { ok: true, kind: "", reason: "" };
  var entry1 = Number(plan.entry1) || 0;
  var stop = Number(plan.stop) || 0;
  var h20 = Number(high20) || 0;
  var risk = entry1 - stop;
  if (!(entry1 > 0) || !(risk > 0)) {
    return { ok: false, kind: "rr", reason: "손절 거리 계산 불가 — 손익비 부족 제외" };
  }
  var rm = (typeof resMult === "number" && resMult > 0) ? resMult : 1.0;
  if (h20 > entry1 && (h20 - entry1) < rm * risk) {
    return { ok: false, kind: "resistance", reason: "20일 고점 저항까지 " + (rm === 1.0 ? "1R" : rm + "R") + " 미만 — 손익비 부족 제외" };
  }
  var resistanceCapped = false;
  if (h20 > entry1 && (h20 - entry1) < (plan.t1 - entry1)) {
    plan.t1 = roundToTickKrx_(h20, "down");
    resistanceCapped = true;
  }
  var entryHigh = plan.entryHigh || roundToTickKrx_(entry1 * (1 + TOMORROW_PLAN.entryBandPct / 100), "up");
  var costPerShare = entry1 * TOMORROW_PLAN.costPct / 100;
  var netRisk = risk + costPerShare;
  var rrT1Net = netRisk > 0 ? round2((plan.t1 - entry1 - costPerShare) / netRisk) : 0;
  var rrT2Net = netRisk > 0 ? round2((plan.t2 - entry1 - costPerShare) / netRisk) : 0;
  plan.entryHigh = entryHigh;
  plan.resistanceCapped = resistanceCapped;
  plan.rrT1Net = rrT1Net;
  plan.rrT2Net = rrT2Net;
  plan.riskPct = round2(risk / entry1 * 100);
  plan.t1Pct = round2((plan.t1 / entry1 - 1) * 100);
  if (rrT1Net < TOMORROW_PLAN.minT1NetRR || rrT2Net < TOMORROW_PLAN.minT2NetRR) {
    return { ok: false, kind: "rr", reason: "비용 후 최소 손익비 미달 — 손익비 부족 제외" };
  }
  return { ok: true, kind: "", reason: "" };
}

function getElapsedMarketRatioKst() {
  var tz = "Asia/Seoul";
  var now = new Date();
  var hh = Number(Utilities.formatDate(now, tz, "HH"));
  var mm = Number(Utilities.formatDate(now, tz, "mm"));
  var mins = hh * 60 + mm;
  var openMins = 9 * 60;
  var closeMins = 15 * 60 + 30;
  if (mins <= openMins) return 0.15;
  if (mins >= closeMins) return 1.0;
  return clampNum((mins - openMins) / 390, 0.15, 1.0);
}

function handleTomorrow(params) {
  var startedAt = Date.now();
  var timingMs = { pre: 0, realtimeBatch: 0, loop: 0, total: 0 };
  var limit = Math.max(1, Math.min(10, toNumber(params.limit, 5)));
  var includePool = false;
  try {
    var ipRaw = params ? params.includePool : "";
    var ipStr = String(ipRaw).trim().toLowerCase();
    includePool = (ipRaw === true || ipRaw === 1 || ipStr === "1" || ipStr === "true");
  } catch (e) { includePool = false; }
  // [v10.2] nocache(1/"1"/true) → 캐시 읽기만 건너뜀(새 결과는 기존처럼 저장)
  var nocache = false;
  try {
    var ncRaw = params ? params.nocache : "";
    var ncStr = String(ncRaw).trim().toLowerCase();
    nocache = (ncRaw === true || ncRaw === 1 || ncStr === "1" || ncStr === "true");
  } catch (e) { nocache = false; }
  var cache = CacheService.getScriptCache();
  var cacheKey = "tomorrow_resp_v5_" + limit + (includePool ? "_pool" : "");
  var failCdKey = "tomorrow_fail_cd_v5_" + limit + (includePool ? "_pool" : "");
  if (!nocache) {
    try {
      var cached = cache.get(cacheKey);
      if (cached) return JSON.parse(cached);
      var cdCached = cache.get(failCdKey);
      if (cdCached) return JSON.parse(cdCached);
    } catch (e) {}
  }

  var now = new Date();
  var tz = "Asia/Seoul";
  var generatedAtKst = Utilities.formatDate(now, tz, "yyyy-MM-dd HH:mm");
  var todayKst = Utilities.formatDate(now, tz, "yyyy-MM-dd");
  var nowHour = Number(Utilities.formatDate(now, tz, "HH"));
  var nowMin = Number(Utilities.formatDate(now, tz, "mm"));
  var nowMinutes = nowHour * 60 + nowMin;
  var dow = Number(Utilities.formatDate(now, tz, "u")); // 1=Mon ... 7=Sun
  var isWeekday = dow >= 1 && dow <= 5;

  // 0. 오늘(KST) KRX 거래일 여부(휴장일 판별)
  var krxStatus = fetchTodayMarketStatus_();
  var todayInfo = (krxStatus && krxStatus.today) ? krxStatus.today : null;
  var apiTradingDay = (todayInfo && typeof todayInfo.isTradingDay === "boolean") ? todayInfo.isTradingDay : null;
  var holidayName = (todayInfo && todayInfo.holidayDescription) ? String(todayInfo.holidayDescription) : "";

  // [v10.3.1] 사전 고정 9콜(지수5 + 급등주2 + siseJson2) 병렬 프리페치
  var startYmd = addDaysYmd_(todayKst, -45).replace(/-/g, "");
  var endYmd = todayKst.replace(/-/g, "");
  __tomorrowPrefetchMap = fetchJsonBatch_([
    { key: "macro_kospi", url: "https://polling.finance.naver.com/api/realtime/domestic/index/KOSPI" },
    { key: "macro_kosdaq", url: "https://polling.finance.naver.com/api/realtime/domestic/index/KOSDAQ" },
    { key: "macro_fx", url: "https://m.stock.naver.com/front-api/marketIndex/prices?category=exchange&reutersCode=FX_USDKRW" },
    { key: "macro_nasdaq", url: "https://polling.finance.naver.com/api/realtime/worldstock/index/.IXIC" },
    { key: "macro_sp500", url: "https://polling.finance.naver.com/api/realtime/worldstock/index/.INX" },
    { key: "mover_KOSPI", url: "https://m.stock.naver.com/api/stocks/up/KOSPI?page=1&pageSize=30" },
    { key: "mover_KOSDAQ", url: "https://m.stock.naver.com/api/stocks/up/KOSDAQ?page=1&pageSize=30" },
    { key: "sise_KOSPI", parse: "text", url: "https://api.finance.naver.com/siseJson.naver?symbol=KOSPI&requestType=1&startTime=" + startYmd + "&endTime=" + endYmd + "&timeframe=day" },
    { key: "sise_KOSDAQ", parse: "text", url: "https://api.finance.naver.com/siseJson.naver?symbol=KOSDAQ&requestType=1&startTime=" + startYmd + "&endTime=" + endYmd + "&timeframe=day" }
  ], 20);

  // 1. 테마 랭킹 상위 5개 + 상세
  var themesRaw = [];
  var themeDetailMap = {}; // code -> { themeName, themeRank, themeChangeRate, leaderName, leaderChangePct, isLeader, detail }
  var themeAvgSum = 0;
  var themeAvgCnt = 0;

  try {
    var tRes = fetchJson("https://stock.naver.com/api/stockSecurity/rankings/v2/domestic/themes?sortType=changeRate&size=100&period=daily");
    themesRaw = (tRes && Array.isArray(tRes.items)) ? tRes.items.slice(0, 5) : [];
  } catch (e) {
    themesRaw = [];
  }

  var poolMap = {}; // code -> candidate base

  for (var t = 0; t < themesRaw.length; t++) {
    var th = themesRaw[t] || {};
    var tNo = String(th.code || "");
    var tName = String(th.name || "");
    var tRank = toNumber(th.ranking, t + 1);
    var tRate = toNumber(th.changeRate, 0);
    themeAvgSum += tRate;
    themeAvgCnt += 1;

    var topRate = Array.isArray(th.topByChangeRate) ? th.topByChangeRate : [];
    var topTv = Array.isArray(th.topByTradingValue) ? th.topByTradingValue : [];
    var topCap = Array.isArray(th.topByMarketCap) ? th.topByMarketCap : [];

    var leader0 = topRate[0] || topTv[0] || {};
    var leaderName = String(leader0.name || "");
    var leaderPct = toNullableNumber(leader0.value);
    var leaderCodes = {};
    if (topRate[0] && topRate[0].code) leaderCodes[String(topRate[0].code)] = true;
    if (topTv[0] && topTv[0].code) leaderCodes[String(topTv[0].code)] = true;

    var detailItems = [];
    if (tNo) {
      try {
        var dRes = fetchJson("https://stock.naver.com/api/domestic/market/theme/" + encodeURIComponent(tNo) + "/stocklist?sortType=marketCap&sortDirection=desc&size=100");
        detailItems = (dRes && Array.isArray(dRes.items)) ? dRes.items : [];
      } catch (e) {
        detailItems = [];
      }
    }

    detailItems.forEach(function(d) {
      if (!d || !d.itemCode) return;
      var code = String(d.itemCode).trim();
      var krx = d.krx || {};
      var isLeader = !!leaderCodes[code];
      if (!themeDetailMap[code] || tRank < themeDetailMap[code].themeRank) {
        themeDetailMap[code] = {
          themeName: tName,
          themeRank: tRank,
          themeChangeRate: tRate,
          leaderName: leaderName,
          leaderChangePct: leaderPct,
          isLeader: isLeader,
          detail: d
        };
      }
      if (!poolMap[code]) {
        poolMap[code] = {
          code: code,
          name: String(d.itemName || code),
          market: String(d.marketType || ""),
          price: toNumber(krx.currentPrice, 0),
          changePct: toNumber(krx.changeRate, 0),
          high: toNumber(krx.highPrice, 0),
          low: toNumber(krx.lowPrice, 0),
          volume: toNumber(krx.tradingVolume, 0),
          tradingValue: toNumber(krx.tradingValue, 0),
          marketCap: toNumber(krx.marketCap, 0),
          tradableStatus: String(krx.tradableStatus || "tradable"),
          tradableStatusCode: String(krx.tradableStatusCode || "ok"),
          stockEndType: String(d.stockEndType || "stock")
        };
      }
    });

    // topCap 보조
    topCap.forEach(function(mc) {
      if (mc && mc.code && poolMap[String(mc.code)] && !poolMap[String(mc.code)].marketCap) {
        poolMap[String(mc.code)].marketCap = toNumber(mc.value, 0);
      }
    });
  }

  // 2. 급등주(코스피·코스닥 각 30) — 기존 fetchNaverMovers와 별도로 원본 단위(원) 그대로 조회
  var moversAll = [];
  ["KOSPI", "KOSDAQ"].forEach(function(mkt) {
    try {
      var mList = fetchTomorrowMovers(mkt, 30);
      mList.forEach(function(it) {
        moversAll.push(it);
        if (!poolMap[it.code]) {
          poolMap[it.code] = {
            code: it.code,
            name: it.name,
            market: it.market,
            price: it.price,
            changePct: it.changePct,
            high: it.price,
            low: it.price,
            volume: it.volume,
            tradingValue: it.tradingValue,
            marketCap: 0,
            tradableStatus: it.tradableStatus || "tradable",
            tradableStatusCode: it.tradableStatusCode || "ok",
            stockEndType: it.stockEndType || "stock"
          };
        }
      });
    } catch (e) {}
  });

  var avgTopThemePct = themeAvgCnt > 0 ? (themeAvgSum / themeAvgCnt) : 0;
  var macroBundle = fetchTomorrowMarketMacro(avgTopThemePct);
  var marketStatus = macroBundle.marketStatus || "CLOSE";

  // [v10] dataDate = KOSPI tradedAt 날짜(KST)
  var dataDate = "";
  try {
    var kTradedAt = (macroBundle.macro && macroBundle.macro.kospi) ? String(macroBundle.macro.kospi.tradedAt || "") : "";
    if (kTradedAt) {
      var kDateObj = new Date(kTradedAt);
      dataDate = isNaN(kDateObj.getTime()) ? kTradedAt.slice(0, 10) : Utilities.formatDate(kDateObj, tz, "yyyy-MM-dd");
    }
  } catch (e) {}
  if (!dataDate) dataDate = todayKst;

  // [v10] isHoliday = 오늘(KST)이 KRX 거래일이 아님(주말·공휴일·휴장). API 실패 시 날짜 비교로 대체.
  var isTradingDayToday = (apiTradingDay !== null) ? apiTradingDay : (isWeekday && (todayKst === dataDate || nowMinutes < 9 * 60));
  var isHoliday = !isTradingDayToday;
  var isPreOpen = isTradingDayToday && nowMinutes < 9 * 60;

  var preMarket = fetchTomorrowPreMarket(macroBundle.macro, {
    nowMs: now.getTime(),
    isWeekday: isWeekday,
    minutes: nowMinutes,
    isTradingDay: isTradingDayToday,
    isHoliday: isHoliday,
    dataDate: dataDate,
    todayKst: todayKst
  });
  var preDelta = toNumber(preMarket.scoreDelta, 0);
  // [v10.2] 시장 레짐 감점 (KOSPI·KOSDAQ 20일선 기준, 종목 totalScore에 반영)
  var marketRegimePenalty = (macroBundle.macro && macroBundle.macro.regime) ? toNumber(macroBundle.macro.regime.penalty, 0) : 0;

  var allCodes = Object.keys(poolMap);
  var poolSize = allCodes.length;

  // 3. 실시간 통합 시세 일괄 조회
  timingMs.pre = Math.max(0, Date.now() - startedAt);
  var rtStartedAt = Date.now();
  var rtMap = fetchRealtimeBatch(allCodes);
  timingMs.realtimeBatch = Math.max(0, Date.now() - rtStartedAt);

  var excluded = [];
  var excludedChase = [];
  var excludedLiquidity = [];
  var candidates = [];

  var MIN_TRADING_VALUE = LIQUIDITY_MIN_TRADING_VALUE; // [v10.5] 30억원 하드 플로어
  var THEME_MAX = 2;                   // [v10] 테마당 최대 2종목
  var FINALIST_TARGET = 28;            // [v10] 18 → 28 확대
  // [v10.3.1] fetchAll 병렬화 전제 시간예산 상향 (90초/150초)
  var PRE_BUDGET_MS = 90000;
  var HARD_BUDGET_MS = 150000;
  var excludedTrendCount = 0;
  var excludedResistanceCount = 0;
  var excludedRRCount = 0;
  var excludedNoHistoryCount = 0;

  var derivativeRe = /스팩|SPAC|ETN|레버리지|인버스|합성|선물|ETF/i;
  var haltRe = /투자경고|관리종목|거래정지|단기과열|환기종목|투자주의환기/;

  for (var i = 0; i < allCodes.length; i++) {
    var code = allCodes[i];
    var base = poolMap[code];
    var rt = rtMap[code] || null;
    var tMeta = themeDetailMap[code] || null;
    var detail = (tMeta && tMeta.detail) || {};
    var krx = detail.krx || {};

    var name = String((rt && rt.stockName) || detail.itemName || base.name || code);
    var price = rt ? toNumber(rt.closePriceRaw, base.price) : base.price;
    var changePct = rt ? toNumber(rt.fluctuationsRatioRaw, base.changePct) : base.changePct;
    var high = rt ? toNumber(rt.highPriceRaw, base.high) : base.high;
    var low = rt ? toNumber(rt.lowPriceRaw, base.low) : base.low;
    var volume = rt ? toNumber(rt.accumulatedTradingVolumeRaw, base.volume) : base.volume;
    var tradingValue = rt ? toNumber(rt.accumulatedTradingValueRaw, base.tradingValue) : base.tradingValue;
    var marketCap = toNumber(krx.marketCap, 0) || toNumber(rt && rt.marketValueFullRaw, 0) || toNumber(base.marketCap, 0);
    var rtStatus = rt ? String(rt.marketStatus || marketStatus) : marketStatus;

    var overInfo = (rt && rt.overMarketPriceInfo) || {};
    var afterHoursPrice = toNullableNumber(overInfo.overPrice);
    var afterHoursPct = toNullableNumber(overInfo.fluctuationsRatio);
    var isAfterHoursOpen = (rtStatus !== "OPEN") && (String(overInfo.overMarketStatus || "").toUpperCase() === "OPEN") && (afterHoursPrice !== null && afterHoursPrice > 0);

    var endType = String(detail.stockEndType || base.stockEndType || "stock");
    var tCode = String(krx.tradableStatusCode || base.tradableStatusCode || "ok").toLowerCase();
    var tStat = String(krx.tradableStatus || base.tradableStatus || "tradable").toLowerCase();

    // 제외 (a) 스팩·ETN·ETF
    if (derivativeRe.test(name) || endType !== "stock") {
      excluded.push({ code: code, name: name, changePct: round2(changePct), reason: "스팩·ETN·ETF(파생) 제외" });
      continue;
    }
    // 제외 (b) 투자경고·관리종목·거래불가
    if (haltRe.test(name) || (tCode && tCode !== "ok") || (tStat && tStat !== "tradable")) {
      excluded.push({ code: code, name: name, changePct: round2(changePct), reason: "투자경고·관리종목·거래불가 제외" });
      continue;
    }
    // 제외 (c) 추격매수 제외 — 종가 +12% 이상 또는 장중 고가 +12% 이상 터치
    var prevClose = (changePct > -99) ? (price / (1 + changePct / 100)) : 0;
    var highChangePct = (prevClose > 0 && high > 0) ? ((high / prevClose) - 1) * 100 : changePct;
    if (changePct >= 12 || highChangePct >= 12) {
      var chaseReason = "오늘 +12% 이상 급등 — 추격매수 제외";
      if (changePct < 12 && highChangePct >= 12) chaseReason = "장중 고가 +12% 이상 터치 — 추격매수 제외";
      excludedChase.push({ code: code, name: name, changePct: round2(changePct), highChangePct: round2(highChangePct), reason: chaseReason });
      excluded.push({ code: code, name: name, changePct: round2(changePct), reason: chaseReason });
      continue;
    }
    // 후보 구간: +1.0% ~ +11.99%
    if (changePct < 1.0 || changePct <= 0) {
      continue;
    }
    // 제외 (d) [v10] 유동성 하드 플로어 — 당일 거래대금 30억원 미만
    if (!(tradingValue >= MIN_TRADING_VALUE)) {
      var liqReason = "거래대금 30억 미만 (" + formatKrwShort(tradingValue) + ")";
      excludedLiquidity.push({ code: code, name: name, changePct: round2(changePct), tradingValue: tradingValue, reason: liqReason });
      excluded.push({ code: code, name: name, changePct: round2(changePct), tradingValue: tradingValue, reason: liqReason });
      continue;
    }

    candidates.push({
      code: code,
      name: name,
      market: String(detail.marketType || base.market || ""),
      price: price,
      changePct: changePct,
      high: high,
      low: low,
      volume: volume,
      tradingValue: tradingValue,
      marketCap: marketCap,
      marketStatus: rtStatus,
      afterHoursPrice: afterHoursPrice,
      afterHoursPct: afterHoursPct,
      isAfterHoursOpen: isAfterHoursOpen,
      themeMeta: tMeta
    });
  }

  // 1차 선별: [v10] 테마 가중((6-themeRank)*1e10) 제거 → 거래대금 30억↑ 통과 종목을 거래대금 순으로 상위 28개 정밀 분석
  candidates.sort(function(a, b) {
    if (b.tradingValue !== a.tradingValue) return b.tradingValue - a.tradingValue;
    return b.changePct - a.changePct;
  });

  var finalists = candidates.slice(0, Math.min(FINALIST_TARGET, candidates.length));
  var finalistsChecked = 0;
  var elapsedRatio = getElapsedMarketRatioKst();
  var scoredItems = [];
  var shadowScoredItems = [];

  // [v10.2] 위험공시 — 하드 제외 확장, '변경' 면제 제거(해제·해소·기각·철회·취소만), 종속회사 예외는 −4
  var riskHardRe = /횡령|배임|상장폐지|관리종목|투자경고|거래정지|주권매매거래정지|단기과열|감사의견|의견거절|계속기업|감사범위|유상증자|전환사채|전환우선주|신주인수권/;
  var riskNegRe = /해제|해소|기각|철회|취소/;
  var riskPostResultRe = /발행결과|납입완료/;
  var riskPostResultBlockRe = /결정|지정|예고/;
  var riskSoftRe = /감자|소송|중대재해|불성실공시|최대주주.*변경|경영권.*변경/;
  var riskSubExemptRe = /유상증자|전환사채|전환우선주|신주인수권|중대재해/;
  var catalystDiscRe = /수주|공급계약|단일판매|판매계약|계약.?체결|특허|기술.?이전|실적.?개선|흑자전환|영업이익.?증가|매출.?증가|자기주식.?소각|배당.?증가|신제품|임상|FDA|((?:FDA|임상|품목|허가).{0,10}승인)|(승인.{0,6}(?:완료|획득))/;
  var newsPosRe = /수주|계약|공급|실적|흑자|턴어라운드|상향|신제품|출시|진출|수혜|확대|인수|합병|증설|수요|특허|대규모/;
  var newsNegRe = /유상증자|전환사채|횡령|배임|적자|소송|조사|압수|하향|경고|불성실/;

  var budgetBroken = false;
  var loopStartedAt = Date.now();
  for (var f = 0; f < finalists.length; f++) {
    if (f > 0 && Date.now() - startedAt > HARD_BUDGET_MS) { budgetBroken = true; break; }
    if (f > 0 && Date.now() - startedAt > PRE_BUDGET_MS && scoredItems.length >= Math.max(limit, 5)) { budgetBroken = true; break; }
    finalistsChecked++;
    var c = finalists[f];
    var needFundFetch = (readScriptCacheJson("fund_kr_" + c.code) === null);
    var perStockBatch = [
      { key: "disc_" + c.code, url: "https://m.stock.naver.com/api/stock/" + encodeURIComponent(c.code) + "/disclosure" },
      { key: "price_" + c.code, url: "https://m.stock.naver.com/api/stock/" + encodeURIComponent(c.code) + "/price?pageSize=60" },
      { key: "trend_" + c.code, url: "https://m.stock.naver.com/api/stock/" + encodeURIComponent(c.code) + "/trend" },
      { key: "news_" + c.code, url: "https://m.stock.naver.com/api/news/stock/" + encodeURIComponent(c.code) + "?page=1&pageSize=5" }
    ];
    if (needFundFetch) {
      perStockBatch.push({ key: "fund_fin_" + c.code, url: "https://m.stock.naver.com/api/stock/" + encodeURIComponent(c.code) + "/finance/annual" });
      perStockBatch.push({ key: "fund_int_" + c.code, url: "https://m.stock.naver.com/api/stock/" + encodeURIComponent(c.code) + "/integration" });
    }
    var pfStock = fetchJsonBatch_(perStockBatch, 20);
    __tomorrowPrefetchMap = __tomorrowPrefetchMap || {};
    Object.keys(pfStock).forEach(function(k) { __tomorrowPrefetchMap[k] = pfStock[k]; });
    var discRes = fetchCombinedDisclosures90d(c.code);
    var disclosures = (discRes && Array.isArray(discRes.items)) ? discRes.items : [];

    // 제외 (e) 위험 공시 — [v10.2] (정정)은 면제 아님, 해제·해소·기각·철회·취소만 면제,
    //            종속회사 유상증자·CB·신주인수권·중대재해는 하드 제외 대신 riskPenalty −4
    var hardRiskTitle = "";
    for (var dIdx = 0; dIdx < disclosures.length; dIdx++) {
      var dTitle = String(disclosures[dIdx].title || "");
      if (!dTitle) continue;
      if (!riskHardRe.test(dTitle) || riskNegRe.test(dTitle)) continue;
      if (/종속회사/.test(dTitle) && riskSubExemptRe.test(dTitle)) continue;
      if (riskPostResultRe.test(dTitle) && !riskPostResultBlockRe.test(dTitle)) continue;
      hardRiskTitle = dTitle;
      break;
    }
    if (hardRiskTitle) {
      excluded.push({ code: c.code, name: c.name, changePct: round2(c.changePct), reason: "위험 공시: " + hardRiskTitle });
      continue;
    }

    // [v10.4] 60일 일봉(내림차순)으로 ma60·chg60d 계산
    var priceHist = fetchPriceHistoryDesc_(c.code, 60);
    if (!priceHist || !priceHist.length) {
      priceHist = fetchPriceHistoryDesc_(c.code, 20); // [v10.4] 20봉 재시도(구 v10.1 경로)
    }
    if (!priceHist || !priceHist.length) {
      excludedNoHistoryCount++;
      excluded.push({ code: c.code, name: c.name, changePct: round2(c.changePct), reason: "일봉 이력 조회 실패 — 평가 보류" });
      continue;
    }
    var trendArr = fetchInvestorTrend(c.code) || [];
    var newsRes = fetchRecentNews3d(c.code) || { items: [], latestHoursAgo: null, ok: false };

    // 재무 매핑
    var detail = (c.themeMeta && c.themeMeta.detail) || {};
    var rawSales = toNullableNumber(detail.sales);
    var rawOp = toNullableNumber(detail.operatingProfit);
    var rawNi = toNullableNumber(detail.netIncome);
    var fund = {
      period: (rawSales !== null || rawOp !== null) ? "최근 실적" : "",
      revenue: rawSales !== null ? round2(rawSales / 1e8) : null,
      operatingProfit: rawOp !== null ? round2(rawOp / 1e8) : null,
      netIncome: rawNi !== null ? round2(rawNi / 1e8) : null,
      operatingMargin: null,
      roe: toNullableNumber(detail.roe),
      debtRatio: null,
      per: toNullableNumber(detail.per),
      pbr: toNullableNumber(detail.pbr),
      salesIncreaseRate: toNullableNumber(detail.salesIncreaseRate),
      operatingProfitIncreaseRate: toNullableNumber(detail.operatingProfitIncreaseRate)
    };
    var assets = toNullableNumber(detail.totalAssets);
    var liabilities = toNullableNumber(detail.totalLiabilities);
    if (assets !== null && liabilities !== null && (assets - liabilities) > 0) {
      fund.debtRatio = round2((liabilities / (assets - liabilities)) * 100);
    }
    if (fund.operatingProfit !== null && fund.revenue && fund.revenue > 0) {
      fund.operatingMargin = round2((fund.operatingProfit / fund.revenue) * 100);
    }
    if (fund.operatingProfit === null || fund.per === null) {
      try {
        var domF = fetchDomesticFundamentals(c.code);
        if (domF && domF.ok) {
          fund.period = domF.period || "";
          if (fund.revenue === null) fund.revenue = domF.revenue;
          if (fund.operatingProfit === null) fund.operatingProfit = domF.operatingProfit;
          if (fund.netIncome === null) fund.netIncome = domF.netIncome;
          if (fund.operatingMargin === null) fund.operatingMargin = domF.operatingMargin;
          if (fund.roe === null) fund.roe = domF.roe;
          if (fund.debtRatio === null) fund.debtRatio = domF.debtRatio;
          if (fund.per === null) fund.per = domF.per;
          if (fund.pbr === null) fund.pbr = domF.pbr;
        }
      } catch (e) {}
    }

    // D. 차트 계산 (20일 시세)
    var closes = priceHist.map(function(p) { return toNumber(p.closePrice, 0); }).filter(function(v) { return v > 0; });
    var highs = priceHist.map(function(p) { return toNumber(p.highPrice, 0); }).filter(function(v) { return v > 0; });
    var vols = priceHist.map(function(p) { return toNumber(p.accumulatedTradingVolume, 0); });

    var ma5 = closes.length >= 5 ? closes.slice(0, 5).reduce(function(a, b) { return a + b; }, 0) / 5 : null;
    var ma20 = closes.length >= 20 ? closes.slice(0, 20).reduce(function(a, b) { return a + b; }, 0) / 20 : null;
    var ma60 = closes.length >= 60 ? closes.slice(0, 60).reduce(function(a, b) { return a + b; }, 0) / 60 : null;
    var chg60dPct = (closes.length >= 61 && closes[60] > 0) ? round2(((closes[0] - closes[60]) / closes[60]) * 100) : null;
    // [v10.2] 60일선 역배열 하드 필터 (price < ma60 && ma20 < ma60 → 하락 추세 제외)
    if (ma60 !== null && c.price < ma60 && ma20 !== null && ma20 < ma60) {
      excludedTrendCount++;
      excluded.push({ code: c.code, name: c.name, changePct: round2(c.changePct), reason: "60일선 역배열(하락 추세) 제외" });
      continue;
    }
    var prev19Highs = highs.slice(1, 20);
    if (!prev19Highs.length) {
      excludedNoHistoryCount++;
      excluded.push({ code: c.code, name: c.name, changePct: round2(c.changePct), reason: "일봉 이력 조회 실패 — 평가 보류" });
      continue;
    }
    var high20 = Math.max.apply(null, prev19Highs);
    var distanceToHighPct = high20 > 0 ? round2(((c.price - high20) / high20) * 100) : null;

    var cum5dPct = null;
    if (closes.length >= 6 && closes[5] > 0) {
      cum5dPct = round2(((closes[0] - closes[5]) / closes[5]) * 100);
    }

    // [v10] 5일 누적 +25% 이상은 추격 제외
    if (cum5dPct !== null && cum5dPct >= 25) {
      var cumChaseReason = "5일 누적 +25% 이상 — 추격매수 제외";
      excludedChase.push({ code: c.code, name: c.name, changePct: round2(c.changePct), cum5dPct: cum5dPct, reason: cumChaseReason });
      excluded.push({ code: c.code, name: c.name, changePct: round2(c.changePct), reason: cumChaseReason });
      continue;
    }

    var vol5Slice = vols.slice(1, 6).filter(function(v) { return v > 0; });
    var avgVol5 = vol5Slice.length ? (vol5Slice.reduce(function(a, b) { return a + b; }, 0) / vol5Slice.length) : 0;
    var adjVol = (c.marketStatus === "OPEN") ? (c.volume / elapsedRatio) : c.volume;
    var volumeRatio = avgVol5 > 0 ? round2(adjVol / avgVol5) : null;

    var rangeSpan = c.high - c.low;
    var closeStrengthPct = rangeSpan > 0 ? round2(((c.price - c.low) / rangeSpan) * 100) : 50;
    var upperWickPct = c.high > 0 ? round2(((c.high - c.price) / c.high) * 100) : 0;

    // [v10] 일봉 정렬(오래된→최신) + ATR14 + 진입·목표 계획
    var histAsc = priceHist.map(function(p) {
      return {
        date: String(p.localTradedAt || p.localTradedTime || "").slice(0, 10),
        open: toNumber(p.openPrice, 0),
        high: toNumber(p.highPrice, 0),
        low: toNumber(p.lowPrice, 0),
        close: toNumber(p.closePrice, 0)
      };
    }).filter(function(r) { return r.date && r.close > 0; }).sort(function(a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
    var trs = [];
    for (var hj = 1; hj < histAsc.length; hj++) {
      var hh = histAsc[hj].high, hl = histAsc[hj].low, hpc = histAsc[hj - 1].close;
      if (hh > 0 && hl > 0 && hpc > 0) trs.push(Math.max(hh - hl, Math.abs(hh - hpc), Math.abs(hl - hpc)));
    }
    var atr14Avg = null;
    if (trs.length >= 5) {
      var tr14 = trs.slice(-14);
      atr14Avg = tr14.reduce(function(a, b) { return a + b; }, 0) / tr14.length;
    }
    var plan = computeTomorrowPlan_(c, atr14Avg, ma5);
    function applyMaxLossGuard_(p) {
      if (!p) return p;
      var rp = toNumber(p.riskPct, 0);
      p.maxLossPct = MAX_LOSS_PCT;
      p.withinMaxLoss = (rp <= Math.abs(MAX_LOSS_PCT));
      p.riskGuardNote = p.withinMaxLoss ? "" : ("손절 폭 -" + round2(rp) + "% — 1회 최대 손실 " + MAX_LOSS_PCT + "% 초과 (참고 경고)");
      return p;
    }
    plan = applyMaxLossGuard_(plan);
    plan = applyEntryStyle_(plan, high20, closeStrengthPct);

    // [v10.2·v10.4] 20일 고점 저항·비용 후 최소 손익비 필터 (메인 resMult=1.0) + 그림자 분류
    var shadowTag = "";
    var shadowGapR = null;
    if (plan) {
      var planEval = applyResistanceAndRRFilter_(plan, high20, 1.0);
      if (!planEval.ok) {
        if (planEval.kind === "resistance") excludedResistanceCount++;
        else excludedRRCount++;
        excluded.push({ code: c.code, name: c.name, changePct: round2(c.changePct), reason: planEval.reason });
        if (planEval.kind === "resistance" && high20 > 0 && plan.entry1 > 0 && plan.stop > 0 && plan.entry1 > plan.stop) {
          shadowGapR = round2((high20 - plan.entry1) / (plan.entry1 - plan.stop));
          if (plan.entry1 >= high20 * 0.99) shadowTag = "shadow_break";
          else if (shadowGapR >= 0.7) shadowTag = "shadow_07r";
        }
        if (!shadowTag) continue;
      }
    }

    // A. 당일 장 강도·거래대금 (max 15) — [v10.2] 변동폭(고저/전일종가) 1% 미만이면 고가마감 점수 1점 고정
    var scoreA = 0;
    var prevCloseF = (c.changePct > -99 && c.price > 0) ? (c.price / (1 + c.changePct / 100)) : 0;
    var dayRangePct = (prevCloseF > 0) ? (((c.high - c.low) / prevCloseF) * 100) : null;
    if (dayRangePct !== null && dayRangePct < 1.0) {
      scoreA += 1;
    } else if (closeStrengthPct >= 90) scoreA += 7;
    else if (closeStrengthPct >= 75) scoreA += 5;
    else if (closeStrengthPct >= 60) scoreA += 3;
    else if (closeStrengthPct >= 45) scoreA += 1;

    if (c.tradingValue >= 1e11) scoreA += 4;
    else if (c.tradingValue >= 3e10) scoreA += 3;
    else if (c.tradingValue >= 1e10) scoreA += 2;
    else if (c.tradingValue >= 5e9) scoreA += 1;

    if (c.changePct >= 2 && c.changePct <= 8) scoreA += 4;
    else if ((c.changePct >= 1 && c.changePct < 2) || (c.changePct > 8 && c.changePct <= 11)) scoreA += 2.5;
    else if (c.changePct > 11 && c.changePct < 12) scoreA += 1;
    scoreA = round2(clampNum(scoreA, 0, 15));

    // B. 테마 순환매·대장주 (max 15) — [v10] 대장주+12% 시 비대장주 +6 역전 버그 제거
    var scoreB = 0;
    var tm = c.themeMeta;
    if (tm) {
      if (tm.themeRank === 1) scoreB += 5;
      else if (tm.themeRank <= 3) scoreB += 4;
      else if (tm.themeRank <= 5) scoreB += 3;

      if (tm.isLeader) {
        scoreB += 5;
      } else if (tm.leaderChangePct !== null && tm.leaderChangePct >= 12 && c.changePct >= 3 && c.tradingValue >= MIN_TRADING_VALUE) {
        scoreB += 4; // 종목 자체 등락·거래대금 충족 시에만, 대장주 가점(5)보다 낮게
      } else {
        scoreB += 2;
      }

      if (tm.themeChangeRate >= 5) scoreB += 4;
      else if (tm.themeChangeRate >= 3) scoreB += 3;
      else if (tm.themeChangeRate >= 1) scoreB += 1;
    }
    scoreB = round2(clampNum(scoreB, 0, 15));

    // C. 외인·기관 수급·시간외 (max 15)
    var latestTrend = trendArr[0] || {};
    var foreignQty = toNullableNumber(latestTrend.foreignerPureBuyQuant);
    var organQty = toNullableNumber(latestTrend.organPureBuyQuant);
    var trendDate = String(latestTrend.bizdate || "");
    var trendDateShort = trendDate.length === 8 ? (trendDate.slice(4, 6) + "-" + trendDate.slice(6, 8)) : trendDate;

    // [v10.2] 최신 3행(없으면 가진 만큼)으로 외인·기관 순매수 일수 계산
    var trend3 = trendArr.slice(0, 3);
    var foreignDays = 0;
    var organDays = 0;
    trend3.forEach(function(row) {
      var fq = toNullableNumber(row && row.foreignerPureBuyQuant);
      var oq = toNullableNumber(row && row.organPureBuyQuant);
      if (fq !== null && fq > 0) foreignDays++;
      if (oq !== null && oq > 0) organDays++;
    });

    var scoreC = 0;
    if (foreignQty !== null && foreignQty > 0) scoreC += 5;
    if (organQty !== null && organQty > 0) scoreC += 5;
    if (foreignQty !== null && organQty !== null && foreignQty > 0 && organQty > 0) {
      scoreC += 2;
    }
    if (foreignDays >= 2) scoreC += 2;
    if (organDays >= 2) scoreC += 2;
    if (c.isAfterHoursOpen && c.afterHoursPct !== null) {
      if (c.afterHoursPct >= 1) scoreC += 3;
      else if (c.afterHoursPct > 0) scoreC += 2;
    } else if (c.marketStatus === "OPEN") {
      if (foreignQty !== null && organQty !== null && foreignQty > 0 && organQty > 0) scoreC += 2;
      else if ((foreignQty !== null && foreignQty > 0) || (organQty !== null && organQty > 0)) scoreC += 1;
    }
    scoreC = round2(clampNum(scoreC, 0, 15));

    // D. 차트·위치 (max 25) — [v10] cum5d 음수 벌점 (<= -10%: -2, <= -20%: -4)
    var scoreD = 0;
    var hasMaAlign = false;
    if (ma5 !== null && ma20 !== null && ma5 > ma20 && c.price > ma5) {
      scoreD += 5; hasMaAlign = true;
    } else if (ma5 !== null && c.price > ma5) {
      scoreD += 2;
    } else if (ma20 !== null && c.price > ma20) {
      scoreD += 1;
    }

    var isBreakout20 = false;
    if (high20 > 0) {
      if (c.price >= high20) { scoreD += 5; isBreakout20 = true; }
      else if (distanceToHighPct !== null && distanceToHighPct >= -3) scoreD += 4;
      else if (distanceToHighPct !== null && distanceToHighPct >= -5) scoreD += 2;
    }

    if (volumeRatio !== null) {
      if (volumeRatio >= 2.0) scoreD += 5;
      else if (volumeRatio >= 1.5) scoreD += 4;
      else if (volumeRatio >= 1.2) scoreD += 2;
      else if (volumeRatio >= 1.0) scoreD += 1;
    }

    if (cum5dPct !== null) {
      if (cum5dPct < 0) {
        if (cum5dPct <= -20) scoreD -= 4;
        else if (cum5dPct <= -10) scoreD -= 2;
      } else if (cum5dPct <= 10) {
        scoreD += 4;
      } else if (cum5dPct <= 20) {
        scoreD += 2;
      }
    }

    if (upperWickPct <= 1) scoreD += 2;
    else if (upperWickPct <= 2) scoreD += 1;

    // [v10.2] 20일선 이격은 20일선 위에서만 가점(아래면 0)
    if (ma20 !== null && ma20 > 0 && c.price >= ma20) {
      var disp20 = ((c.price / ma20) - 1) * 100;
      if (disp20 <= 10) scoreD += 4;
      else if (disp20 <= 20) scoreD += 2;
    }
    // [v10.2] 역배열(5일선 < 20일선 && 가격 < 20일선) −2, 5·20·60일선 정배열 +2
    if (ma5 !== null && ma20 !== null && ma5 < ma20 && c.price < ma20) scoreD -= 2;
    var hasMa60Align = false;
    if (ma5 !== null && ma20 !== null && ma60 !== null && ma5 > ma20 && ma20 > ma60) {
      scoreD += 2;
      hasMa60Align = true;
    }
    scoreD = round2(clampNum(scoreD, 0, 25));

    // E. 뉴스·공시 촉매 (max 15) — [v10.2] 종목 기사만 반영, 위험 감점은 riskPenalty로 분리
    var catalysts = [];
    var catalystSeen = {};
    var risks = [];
    var riskPenalty = 0;
    var softTagSeen = {};
    var softTagCount = 0;
    var nowMs = now.getTime();
    var catalystCutoffMs = nowMs - 7 * 24 * 3600 * 1000;

    disclosures.forEach(function(ds) {
      var title = String(ds.title || "").trim();
      if (!title) return;
      if (catalystDiscRe.test(title)) {
        var dDateStr = String(ds.date || "").slice(0, 10);
        var dMs = dDateStr ? Date.parse(dDateStr + "T00:00:00+09:00") : NaN;
        if (!isNaN(dMs) && dMs >= catalystCutoffMs) {
          var titleKey = title.replace(/\s+/g, " ").toLowerCase();
          if (!catalystSeen[titleKey]) {
            catalystSeen[titleKey] = true;
            catalysts.push(title);
          }
        }
      }
      // [v10.2] 종속회사 유상증자·CB·신주인수권·중대재해 → 하드 제외 대신 riskPenalty −4
      if (/종속회사/.test(title) && riskSubExemptRe.test(title) && !riskNegRe.test(title)) {
        var subTag = "종속회사 이벤트: " + title;
        if (risks.indexOf(subTag) < 0) { risks.push(subTag); riskPenalty -= 4; }
        return;
      }
      if (riskNegRe.test(title)) return;
      // [v10.2] 소프트 감점 — 키워드 종류별 서로 다른 태그 최대 2개까지 각 −6
      if (riskSoftRe.test(title)) {
        var kindKey = "";
        var kindMatch = title.match(/감자|소송|중대재해|불성실공시|최대주주.*변경|경영권.*변경/);
        if (kindMatch) {
          var km = kindMatch[0];
          if (/중대재해/.test(km)) kindKey = "중대재해";
          else if (/감자/.test(km)) kindKey = "감자";
          else if (/소송/.test(km)) kindKey = "소송";
          else if (/불성실공시/.test(km)) kindKey = "불성실공시";
          else if (/최대주주/.test(km)) kindKey = "최대주주변경";
          else if (/경영권/.test(km)) kindKey = "경영권변경";
        }
        if (kindKey && !softTagSeen[kindKey] && softTagCount < 2) {
          softTagSeen[kindKey] = true;
          softTagCount++;
          risks.push("악재공시:" + kindKey);
          riskPenalty -= 6;
        }
      }
    });

    // [v10.2] 재무 적자 감점 — 순이익 적자 −3, 영업이익 적자 −4 (합산 가능)
    if (fund.netIncome !== null && fund.netIncome < 0) { riskPenalty -= 3; risks.push("재무:순이익 적자"); }
    if (fund.operatingProfit !== null && fund.operatingProfit < 0) { riskPenalty -= 4; risks.push("재무:영업이익 적자"); }

    // [v10.2] 뉴스 종목 필터 — 제목(공백 제거)에 종목명(공백·(주) 제거) 또는 코드가 있는 기사만 점수에 반영
    var newsItems = newsRes.items || [];
    var newsPool = (newsRes.pool && newsRes.pool.length) ? newsRes.pool : newsItems;
    var newsNameKey = String(c.name || "").replace(/\(주\)/g, "").replace(/\s+/g, "");
    var newsCodeKey = String(c.code || "").trim();
    var stockNews = newsPool.filter(function(n) {
      var t = String((n && n.title) || "").replace(/\s+/g, "");
      if (!t) return false;
      if (newsCodeKey && t.indexOf(newsCodeKey) >= 0) return true;
      return !!(newsNameKey && t.indexOf(newsNameKey) >= 0);
    });
    var stockNewsLatestHours = null;
    if (stockNews.length) {
      var dtStr = String(stockNews[0].datetime || "");
      var dtMatch = dtStr.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
      if (dtMatch) {
        var dtMs = Date.parse(dtMatch[1] + "-" + dtMatch[2] + "-" + dtMatch[3] + "T" + dtMatch[4] + ":" + dtMatch[5] + ":00+09:00");
        if (!isNaN(dtMs)) stockNewsLatestHours = (nowMs - dtMs) / 3600000;
      }
    }
    var hasPosNews = stockNews.some(function(n) { return newsPosRe.test(String((n && n.title) || "")); });
    var hasNegNews = stockNews.some(function(n) { return newsNegRe.test(String((n && n.title) || "")); });

    var scoreE = 0;
    if (stockNews.length > 0 && stockNewsLatestHours !== null && stockNewsLatestHours <= 24) scoreE += 5;
    if (hasPosNews) scoreE += 5;
    if (catalysts.length > 0) scoreE += 5;
    if (hasNegNews) scoreE -= 2;
    scoreE = round2(clampNum(scoreE, 0, 15));

    // F. 기업정보·재무 (max 15)
    var scoreF = 0;
    if (fund.operatingProfit !== null && fund.operatingProfit > 0) scoreF += 4;
    if (fund.netIncome !== null && fund.netIncome > 0) scoreF += 2;
    if (fund.salesIncreaseRate !== null && fund.salesIncreaseRate > 0) scoreF += 2;
    if (fund.operatingProfitIncreaseRate !== null && fund.operatingProfitIncreaseRate > 0) scoreF += 2;
    if (fund.debtRatio !== null) {
      if (fund.debtRatio <= 100) scoreF += 3;
      else if (fund.debtRatio <= 200) scoreF += 1;
    }
    if (fund.per !== null && fund.per > 0) {
      if (fund.per <= 15) scoreF += 2;
      else if (fund.per <= 30) scoreF += 1;
    }
    scoreF = round2(clampNum(scoreF, 0, 15));

    var baseScore = Math.round(clampNum(scoreA + scoreB + scoreC + scoreD + scoreE + scoreF, 0, 100));
    // [v10.2] 레짐 감점 + 리스크 감점 합산 (하한 0)
    var regimePenalty = marketRegimePenalty;
    riskPenalty = Math.round(Math.min(0, riskPenalty));
    var totalScore = Math.round(clampNum(baseScore + preDelta + regimePenalty + riskPenalty, 0, 100));

    // [v10] 데이터 결측·실패 구분 (0점과 null 구분)
    var fundKnownCount = 0;
    ["operatingProfit", "netIncome", "per", "pbr", "roe", "debtRatio", "salesIncreaseRate"].forEach(function(k) {
      if (fund[k] !== null && fund[k] !== undefined) fundKnownCount++;
    });
    var dataQuality = {
      supply: (foreignQty === null && organQty === null) ? "missing" : ((foreignQty === null || organQty === null) ? "partial" : "ok"),
      fundamentals: fundKnownCount >= 4 ? "ok" : (fundKnownCount > 0 ? "partial" : "missing"),
      news: newsRes.ok ? "ok" : "missing",
      disclosures: (discRes.naverOk || discRes.dartOk) ? ((discRes.naverOk && discRes.dartOk) ? "ok" : "partial") : "missing",
      priceHistory: histAsc.length >= 60 ? "ok" : (histAsc.length >= 5 ? "partial" : "missing")
    };

    // 시가총액 분류
    var capClass = "";
    if (c.marketCap >= 15e12) capClass = "초대형주";
    else if (c.marketCap > 3e12) capClass = "중대형";
    else if (c.marketCap >= 5e10) capClass = "중·소형 모멘텀";

    // 유형
    var type = "급등 초입주";
    if (tm && tm.isLeader) {
      type = c.changePct >= 4 ? "대장주 연속" : "대장주 눌림";
    } else if (tm) {
      type = "테마 2등주 순환매";
    }

    // 태그
    var tags = [];
    if (closeStrengthPct >= 85) tags.push("고가부근 마감");
    if (tm) tags.push(tm.isLeader ? "대장주" : "테마 2등주");
    if (foreignQty !== null && foreignQty > 0 && organQty !== null && organQty > 0) tags.push("외인·기관 동반 순매수");
    else if (foreignQty !== null && foreignQty > 0) tags.push("외인 순매수");
    else if (organQty !== null && organQty > 0) tags.push("기관 순매수");
    if (c.tradingValue >= 5e10) tags.push("거래대금 500억+");
    if (c.isAfterHoursOpen && c.afterHoursPct !== null) {
      tags.push("시간외 " + (c.afterHoursPct > 0 ? "+" : "") + round2(c.afterHoursPct) + "%");
    }
    if (volumeRatio !== null && volumeRatio >= 1.5) tags.push("거래량 " + volumeRatio.toFixed(1) + "배");
    if (hasMaAlign) tags.push("5·20일선 정배열");
    if (hasMa60Align) tags.push("5·20·60일선 정배열");
    if (isBreakout20) tags.push("20일 고점 돌파");
    else if (distanceToHighPct !== null && distanceToHighPct >= -3) tags.push("20일 고점 근접");
    if (hasPosNews) tags.push("뉴스 촉매");
    if (catalysts.length > 0) tags.push("호재공시");
    if (fund.operatingProfit !== null && fund.operatingProfit > 0) tags.push("영업이익 흑자");
    else if (fund.operatingProfit !== null && fund.operatingProfit < 0) tags.push("적자");
    if (fund.debtRatio !== null && fund.debtRatio >= 200) tags.push("부채비율주의");
    if (capClass) tags.push(capClass);

    // 요약 문자열
    var chartParts = [];
    if (hasMaAlign) chartParts.push("5·20일선 정배열");
    if (hasMa60Align) chartParts.push("5·20·60일선 정배열");
    if (isBreakout20) chartParts.push("20일 고점 돌파");
    else if (distanceToHighPct !== null) chartParts.push("고점대비 " + (distanceToHighPct > 0 ? "+" : "") + distanceToHighPct + "%");
    if (volumeRatio !== null) chartParts.push("거래량 " + volumeRatio.toFixed(1) + "배");
    if (cum5dPct !== null) chartParts.push("5일 " + (cum5dPct > 0 ? "+" : "") + cum5dPct + "%");
    var chartSummary = chartParts.join(" · ") || "일봉 데이터 제한";

    function fmtManju(qty) {
      if (qty === null) return "—";
      var sign = qty > 0 ? "+" : (qty < 0 ? "-" : "");
      return sign + (Math.abs(qty) / 10000).toFixed(1) + "만주";
    }
    var supplyParts = [
      "외인 " + fmtManju(foreignQty),
      "기관 " + fmtManju(organQty) + (trendDateShort ? " (" + trendDateShort + ")" : "")
    ];
    if (c.isAfterHoursOpen && c.afterHoursPct !== null) {
      supplyParts.push("시간외 " + (c.afterHoursPct > 0 ? "+" : "") + round2(c.afterHoursPct) + "%");
    }
    var supplySummary = supplyParts.join(" · ") + " · 3일 중 외인 " + foreignDays + "일·기관 " + organDays + "일";

    var ndParts = [];
    if (newsItems.length > 0) ndParts.push("뉴스: " + newsItems[0].title);
    else ndParts.push("최근 3일 주요 뉴스 없음");
    if (catalysts.length > 0) ndParts.push("호재공시: " + catalysts[0]);
    else if (risks.length > 0) ndParts.push(risks[0]);
    else ndParts.push("위험공시 없음");
    var newsDisclosureSummary = ndParts.join(" · ");

    var compParts = [];
    if (fund.operatingProfit !== null) {
      compParts.push((fund.operatingProfit >= 0 ? "영업이익 흑자" : "영업이익 적자") + "(" + formatKrwShort(fund.operatingProfit * 1e8) + ")");
    }
    if (fund.salesIncreaseRate !== null) compParts.push("매출 " + (fund.salesIncreaseRate > 0 ? "+" : "") + round2(fund.salesIncreaseRate) + "%");
    if (fund.debtRatio !== null) compParts.push("부채비율 " + round2(fund.debtRatio) + "%");
    if (fund.per !== null && fund.per > 0) compParts.push("PER " + round2(fund.per) + "배");
    var companySummary = compParts.join(" · ") || "재무 정보 제한";

    // reason (상위 3개 근거)
    var reasonParts = [];
    if (tm) {
      reasonParts.push(
        tm.themeRank + "위 테마 '" + tm.themeName + "' " + (tm.isLeader ? "대장주" : "2등주")
        + (tm.leaderName ? "(대장주 " + tm.leaderName + (tm.leaderChangePct !== null ? " +" + round2(tm.leaderChangePct) + "%" : "") + ")" : "")
      );
    }
    if (foreignQty !== null && foreignQty > 0 && organQty !== null && organQty > 0) {
      reasonParts.push("외인·기관 동반 순매수");
    } else if (foreignQty !== null && foreignQty > 0) {
      reasonParts.push("외인 순매수 " + fmtManju(foreignQty));
    }
    var chartReason = [];
    if (isBreakout20) chartReason.push("20일 고점 돌파");
    else if (hasMaAlign) chartReason.push("5·20일선 정배열");
    if (volumeRatio !== null && volumeRatio >= 1.2) chartReason.push("거래량 " + volumeRatio.toFixed(1) + "배");
    if (chartReason.length) reasonParts.push(chartReason.join("·"));
    if (reasonParts.length < 3 && catalysts.length > 0) reasonParts.push("호재공시 반영");
    if (reasonParts.length < 3 && closeStrengthPct >= 75) reasonParts.push("고가마감 강도 " + closeStrengthPct + "%");
    var reason = reasonParts.slice(0, 3).join(" · ") || (type + " · 종합 " + totalScore + "점");

    var latestNews = newsItems[0] || null;

    var scoredObj = {
      rank: 0,
      code: c.code,
      name: c.name,
      market: c.market,
      type: type,
      score: totalScore,
      baseScore: baseScore,
      preMarketDelta: preDelta,
      regimePenalty: regimePenalty,
      riskPenalty: riskPenalty,
      price: c.price,
      changePct: round2(c.changePct),
      tradingValue: c.tradingValue,
      tradingValueText: formatKrwShort(c.tradingValue),
      marketCap: c.marketCap,
      marketCapText: formatKrwShort(c.marketCap),
      capClass: capClass,
      practical: true,
      tags: tags,
      reason: reason,
      theme: tm ? {
        name: tm.themeName,
        rank: tm.themeRank,
        changeRate: round2(tm.themeChangeRate),
        leaderName: tm.leaderName,
        leaderChangePct: tm.leaderChangePct !== null ? round2(tm.leaderChangePct) : null
      } : null,
      plan: applyMaxLossGuard_(plan),
      chartSummary: chartSummary,
      supplySummary: supplySummary,
      newsDisclosureSummary: newsDisclosureSummary,
      companySummary: companySummary,
      newsHeadline: latestNews ? latestNews.title : "",
      newsLine: latestNews ? (latestNews.title + (latestNews.office ? " (" + latestNews.office + ")" : "")) : "",
      newsUrl: latestNews ? latestNews.url : "",
      newsItems: newsItems,
      disclosures: disclosures.slice(0, 5),
      catalysts: catalysts,
      risks: risks,
      fundamentals: fund,
      dataQuality: dataQuality,
      priceData: {
        high: c.high,
        low: c.low,
        closeStrengthPct: closeStrengthPct,
        upperWickPct: upperWickPct,
        volumeRatio: volumeRatio,
        ma5: ma5 !== null ? round2(ma5) : null,
        ma20: ma20 !== null ? round2(ma20) : null,
        ma60: ma60 !== null ? round2(ma60) : null,
        chg60dPct: chg60dPct,
        high20: high20 || null,
        distanceToHighPct: distanceToHighPct,
        cum5dPct: cum5dPct,
        afterHoursPct: c.isAfterHoursOpen ? c.afterHoursPct : null,
        afterHoursPrice: c.isAfterHoursOpen ? c.afterHoursPrice : null
      },
      scores: {
        intraday: { score: scoreA, max: 15 },
        theme: { score: scoreB, max: 15 },
        supply: { score: scoreC, max: 15 },
        chart: { score: scoreD, max: 25 },
        newsDisclosure: { score: scoreE, max: 15 },
        company: { score: scoreF, max: 15 }
      },
      // [v10.2] 검증기 스냅샷(foreign_net·organ_net)용 수급 원값
      supplyData: {
        foreignNet: foreignQty,
        organNet: organQty,
        foreignDays: foreignDays,
        organDays: organDays,
        trendDate: trendDate
      }
    };
    if (shadowTag) {
      scoredObj.poolTier = shadowTag;
      scoredObj.shadowGapR = shadowGapR;
      shadowScoredItems.push(scoredObj);
    } else {
      scoredItems.push(scoredObj);
    }
  }
  timingMs.loop = Math.max(0, Date.now() - loopStartedAt);

  scoredItems.sort(function(a, b) {
    if (b.score !== a.score) return b.score - a.score;
    return b.tradingValue - a.tradingValue;
  });

  // [v10] 테마당 최대 2종목 서버 제한 (테마 없는 종목은 제한 대상에서 제외)
  var themeCounts = {};
  var topItems = [];
  var excludedTheme = [];
  for (var si = 0; si < scoredItems.length && topItems.length < limit; si++) {
    var sit = scoredItems[si];
    var thName = (sit.theme && sit.theme.name) ? String(sit.theme.name).trim() : "";
    if (thName) {
      if ((themeCounts[thName] || 0) >= THEME_MAX) {
        var themeReason = "같은 테마 '" + thName + "' " + THEME_MAX + "종목 초과 제외";
        excludedTheme.push({ code: sit.code, name: sit.name, changePct: round2(sit.changePct), score: sit.score, reason: themeReason });
        excluded.push({ code: sit.code, name: sit.name, changePct: round2(sit.changePct), reason: themeReason });
        continue;
      }
      themeCounts[thName] = (themeCounts[thName] || 0) + 1;
    }
    topItems.push(sit);
  }
  var riskGuardExceededCount = 0;
  var entryStyleCounts = { momentum: 0, pullback: 0 };
  topItems = topItems.map(function(it, idx) {
    it.rank = idx + 1;
    if (it && it.plan && it.plan.withinMaxLoss === false) riskGuardExceededCount++;
    if (it && it.plan) {
      if (it.plan.entryStyle === "momentum") entryStyleCounts.momentum++;
      else entryStyleCounts.pullback++;
    }
    return it;
  });

  var poolItems = [];
  if (includePool) {
    var poolSeen = {};
    function poolPush_(it, tier) {
      if (!it || !it.code || poolSeen[it.code]) return;
      poolSeen[it.code] = true;
      var obj = Object.assign({}, it);
      obj.poolTier = tier;
      obj.isBreakout20 = (it.priceData && Number(it.priceData.high20) > 0 && Number(it.price) > 0) ? (Number(it.price) >= Number(it.priceData.high20)) : false;
      obj.rrT1Raw = (it.plan && typeof it.plan.rrT1Net === "number") ? it.plan.rrT1Net : null;
      obj.usSectorTag = getUsSectorTag_((it.theme && it.theme.name) ? it.theme.name : "", it.name || "");
      poolItems.push(obj);
    }
    topItems.forEach(function (it) { poolPush_(it, "main_v10_3"); });
    shadowScoredItems.sort(function (a, b) {
      var ta = (a.poolTier === "shadow_break") ? 0 : 1;
      var tb = (b.poolTier === "shadow_break") ? 0 : 1;
      if (ta !== tb) return ta - tb;
      if (b.score !== a.score) return b.score - a.score;
      return b.tradingValue - a.tradingValue;
    });
    shadowScoredItems.forEach(function (it) { poolPush_(it, it.poolTier || "shadow_07r"); });
    scoredItems.forEach(function (it) { poolPush_(it, "watch"); });
    poolItems = poolItems.slice(0, VERIFIER_POOL_MAX);
    poolItems.forEach(function (it, idx) { it.poolRank = idx + 1; });
  }

  excludedChase.sort(function(a, b) { return b.changePct - a.changePct; });
  var excludedChaseTop10 = excludedChase.slice(0, 10);

  // [v10.2] 부분결과 — 시간예산으로 후보를 다 못 본 경우
  var partial = (topItems.length < limit && finalistsChecked < finalists.length);
  var partialReason = partial ? ("시간예산 초과 — 상위 " + topItems.length + "개만 평가") : "";

  var result = {
    ok: true,
    source: "naverTomorrow",
    sourceLabel: "네이버페이 증권·네이버 금융·OpenDART",
    updatedAt: now.toISOString(),
    generatedAtKst: generatedAtKst,
    todayKst: todayKst,
    dataDate: dataDate,
    isHoliday: isHoliday,
    isTradingDay: isTradingDayToday,
    isPreOpen: isPreOpen,
    holidayName: holidayName,
    marketStatus: marketStatus,
    honestNote: "100% 예측이 아닌 오늘 장 강도·테마 순환·수급·차트·뉴스·공시·기업정보 기반 내일장 유망 후보입니다. 투자 자문이 아닙니다.",
    criteria: {
      chaseExcludedPct: 12,
      candidateMinPct: 1,
      candidateMaxPct: 11.99,
      liquidityMinTradingValue: MIN_TRADING_VALUE,
      themeMaxPerTheme: THEME_MAX,
      finalistTarget: FINALIST_TARGET,
      limit: limit,
      weights: {
        intraday: 15,
        theme: 15,
        supply: 15,
        chart: 25,
        newsDisclosure: 15,
        company: 15
      },
      version: ANALYZER_VERSION,
      weightsEffective: { intradayMax: 15, themeMax: 14, supplyMax: 15, chartMax: 25, newsDisclosureMax: 15, companyMax: 15 },
      plan: TOMORROW_PLAN,
      regime: { bothBelowPenalty: -6, oneBelowPenalty: -3 },
      riskLimits: buildRiskLimitsMeta_(),
      entryStyleRules: buildEntryStyleRulesMeta_(),
      riskRules: "하드제외: 횡령·배임·상장폐지·관리종목·투자경고·거래정지·단기과열·감사의견·의견거절·계속기업·감사범위·유상증자·전환사채·전환우선주·신주인수권 (해제·해소·기각·철회·취소 제외, 종속회사는 −4, 발행결과·납입완료 사후 결과 공시는 결정·지정·예고 미포함 시 제외) / 소프트 −6: 감자·소송·중대재해·불성실공시·최대주주변경·경영권변경 / 재무 −3·−4: 순이익·영업이익 적자",
      budget: { preMs: PRE_BUDGET_MS, hardMs: HARD_BUDGET_MS }
    },
    market: macroBundle.macro,
    preMarket: preMarket,
    excludedChaseCount: excludedChase.length,
    excludedChase: excludedChaseTop10,
    excludedLiquidityCount: excludedLiquidity.length,
    excludedLiquidity: excludedLiquidity.slice(0, 30),
    excludedThemeCount: excludedTheme.length,
    excludedCount: excluded.length,
    excluded: excluded,
    partial: partial,
    partialReason: partialReason,
    items: topItems,
    pool: poolItems,
    stats: {
      poolSize: poolSize,
      candidateCount: candidates.length,
      finalistsChecked: finalistsChecked,
      scoredCount: scoredItems.length,
      excludedCount: excluded.length,
      excludedChaseCount: excludedChase.length,
      excludedLiquidityCount: excludedLiquidity.length,
      excludedThemeCount: excludedTheme.length,
      excludedTrendCount: excludedTrendCount,
      excludedResistanceCount: excludedResistanceCount,
      excludedRRCount: excludedRRCount,
      skippedNoHistoryCount: excludedNoHistoryCount,
      riskGuardExceededCount: riskGuardExceededCount,
      entryStyleCounts: entryStyleCounts,
      budgetHit: budgetBroken,
      practicalCount: topItems.length,
      timingMs: {
        pre: timingMs.pre,
        realtimeBatch: timingMs.realtimeBatch,
        loop: timingMs.loop,
        total: Math.max(0, Date.now() - startedAt)
      }
    }
  };

  __tomorrowPrefetchMap = null;

  try {
    var outJson = JSON.stringify(result);
    var cacheTtl = (marketStatus === "OPEN" || (isTradingDayToday && nowMinutes >= 8 * 60 && nowMinutes < 9 * 60)) ? 120 : 600;
    if (result.partial && cacheTtl > 120) cacheTtl = 120;
    var isEmptyPartial = (result.partial === true && (!result.items || result.items.length === 0));
    if (outJson.length < 95000) {
      if (isEmptyPartial) {
        cache.put(failCdKey, outJson, 45);
      } else if (!result.partial || !cache.get(cacheKey)) {
        cache.put(cacheKey, outJson, cacheTtl);
      }
    }
  } catch (e) {}

  return result;
}

/* =========================================================
 * 목표가·손절가 알림 장부 API (Google Sheet 저장)
 * ========================================================= */

/**
 * 알림 장부 스프레드시트 열기 (없거나 실패 시 자동 생성 후 ID 저장)
 */
function getAlertSheet() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty(ALERT_PROP_KEY);
  let ss = null;

  if (savedId) {
    try {
      ss = SpreadsheetApp.openById(savedId);
    } catch (e) {
      ss = null;
    }
  }

  if (!ss) {
    ss = SpreadsheetApp.create(ALERT_SHEET_NAME);
    props.setProperty(ALERT_PROP_KEY, ss.getId());
  }

  let sheet = ss.getSheetByName(ALERT_TAB_NAME);
  if (!sheet) {
    sheet = ss.getSheets()[0];
    sheet.setName(ALERT_TAB_NAME);
  }

  // 1행 헤더가 비어 있으면 초기화 및 1행 고정
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(ALERT_HEADERS);
    sheet.setFrozenRows(1);
  } else {
    const firstRow = sheet.getRange(1, 1, 1, ALERT_HEADERS.length).getValues()[0];
    const hasHeader = String(firstRow[0] || "").trim() === "id";
    if (!hasHeader) {
      sheet.getRange(1, 1, 1, ALERT_HEADERS.length).setValues([ALERT_HEADERS]);
    }
    sheet.setFrozenRows(1);
  }

  return sheet;
}

/**
 * 시트의 모든 알림 행을 객체 배열로 읽기 (rowNumber 포함)
 */
function readAllAlertRows(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];

  const values = sheet.getRange(2, 1, lastRow - 1, ALERT_HEADERS.length).getValues();
  const rows = [];

  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    const rawCode = String(r[1] !== undefined && r[1] !== null ? r[1] : "").trim();
    if (!rawCode && !r[0]) continue;

    rows.push({
      rowNumber: i + 2,
      item: {
        id: String(r[0] || ""),
        code: rawCode,
        name: String(r[2] || ""),
        currency: String(r[3] || "KRW").trim().toUpperCase() === "USD" ? "USD" : "KRW",
        target: toNumber(r[4], 0),
        stop: toNumber(r[5], 0),
        createdAt: r[6] instanceof Date ? r[6].toISOString() : String(r[6] || ""),
        updatedAt: r[7] instanceof Date ? r[7].toISOString() : String(r[7] || ""),
        status: String(r[8] || "active").trim()
      }
    });
  }

  return rows;
}

/**
 * active 상태인 알림 목록만 반환
 */
function getActiveAlertItems(sheet) {
  return readAllAlertRows(sheet)
    .map(function (entry) { return entry.item; })
    .filter(function (item) { return item.status === "active"; });
}

/**
 * 알림 목록 조회 (?mode=alerts)
 */
function handleListAlerts() {
  const sheet = getAlertSheet();
  return {
    ok: true,
    items: getActiveAlertItems(sheet)
  };
}

/**
 * 알림 추가 / 수정 (?mode=addalert)
 */
function handleAddAlert(params) {
  const code = String(params.code || "").trim();
  if (!code) {
    return { ok: false, error: "종목 코드(code)를 입력해 주세요." };
  }

  const name = String(params.name || "").trim();
  const currencyRaw = String(params.currency || "KRW").trim().toUpperCase();
  const currency = currencyRaw === "USD" ? "USD" : "KRW";

  const targetNum = Number(String(params.target !== undefined ? params.target : "").replace(/,/g, "").trim());
  const stopNum = Number(String(params.stop !== undefined ? params.stop : "").replace(/,/g, "").trim());

  if (!isFinite(targetNum) || !isFinite(stopNum) || targetNum <= 0 || stopNum <= 0) {
    return { ok: false, error: "target·stop은 0보다 큰 숫자로 입력해 주세요." };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = getAlertSheet();
    const rows = readAllAlertRows(sheet);
    const nowIso = new Date().toISOString();

    let existingEntry = null;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].item.status === "active" && String(rows[i].item.code).trim() === code) {
        existingEntry = rows[i];
        break;
      }
    }

    let savedItem;
    if (existingEntry) {
      savedItem = {
        id: existingEntry.item.id || Utilities.getUuid(),
        code: code,
        name: name || existingEntry.item.name,
        currency: currency,
        target: targetNum,
        stop: stopNum,
        createdAt: existingEntry.item.createdAt || nowIso,
        updatedAt: nowIso,
        status: "active"
      };
      sheet.getRange(existingEntry.rowNumber, 1, 1, ALERT_HEADERS.length).setValues([[
        savedItem.id,
        "'" + savedItem.code,
        savedItem.name,
        savedItem.currency,
        savedItem.target,
        savedItem.stop,
        savedItem.createdAt,
        savedItem.updatedAt,
        savedItem.status
      ]]);
    } else {
      savedItem = {
        id: Utilities.getUuid(),
        code: code,
        name: name,
        currency: currency,
        target: targetNum,
        stop: stopNum,
        createdAt: nowIso,
        updatedAt: nowIso,
        status: "active"
      };
      sheet.appendRow([
        savedItem.id,
        "'" + savedItem.code,
        savedItem.name,
        savedItem.currency,
        savedItem.target,
        savedItem.stop,
        savedItem.createdAt,
        savedItem.updatedAt,
        savedItem.status
      ]);
    }

    const entryRaw = params.entry !== undefined ? params.entry : params.entryPrice;
    const entryNum = (entryRaw === undefined || entryRaw === null || String(entryRaw).trim() === "")
      ? NaN
      : Number(String(entryRaw).replace(/,/g, "").trim());
    let riskGuard = undefined;
    if (isFinite(entryNum) && entryNum > 0) {
      const stopPctFromEntry = round2((stopNum / entryNum - 1) * 100);
      const exceeded = stopPctFromEntry < MAX_LOSS_PCT;
      riskGuard = {
        maxLossPct: MAX_LOSS_PCT,
        entry: entryNum,
        stopPctFromEntry: stopPctFromEntry,
        exceeded: exceeded,
        note: exceeded ? ("손절가가 진입가 대비 -" + Math.abs(stopPctFromEntry).toFixed(1) + "% — 1회 최대 손실 " + MAX_LOSS_PCT + "% 초과") : ""
      };
    }

    const resp = {
      ok: true,
      item: savedItem,
      items: getActiveAlertItems(sheet)
    };
    if (riskGuard) resp.riskGuard = riskGuard;
    return resp;
  } finally {
    lock.releaseLock();
  }
}

/**
 * 알림 삭제 (?mode=removealert&code=... 또는 &id=...)
 */
function handleRemoveAlert(params) {
  const code = String(params.code || "").trim();
  const id = String(params.id || "").trim();

  if (!code && !id) {
    return { ok: false, error: "삭제할 종목 코드(code) 또는 알림 id를 입력해 주세요." };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = getAlertSheet();
    const rows = readAllAlertRows(sheet);
    const toDelete = [];

    for (let i = 0; i < rows.length; i++) {
      const item = rows[i].item;
      const matchId = id && String(item.id).trim() === id;
      const matchCode = code && String(item.code).trim() === code;
      if (matchId || matchCode) {
        toDelete.push(rows[i].rowNumber);
      }
    }

    // 아래 행부터 위로 삭제해 행 번호 밀림 방지
    toDelete.sort(function (a, b) { return b - a; });
    for (let j = 0; j < toDelete.length; j++) {
      sheet.deleteRow(toDelete[j]);
    }

    return {
      ok: true,
      removed: toDelete.length,
      items: getActiveAlertItems(sheet)
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 모든 active 알림 종목 최신 시세 점검 (?mode=checkalerts)
 */
function handleCheckAlerts() {
  const sheet = getAlertSheet();
  const activeItems = getActiveAlertItems(sheet);
  const items = [];
  const triggered = [];

  for (let i = 0; i < activeItems.length; i++) {
    const alert = activeItems[i];
    let quoteOk = false;
    let quoteError = "";
    let q = null;

    try {
      q = alert.currency === "USD"
        ? fetchYahooQuote(alert.code, alert.name)
        : fetchNaverDomestic(alert.code, alert.name);

      if (q && q.ok) {
        quoteOk = true;
      } else {
        quoteError = (q && q.error) ? q.error : "시세를 조회하지 못했습니다.";
      }
    } catch (e) {
      quoteOk = false;
      quoteError = e && e.message ? e.message : String(e);
    }

    const price = quoteOk ? Number(q.price) : 0;
    const change = quoteOk ? Number(q.change) : 0;
    const changePct = quoteOk ? Number(q.changePct) : 0;
    let condition = null;

    if (quoteOk) {
      if (alert.target > 0 && price >= alert.target) {
        condition = "TARGET_HIT";
      } else if (alert.stop > 0 && price <= alert.stop) {
        condition = "STOP_HIT";
      }
    }

    const merged = {
      id: alert.id,
      code: alert.code,
      name: alert.name,
      currency: alert.currency,
      target: Number(alert.target),
      stop: Number(alert.stop),
      createdAt: alert.createdAt,
      updatedAt: alert.updatedAt,
      status: alert.status,
      price: price,
      change: change,
      changePct: changePct,
      market: quoteOk ? String(q.market || "") : "",
      marketStatus: quoteOk ? String(q.marketStatus || "") : "",
      localTradedAt: quoteOk ? String(q.localTradedAt || "") : "",
      warning: quoteOk ? String(q.warning || "") : "",
      quoteOk: quoteOk,
      quoteError: quoteError,
      condition: condition
    };
    if (quoteOk && price > 0 && Number(alert.stop) > 0) {
      const stopDistancePct = round2((Number(alert.stop) / price - 1) * 100);
      merged.stopDistancePct = stopDistancePct;
      merged.maxLossExceeded = stopDistancePct < MAX_LOSS_PCT;
    }

    items.push(merged);
    if (quoteOk && condition !== null) {
      triggered.push(merged);
    }
  }

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    riskLimits: buildRiskLimitsMeta_(),
    items: items,
    triggered: triggered
  };
}


/* =====================================================================
 * [v7] 뉴스 헬퍼 · 급등주 TOP5 뉴스 선별 · ?mode=value (저평가 가치투자 TOP 5)
 * ===================================================================== */

/**
 * 종목 뉴스 목록 (네이버 종목 뉴스 API). withinDays 이내 최신 maxItems건, 없으면 최신 1건.
 * 캐시: CacheService 600초.
 */
function fetchStockNewsItems(code, maxItems, withinDays) {
  var cleanCode = String(code || "").trim();
  if (!cleanCode) return [];
  var limit = Math.max(1, Math.min(10, toNumber(maxItems, 2)));
  var days = Math.max(1, toNumber(withinDays, 7));
  var cacheKey = "news_v12_" + cleanCode + "_" + limit + "_" + days;
  var cache = null;
  try {
    cache = CacheService.getScriptCache();
    var cached = cache.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch (e) {}

  try {
    var groups = fetchJson("https://m.stock.naver.com/api/news/stock/" + encodeURIComponent(cleanCode) + "?page=1&pageSize=5");
    if (!Array.isArray(groups)) return [];

    var nowMs = Date.now();
    var windowMs = days * 24 * 3600 * 1000;
    var all = [];
    var recent = [];

    groups.forEach(function (g) {
      var list = (g && Array.isArray(g.items)) ? g.items : [];
      list.forEach(function (it) {
        var dtStr = String(it && it.datetime || "").trim();
        var m = dtStr.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
        var dtMs = null;
        var formatted = dtStr;
        if (m) {
          formatted = m[1] + "-" + m[2] + "-" + m[3] + " " + m[4] + ":" + m[5];
          dtMs = Date.parse(m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":00+09:00");
        }
        var title = decodeHtmlEntities(it && (it.titleFull || it.title) || "").replace(/\s+/g, " ").trim();
        if (!title) return;
        var row = {
          title: title,
          office: String(it && it.officeName || ""),
          datetime: formatted,
          url: String(it && it.mobileNewsUrl || ""),
          _ms: (dtMs && !isNaN(dtMs)) ? dtMs : 0
        };
        all.push(row);
        if (row._ms && (nowMs - row._ms) <= windowMs) recent.push(row);
      });
    });

    all.sort(function (a, b) { return b._ms - a._ms; });
    recent.sort(function (a, b) { return b._ms - a._ms; });
    var picked = recent.length > 0 ? recent.slice(0, limit) : all.slice(0, 1);
    var seen = {};
    var out = [];
    picked.forEach(function (x) {
      if (seen[x.title]) return;
      seen[x.title] = true;
      out.push({ title: x.title, office: x.office, datetime: x.datetime, url: x.url });
    });

    try {
      var json = JSON.stringify(out);
      if (cache && json.length < 95000) cache.put(cacheKey, json, 600);
    } catch (e) {}
    return out;
  } catch (e) {
    return [];
  }
}

/**
 * HTML selectTop5Movers와 동일 규칙으로 급등주 TOP 5 코드 선별.
 * - 제외/후순위: 등락률 >= 25%, 투자경고·관리종목·거래정지, ETN·레버리지·인버스·선물
 * - 1순위: 등락률 3~20% 중 거래대금 내림차순 5개, 모자라면 나머지에서 거래대금순으로 채움
 */
function pickTop5MoverCodes(items, count) {
  var n = Math.max(1, Math.min(5, toNumber(count, 5)));
  var enriched = (items || []).map(function (m) {
    var pct = Number(m && m.changePct) || 0;
    var tv = Number(m && m.tradingValue) || 0;
    var nameStr = String(m && m.name || "");
    var warnStr = String(m && m.warning || "") + " " + String(m && m.marketAlertType || "");
    var isHot = pct >= 25 || /투자경고|관리종목|거래정지/.test(warnStr + " " + nameStr);
    var isDeriv = /(ETN|레버리지|인버스|선물)/i.test(nameStr);
    return { code: String(m && m.code || ""), pct: pct, tv: tv, isHot: isHot, isDeriv: isDeriv };
  });
  var tier1 = enriched.filter(function (x) {
    return !x.isHot && !x.isDeriv && x.pct >= 3 && x.pct <= 20;
  }).sort(function (a, b) { return b.tv - a.tv; });

  var picked = tier1.slice(0, n);
  var pickedSet = {};
  picked.forEach(function (x) { pickedSet[x.code] = true; });

  if (picked.length < n) {
    var rest = enriched.filter(function (x) { return !pickedSet[x.code]; })
      .sort(function (a, b) { return b.tv - a.tv; });
    for (var i = 0; i < rest.length && picked.length < n; i++) {
      picked.push(rest[i]);
      pickedSet[rest[i].code] = true;
    }
  }
  return picked.map(function (x) { return x.code; }).filter(function (c) { return !!c; });
}

/**
 * ?mode=value — 💎 저평가 가치투자 TOP 5
 * 실적(흑자·성장) + 건전성(ROE·부채비율·배당) + 자산 대비 저평가(저PER·저PBR) + 모멘텀(테마·수익률·추세·뉴스)
 * 데이터: 네이버페이 증권 테마 랭킹 상위 20개 + 테마별 종목리스트(재무 지표 포함) → 3단계 완화 스크리닝
 *       → 상위 후보 20일 일봉(MA5·MA20·5일 수익률) + 최근 뉴스로 모멘텀 확인 → 최종 limit개
 */
function handleValue(params) {
  var limit = Math.max(1, Math.min(10, toNumber(params.limit, 5)));
  var cacheKey = "value_resp_v2_" + limit;
  var cache = null;
  try {
    cache = CacheService.getScriptCache();
    var cached = cache.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch (e) {}

  var now = new Date();
  var generatedAtKst = Utilities.formatDate(now, "Asia/Seoul", "yyyy-MM-dd HH:mm");

  var themes = [];
  try {
    var rankRes = fetchJson("https://stock.naver.com/api/stockSecurity/rankings/v2/domestic/themes?sortType=changeRate&size=20&period=daily");
    themes = (rankRes && Array.isArray(rankRes.items)) ? rankRes.items.slice(0, 20) : [];
  } catch (e) {
    themes = [];
  }
  if (!themes.length) {
    return { ok: false, error: "테마 랭킹을 불러오지 못해 가치투자 후보를 선별할 수 없습니다." };
  }

  // 1) 테마별 종목(재무 지표 포함)으로 후보 풀 구성
  var pool = {};
  var poolThemeNames = {};
  var startedAt = Date.now();
  for (var i = 0; i < themes.length; i++) {
    if (i >= 6 && Date.now() - startedAt > 40000) break; // 시간 안전장치
    var th = themes[i] || {};
    var tNo = String(th.code || "").trim();
    if (!tNo) continue;
    var tName = String(th.name || "").trim();
    var tRank = toNumber(th.ranking, i + 1);
    var tRate = toNumber(th.changeRate, 0);

    var detailItems = [];
    try {
      var dRes = fetchJson("https://stock.naver.com/api/domestic/market/theme/" + encodeURIComponent(tNo) + "/stocklist?sortType=marketCap&sortDirection=desc&size=100");
      detailItems = (dRes && Array.isArray(dRes.items)) ? dRes.items : [];
    } catch (e) {
      detailItems = [];
    }

    for (var j = 0; j < detailItems.length; j++) {
      var d = detailItems[j] || {};
      var code = String(d.itemCode || "").trim();
      if (!code) continue;
      var name = String(d.itemName || code).trim();
      if (/(스팩|SPAC|ETN|레버리지|인버스|ETF|합성)/i.test(name)) continue;
      if (d.stockEndType && String(d.stockEndType) !== "stock") continue;
      if (d.tradableStatusCode && String(d.tradableStatusCode) !== "ok") continue;
      if (/투자경고|관리종목|거래정지|단기과열|환기종목/.test(name)) continue;

      var krx = d.krx || {};
      var price = toNumber(krx.currentPrice, 0);
      if (price <= 0) continue;

      var assets = toNullableNumber(d.totalAssets);
      var liab = toNullableNumber(d.totalLiabilities);
      var debtRatio = (assets !== null && liab !== null && (assets - liab) > 0)
        ? round2((liab / (assets - liab)) * 100) : null;

      var rawTvV = krx.tradingValue;
      var tvStrV = (rawTvV === undefined || rawTvV === null) ? "" : String(rawTvV).replace(/,/g, "").trim();
      var tvKnownV = tvStrV !== "" && isFinite(Number(tvStrV));
      var rec = {
        code: code,
        name: name,
        market: String(d.marketType || ""),
        price: price,
        changePct: toNumber(krx.changeRate, 0),
        tradingValue: toNumber(krx.tradingValue, 0),
        tradingValueKnown: tvKnownV,
        marketCap: toNumber(krx.marketCap, 0),
        per: toNullableNumber(d.per),
        pbr: toNullableNumber(d.pbr),
        roe: toNullableNumber(d.roe),
        dividendRate: toNullableNumber(d.dividendRate),
        salesGrowth: toNullableNumber(d.salesIncreaseRate),
        opGrowth: toNullableNumber(d.operatingProfitIncreaseRate),
        operatingProfit: toNullableNumber(d.operatingProfit),
        netIncome: toNullableNumber(d.netIncome),
        debtRatio: debtRatio,
        description: String(d.sectorDescription || "").slice(0, 160),
        themeName: tName,
        themeRank: tRank,
        themeChangeRate: tRate
      };

      if (!pool[code]) {
        pool[code] = rec;
        poolThemeNames[code] = [tName];
      } else {
        if (tRank < pool[code].themeRank) {
          pool[code].themeName = tName;
          pool[code].themeRank = tRank;
          pool[code].themeChangeRate = tRate;
        }
        if (tName && poolThemeNames[code].indexOf(tName) < 0 && poolThemeNames[code].length < 3) {
          poolThemeNames[code].push(tName);
        }
      }
    }
  }

  var allPool = [];
  Object.keys(pool).forEach(function (k) {
    pool[k].themeNames = poolThemeNames[k] || [pool[k].themeName];
    allPool.push(pool[k]);
  });

  var liquidityPassed = [];
  var excludedLiquidity = [];
  var excludedLiquidityUnknown = [];
  allPool.forEach(function (x) {
    var tv = toNumber(x.tradingValue, 0);
    if (x.tradingValueKnown !== true) {
      excludedLiquidityUnknown.push({
        code: x.code,
        name: x.name,
        tradingValue: null,
        tradingValueUnknown: true,
        reason: "거래대금 정보 없음 — 유동성 확인 불가 제외"
      });
      return;
    }
    if (!(tv >= LIQUIDITY_MIN_TRADING_VALUE)) {
      excludedLiquidity.push({
        code: x.code,
        name: x.name,
        changePct: round2(x.changePct),
        tradingValue: tv,
        tradingValueText: formatKrwShort(tv),
        reason: "거래대금 30억 미만 (" + formatKrwShort(tv) + ")"
      });
      return;
    }
    liquidityPassed.push(x);
  });

  // 2) 점수화 (밸류에이션 + 수익성·건전성 + 성장 + 모멘텀)
  function scoreBase(x) {
    var s = 0;
    if (x.per !== null && x.per > 0) {
      s += x.per <= 7 ? 22 : x.per <= 10 ? 16 : x.per <= 13 ? 10 : 4;
    }
    if (x.pbr !== null && x.pbr > 0) {
      s += x.pbr <= 0.6 ? 18 : x.pbr <= 0.8 ? 14 : x.pbr <= 1.0 ? 10 : x.pbr <= 1.3 ? 5 : 0;
    }
    if (x.roe !== null) {
      s += x.roe >= 15 ? 16 : x.roe >= 10 ? 11 : x.roe >= 7 ? 6 : 0;
    }
    if (x.debtRatio !== null) {
      s += x.debtRatio <= 80 ? 10 : x.debtRatio <= 120 ? 6 : x.debtRatio <= 180 ? 2 : 0;
    }
    if (x.dividendRate !== null) {
      s += x.dividendRate >= 3 ? 8 : x.dividendRate >= 1.5 ? 5 : x.dividendRate > 0 ? 3 : 0;
    }
    if (x.operatingProfit !== null && x.operatingProfit > 0) s += 6;
    if (x.salesGrowth !== null && x.salesGrowth > 0) s += x.salesGrowth >= 10 ? 6 : 4;
    if (x.opGrowth !== null && x.opGrowth > 0) s += x.opGrowth >= 30 ? 8 : 5;

    var c = x.changePct;
    s += (c >= 3 && c <= 8) ? 12 : (c > 8 && c <= 15) ? 10 : c > 0 ? 6 : 0;
    s += x.themeRank <= 5 ? 8 : x.themeRank <= 10 ? 5 : 2;
    if (x.marketCap > 0 && (x.tradingValue / x.marketCap) * 100 >= 0.5) s += 4;
    return s;
  }

  function hasGrowth(x) {
    return (x.salesGrowth !== null && x.salesGrowth > 0) || (x.opGrowth !== null && x.opGrowth > 0);
  }
  function isValuePositive(x) {
    return x.per !== null && x.per > 0 && x.pbr !== null && x.pbr > 0 && x.operatingProfit !== null && x.operatingProfit > 0;
  }

  // A(엄격) → B → C(완화) — 유동성 30억 통과 풀 기준
  var tierA = liquidityPassed.filter(function (x) {
    return isValuePositive(x) && x.per <= 12 && x.pbr <= 1.3 && x.roe !== null && x.roe >= 8
      && hasGrowth(x) && (x.debtRatio === null || x.debtRatio <= 200);
  });
  var tierB = liquidityPassed.filter(function (x) {
    return isValuePositive(x) && x.per <= 16 && x.pbr <= 1.6 && x.roe !== null && x.roe >= 6
      && hasGrowth(x) && (x.debtRatio === null || x.debtRatio <= 250);
  });
  var tierC = liquidityPassed.filter(function (x) {
    return isValuePositive(x) && x.per <= 25 && x.pbr <= 2.5 && x.roe !== null && x.roe >= 3
      && (x.debtRatio === null || x.debtRatio <= 350);
  });

  var tierUsed = tierA.length >= limit ? "A" : (tierB.length >= limit ? "B" : (tierC.length >= limit ? "C" : "ALL"));
  var candidates = tierUsed === "A" ? tierA : tierUsed === "B" ? tierB : tierUsed === "C" ? tierC : liquidityPassed.filter(isValuePositive);

  var ranked = candidates.map(function (x) { return { item: x, score: scoreBase(x) }; })
    .sort(function (a, b) { return b.score - a.score; });

  // 3) 상위 후보 12개: 20일 일봉 추세 + 뉴스 확인 후 최종 점수 재정렬
  var finalists = ranked.slice(0, Math.max(limit + 7, 12));
  var enriched = finalists.map(function (entry) {
    var x = entry.item;
    var s = entry.score;
    var ma5 = null, ma20 = null, ret5d = null, aboveMa20 = false, aboveMa5 = false, aligned = false;
    try {
      var hist = fetchJson("https://m.stock.naver.com/api/stock/" + encodeURIComponent(x.code) + "/price?pageSize=25");
      if (Array.isArray(hist) && hist.length) {
        var closesDesc = hist.map(function (p) { return toNumber(p && p.closePrice, 0); }).filter(function (v) { return v > 0; });
        var closes = closesDesc.slice().reverse(); // 오래된 → 최신
        var nC = closes.length;
        if (nC >= 5) {
          var sum5 = 0;
          for (var a5 = nC - 5; a5 < nC; a5++) sum5 += closes[a5];
          ma5 = round2(sum5 / 5);
        }
        if (nC >= 20) {
          var sum20 = 0;
          for (var a20 = nC - 20; a20 < nC; a20++) sum20 += closes[a20];
          ma20 = round2(sum20 / 20);
        }
        if (nC >= 6 && closes[nC - 6] > 0) {
          ret5d = round2(((closes[nC - 1] - closes[nC - 6]) / closes[nC - 6]) * 100);
        }
        aboveMa20 = (ma20 !== null && x.price >= ma20);
        aboveMa5 = (ma5 !== null && x.price >= ma5);
        aligned = (ma5 !== null && ma20 !== null && ma5 > ma20 && x.price > ma5);
      }
    } catch (e) {}
    var news = fetchStockNewsItems(x.code, 2, 7);

    if (aboveMa20) s += 5;
    if (aligned) s += 5;
    if (ret5d !== null && ret5d > 0) s += 3;
    if (ret5d !== null && ret5d > 20) s -= 3; // 단기 과열 감점
    if (news && news.length) s += 4;

    var tags = [];
    if (x.per !== null && x.per > 0 && x.per <= 10) tags.push("저PER " + round2(x.per) + "배");
    if (x.pbr !== null && x.pbr > 0 && x.pbr <= 1.0) tags.push("저PBR " + round2(x.pbr) + "배");
    if (x.roe !== null && x.roe >= 10) tags.push("ROE " + round2(x.roe) + "%");
    if (x.debtRatio !== null && x.debtRatio <= 100) tags.push("부채비율 " + round2(x.debtRatio) + "%");
    if (x.dividendRate !== null && x.dividendRate >= 1.5) tags.push("배당 " + round2(x.dividendRate) + "%");
    if (x.opGrowth !== null && x.opGrowth > 0) tags.push("영업이익 +" + round2(x.opGrowth) + "%");
    if (x.salesGrowth !== null && x.salesGrowth > 0) tags.push("매출 +" + round2(x.salesGrowth) + "%");
    if (aligned) tags.push("5·20일선 정배열");
    else if (aboveMa20) tags.push("20일선 위");

    var momParts = [];
    if (x.themeName) momParts.push(x.themeRank + "위 테마 '" + x.themeName + "' 편입");
    momParts.push("오늘 " + (x.changePct > 0 ? "+" : "") + round2(x.changePct) + "%");
    if (aligned) momParts.push("5·20일선 정배열");
    else if (aboveMa20) momParts.push("20일선 상회");
    else if (ma20 !== null) momParts.push("20일선 하회(추세 확인 필요)");
    if (ret5d !== null) momParts.push("5일 " + (ret5d > 0 ? "+" : "") + ret5d + "%");
    var momText = momParts.join(" · ");

    var reasonBits = [];
    if (x.per !== null && x.per > 0) reasonBits.push("PER " + round2(x.per) + "배");
    if (x.pbr !== null && x.pbr > 0) reasonBits.push("PBR " + round2(x.pbr) + "배");
    if (x.roe !== null) reasonBits.push("ROE " + round2(x.roe) + "%");
    if (x.debtRatio !== null) reasonBits.push("부채비율 " + round2(x.debtRatio) + "%");
    if (x.dividendRate !== null && x.dividendRate > 0) reasonBits.push("배당 " + round2(x.dividendRate) + "%");
    var reason = reasonBits.join(" · ") + " — " + momText;

    return {
      rank: 0,
      code: x.code,
      name: x.name,
      market: x.market,
      price: x.price,
      changePct: round2(x.changePct),
      tradingValue: x.tradingValue,
      tradingValueText: formatKrwShort(x.tradingValue),
      marketCap: x.marketCap,
      marketCapText: formatKrwShort(x.marketCap),
      per: x.per,
      pbr: x.pbr,
      roe: x.roe,
      debtRatio: x.debtRatio,
      dividendRate: x.dividendRate,
      salesGrowth: x.salesGrowth,
      opGrowth: x.opGrowth,
      operatingProfit: x.operatingProfit,
      netIncome: x.netIncome,
      themeName: x.themeName,
      themeRank: x.themeRank,
      themeChangeRate: round2(x.themeChangeRate),
      themeNames: x.themeNames || [x.themeName],
      ma5: ma5,
      ma20: ma20,
      ret5d: ret5d,
      aboveMa20: aboveMa20,
      aligned: aligned,
      tags: tags,
      momentum: momText,
      reason: reason,
      news: news,
      score: Math.max(0, Math.round(s))
    };
  });

  enriched.sort(function (a, b) { return b.score - a.score; });
  var finalItems = enriched.slice(0, limit).map(function (it, idx) {
    it.rank = idx + 1;
    return it;
  });

  var result = {
    ok: true,
    source: "naverValue",
    sourceLabel: "네이버페이 증권 테마·재무 + 네이버 종목뉴스",
    updatedAt: now.toISOString(),
    generatedAtKst: generatedAtKst,
    honestNote: "저PER·저PBR·ROE·성장·부채비율에 테마·수익률·추세·뉴스 모멘텀을 결합한 스크리닝 결과이며 투자 자문이 아닙니다.",
    criteria: {
      limit: limit,
      tierUsed: tierUsed,
      scoreMax: 135,
      scoreScale: "0~135점 (밸류·성장·모멘텀 최대 118점 + 차트·뉴스 최대 17점)",
      tiers: {
        A: "PER 0~12배 · PBR 0~1.3배 · ROE 8%↑ · 영업이익 흑자 · 매출/영업이익 성장 · 부채비율 200%↓ · 거래대금 30억↑",
        B: "PER 0~16배 · PBR 0~1.6배 · ROE 6%↑ · 부채비율 250%↓ · 거래대금 30억↑",
        C: "PER 0~25배 · PBR 0~2.5배 · ROE 3%↑ · 부채비율 350%↓ · 거래대금 30억↑"
      },
      liquidityMinTradingValue: LIQUIDITY_MIN_TRADING_VALUE,
      liquidityRule: "거래대금 30억 원 이상만 후보(급등주·가치투자·내일장 공통) — 미만·정보 없음은 제외(excludedLiquidity에 사유 기록)",
      riskLimits: buildRiskLimitsMeta_()
    },
    liquidityMinTradingValue: LIQUIDITY_MIN_TRADING_VALUE,
    excludedLiquidityCount: excludedLiquidity.length,
    excludedLiquidityUnknownCount: excludedLiquidityUnknown.length,
    excludedLiquidity: excludedLiquidity.slice(0, 30),
    excludedLiquidityUnknown: excludedLiquidityUnknown.slice(0, 30),
    items: finalItems,
    stats: {
      themesScanned: themes.length,
      poolSize: allPool.length,
      liquidityPassedCount: liquidityPassed.length,
      excludedLiquidityCount: excludedLiquidity.length,
      excludedLiquidityUnknownCount: excludedLiquidityUnknown.length,
      tierA: tierA.length,
      tierB: tierB.length,
      tierC: tierC.length,
      candidates: ranked.length,
      finalistsChecked: enriched.length
    }
  };

  try {
    var outJson = JSON.stringify(result);
    if (cache && outJson.length < 95000) cache.put(cacheKey, outJson, 600);
  } catch (e) {}
  return result;
}
/* =====================================================================
 * [v10] 구글 시트 자동 검증기 「AI 주식 검증장부」
 *   탭: 선정스냅샷 · 결과 · 벤치마크 · 성적표
 *   트리거: runDailySnapshot (평일 16:00 KST), runDailyBackfill (평일 16:10 KST)
 * ===================================================================== */

var VERIFIER_SNAPSHOT_TAB = "선정스냅샷";
var VERIFIER_RESULT_TAB = "결과";
var VERIFIER_BENCH_TAB = "벤치마크";
var VERIFIER_REPORT_TAB = "성적표";
// [v10.2] 선정스냅샷 45열 (기존 22열 순서 그대로 + 23열 추가)
var VERIFIER_SNAPSHOT_HEADERS = ["selection_date", "created_at", "rank", "code", "name", "market", "theme_name", "score", "base_score", "pre_delta", "close", "change_pct", "trading_value", "entry1", "entry2", "stop", "t1", "t2", "t3", "gap_abandon", "atr14", "data_date", "market_temp", "market_tone", "kospi_above_ma20", "kosdaq_above_ma20", "regime_penalty", "risk_penalty", "score_a", "score_b", "score_c", "score_d", "score_e", "score_f", "ma5", "ma20", "ma60", "cum5d_pct", "vol_ratio", "foreign_net", "organ_net", "entry_high", "high20", "rs", "snap_note"];
// [v10.2] 결과 28열 (기존 15열 순서 그대로 + 13열 추가) — v10.2 배포본 그대로, v10.3 하위호환 기준
var VERIFIER_RESULT_HEADERS_V2 = ["selection_date", "code", "day_no", "trade_date", "open", "high", "low", "close", "event", "fill_price", "exit_price", "ret_gross_pct", "cost_pct", "ret_net_pct", "ambiguity_flag", "market", "fill_price_1", "fill_kind", "mfe_pct", "mae_pct", "ret_t1_close", "ret_t3_close", "ret_t5_close", "ret_t10_close", "bench_ret_pct", "alpha_pct", "late_entry_day", "position_weight"];
// [v10.3] 그림자 A/B 22열 (29~50열 = AC~AX열). 앞 28열(A~AB) 이름·순서는 v10.2 와 완전히 동일
var VERIFIER_SHADOW_HEADERS = ["sh_open_event", "sh_open_entry", "sh_open_exit", "sh_open_exit_day", "sh_open_ret_net_pct", "sh_open_mfe_pct", "sh_open_mae_pct", "sh_break_event", "sh_break_fill_kind", "sh_break_entry", "sh_break_exit", "sh_break_exit_day", "sh_break_ret_net_pct", "sh_break_mfe_pct", "sh_break_mae_pct", "sh_trail_event", "sh_trail_exit", "sh_trail_exit_day", "sh_trail_ret_net_pct", "sh_trail_mfe_pct", "sh_trail_mae_pct", "sh_rule_version"];
// [v10.3] 결과 50열 = 기존 28열 + 그림자 22열 (헤더 버전 v3: v1=15열 · v2=28열 · v3=50열)
var VERIFIER_RESULT_HEADERS = VERIFIER_RESULT_HEADERS_V2.concat(VERIFIER_SHADOW_HEADERS);
var VERIFIER_SCHEMA_VERSION = "v3";

// =====================================================================
// [v10.3] 그림자 A/B 검증 상수 — 기준선(28열)·밴드 진입 로직은 무변경, 그림자 열 22개만 추가
//   설계 원안: MUSE_REVIEW_AUDIT_AND_AB_PLAN.md §2-2 · 교차 검수: KAKA_GEMINI_VERIFY_REPORT_1229.md
// =====================================================================
var SHADOW_RULES_VERSION = "v1";     // 규칙이 바뀌면 v2 로 올린다 (50열 sh_rule_version 에 기록)
var SH_GAP_LIMIT_PCT = 7;            // E-B: D+1 시가가 entry1 대비 +7% 이내면 시가 돌파 진입 허용 (기준선 +3% 갭포기와 별개)
var SH_TRAIL_PCT = 10;               // X-C: 고점(runHigh) 대비 −10% 트레일링
var SH_TARGETS = [0.2, 0.3];         // X-C: t1 20% · t2 30% 익절, 잔여 50% 는 트레일링 (최대 10거래일)
var SH_MAX_HOLD_DAYS = 10;           // X-C 최대 보유 거래일
var SH_OPEN_MAX_HOLD_DAYS = 5;       // E-A·E-B 최대 보유 거래일 (기준선과 동일)
// [보스 선택 옵션 ①] t1~t2 구간 잔량 80% 보호 — 교차 검수 제미나이 (c) 지적 반영
//   "t2" (기본값 = MUSE 설계 원안 그대로): t1 터치 시 20% 익절 + 손절선 본전 상향(be_stop). t2 터치 전까지 잔량 80%는 트레일링 없이 본전 스톱만.
//   "t1" (보스 선택 시): t1 터치 즉시 잔량에도 고점 대비 −10% 트레일링 활성 (trailLine = max(본전, runHigh×0.90) > 본전일 때만 실제 작동)
//   → 이 상수 값만 바꾸면 되고 다른 코드 수정은 필요 없다. 성적표 "그림자 옵션" 행에도 자동 표기된다.
var SH_TRAIL_ARM_STAGE = "t2";
// [보스 선택 옵션 ②] 스냅샷 close 정규장 종가 가드 — 12-28 16:02 스냅샷 5종목 중 4종목이 시간외 단일가 기준가로 기록된 결함 대응 초안
//   false(기본): v10.2 와 완전히 동일하게 동작(스위치 OFF). 16:05 재발 확인 후 보스 승인 시 true 로 바꿔 배포.
//   true: runDailySnapshot 이 종목별 정규장 종가(m.stock 일봉)를 조회해 괴리가 CLOSE_GUARD_DIFF_PCT 초과면 공식 종가로 플랜을 재계산한다.
var USE_OFFICIAL_CLOSE_GUARD = true;
var CLOSE_GUARD_DIFF_PCT = 0.05;     // 공식 종가 대비 스냅샷 기준가 괴리 허용치(%p)
var VERIFIER_BENCH_HEADERS = ["trade_date", "kospi_close", "kosdaq_close", "usd_krw"];
var VERIFIER_REPORT_HEADERS = ["항목", "값", "비고"];
var VERIFIER_DEFAULT_SHEET_ID = "1kTRLIH8p8S_aS869qsXlEjd2TevPEKqhhTvJBXJR33c";
var VERIFIER_COST_PCT = 0.23;
var VERIFIER_MAX_HOLD_DAYS = 5;

// [v10.4] 2단 파이프라인 — 16:00 후보풀 → 08:00 최종선정
var VERIFIER_POOL_TAB = "후보풀_16시";
var VERIFIER_MORNING_TAB = "최종선정_08시";
var VERIFIER_RESULT2_TAB = "결과_2단";
var VERIFIER_REPORT2_TAB = "성적표_2단";
var VERIFIER_POOL_MAX = 15;
var VERIFIER_POOL_EXTRA_HEADERS = ["pool_tier", "pool_rank", "is_breakout20", "rr_t1_raw", "us_sector_tag"];
var VERIFIER_POOL_HEADERS = VERIFIER_SNAPSHOT_HEADERS.concat(VERIFIER_POOL_EXTRA_HEADERS); // 50열
var VERIFIER_MORNING_HEADERS = ["target_date", "selection_date", "created_at", "morning_rank", "code", "name", "market", "theme_name", "pool_tier", "base_score_16", "us_nq_pct", "us_spx_pct", "us_sox_pct", "us_futures_pct", "fx_usdkrw_pct", "us_delta", "sector_delta", "news_delta", "morning_score", "entry1", "entry2", "stop", "t1", "t2", "t3", "gap_abandon", "atr14", "pick_stage", "morning_note", "schema_version"]; // 30열
var MORNING_PICK_STAGE = "morning_v2";
var MORNING_SCHEMA_VERSION = "m_v1";
var MORNING_TOP_N = 5;
var US_SECTOR_TAGS = [
  { tag: "semi", re: /반도체|HBM|메모리|파운드리|웨이퍼|D램|낸드|CXL|파워반도체|SiC/i, etf: "SMH" },
  { tag: "battery", re: /2차전지|배터리|전기차|리튬|양극|음극|분리막|전고체/i, etf: "LIT" },
  { tag: "bio", re: /바이오|제약|임상|의료|헬스|신약|줄기세포|항암/i, etf: "XBI" },
  { tag: "solar", re: /태양광|신재생|풍력|수소|연료전지|원전|전력|전선|변압기|ESS/i, etf: "TAN" },
  { tag: "ai", re: /인공지능|AI|로봇|클라우드|빅데이터|소프트웨어|플랫폼/i, etf: "NVDA" }
];
function getUsSectorTag_(themeName, stockName) {
  var s = String(themeName || "") + " " + String(stockName || "");
  for (var i = 0; i < US_SECTOR_TAGS.length; i++) {
    if (US_SECTOR_TAGS[i].re.test(s)) return US_SECTOR_TAGS[i].tag;
  }
  return "none";
}

function kstDateStr_(d) {
  return Utilities.formatDate(d || new Date(), "Asia/Seoul", "yyyy-MM-dd");
}

function kstDateTimeStr_(d) {
  return Utilities.formatDate(d || new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss");
}

function getVerifierSpreadsheet_() {
  var props = PropertiesService.getScriptProperties();
  var savedId = String(props.getProperty(ALERT_PROP_KEY) || "").trim();
  var ss = null;
  var ids = [];
  if (savedId) ids.push(savedId);
  if (ids.indexOf(VERIFIER_DEFAULT_SHEET_ID) < 0) ids.push(VERIFIER_DEFAULT_SHEET_ID);
  for (var i = 0; i < ids.length; i++) {
    try {
      ss = SpreadsheetApp.openById(ids[i]);
      if (ss) break;
    } catch (e) {
      ss = null;
    }
  }
  if (!ss) {
    ss = SpreadsheetApp.create("AI 주식 검증장부");
    props.setProperty(ALERT_PROP_KEY, ss.getId());
  }
  return ss;
}

function ensureVerifierTab_(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  // [v10.2] 헤더 전체(길이와 각 셀) 비교 — 다르면 헤더 행만 다시 씀 (기존 데이터 행 유지)
  var needHeader = true;
  var lastCol = 0;
  if (sheet.getLastRow() > 0) {
    lastCol = sheet.getLastColumn ? sheet.getLastColumn() : 0;
    var width = Math.max(headers.length, lastCol);
    var first = sheet.getRange(1, 1, 1, width).getValues()[0];
    needHeader = false;
    for (var hi = 0; hi < width; hi++) {
      var curVal = first[hi];
      var cur = String(curVal === undefined || curVal === null ? "" : curVal).trim();
      var want = hi < headers.length ? String(headers[hi]) : "";
      if (cur !== want) { needHeader = true; break; }
    }
  }
  if (needHeader) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    if (lastCol > headers.length) {
      try { sheet.getRange(1, headers.length + 1, 1, lastCol - headers.length).clearContent(); } catch (e) {}
    }
  }
  sheet.setFrozenRows(1);
  try {
    sheet.getRange(1, 1, 1, headers.length).setFontWeight("bold").setBackground("#e2e8f0");
  } catch (e) {}
  return sheet;
}

/**
 * [v10.3] 결과 탭 스키마 마이그레이션: 15열(v10.1) / 28열(v10.2) → 50열(v10.3)
 *   - ensureVerifierTab_ 는 1행(헤더)만 다시 쓰고 데이터 행은 절대 건드리지 않는다(기존 값 유실 0건 보장).
 *   - 이 함수는 확장 전 헤더 형태를 판별해 기록만 남긴다. 데이터 행 수정·삭제·이동 없음.
 *   - 반환: { from: 15|28|50|그 외 열수, to: 50, dataRows: n, headerRewritten: bool }
 */
function migrateVerifierResultSheetV3_(ss) {
  var sheet = ss.getSheetByName(VERIFIER_RESULT_TAB);
  if (!sheet) sheet = ss.insertSheet(VERIFIER_RESULT_TAB);
  var from = 0;
  var lastRow = sheet.getLastRow();
  var lastCol = (lastRow > 0 && sheet.getLastColumn) ? sheet.getLastColumn() : 0;
  if (lastCol > 0) {
    var hdr = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (v) { return String(v === undefined || v === null ? "" : v).trim(); });
    if (hdr.length && hdr[0] === "selection_date") {
      if (hdr.length >= VERIFIER_RESULT_HEADERS.length && hdr[VERIFIER_RESULT_HEADERS.length - 1] === "sh_rule_version") from = VERIFIER_RESULT_HEADERS.length;
      else if (hdr.length >= 28 && hdr[27] === "position_weight") from = 28;
      else if (hdr.length >= 15 && hdr[14] === "ambiguity_flag") from = 15;
      else from = hdr.length;
    }
  }
  var needRewrite = from !== VERIFIER_RESULT_HEADERS.length;
  ensureVerifierTab_(ss, VERIFIER_RESULT_TAB, VERIFIER_RESULT_HEADERS);
  return { from: from, to: VERIFIER_RESULT_HEADERS.length, dataRows: Math.max(0, lastRow - 1), headerRewritten: needRewrite };
}

/**
 * 검증기 4개 탭 생성(1회 실행)
 */
function initVerifierSheets() {
  var ss = getVerifierSpreadsheet_();
  ensureVerifierTab_(ss, VERIFIER_SNAPSHOT_TAB, VERIFIER_SNAPSHOT_HEADERS);
  ensureVerifierTab_(ss, VERIFIER_RESULT_TAB, VERIFIER_RESULT_HEADERS);
  ensureVerifierTab_(ss, VERIFIER_BENCH_TAB, VERIFIER_BENCH_HEADERS);
  ensureVerifierTab_(ss, VERIFIER_REPORT_TAB, VERIFIER_REPORT_HEADERS);
  ensureVerifierTab_(ss, VERIFIER_POOL_TAB, VERIFIER_POOL_HEADERS);
  ensureVerifierTab_(ss, VERIFIER_MORNING_TAB, VERIFIER_MORNING_HEADERS);
  ensureVerifierTab_(ss, VERIFIER_RESULT2_TAB, VERIFIER_RESULT_HEADERS);
  ensureVerifierTab_(ss, VERIFIER_REPORT2_TAB, VERIFIER_REPORT_HEADERS);
  var names = [VERIFIER_SNAPSHOT_TAB, VERIFIER_RESULT_TAB, VERIFIER_BENCH_TAB, VERIFIER_REPORT_TAB, VERIFIER_POOL_TAB, VERIFIER_MORNING_TAB, VERIFIER_RESULT2_TAB, VERIFIER_REPORT2_TAB];
  return { ok: true, spreadsheetId: ss.getId(), tabs: names };
}

function deleteRowsByFirstColumn_(sheet, dateStr) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return 0;
  var col = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  var target = String(dateStr || "").slice(0, 10);
  var toDelete = [];
  for (var i = 0; i < col.length; i++) {
    var v = col[i][0];
    var s = (v instanceof Date) ? Utilities.formatDate(v, "Asia/Seoul", "yyyy-MM-dd") : String(v || "").slice(0, 10);
    if (s === target) toDelete.push(i + 2);
  }
  for (var j = toDelete.length - 1; j >= 0; j--) {
    sheet.deleteRow(toDelete[j]);
  }
  return toDelete.length;
}

function readSheetObjects_(sheet, headers) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var r = values[i];
    if (!r || String(r[0] || "").trim() === "" && String(r[1] || "").trim() === "") continue;
    var o = {};
    for (var j = 0; j < headers.length; j++) o[headers[j]] = r[j];
    out.push(o);
  }
  return out;
}

function toIsoDateCell_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, "Asia/Seoul", "yyyy-MM-dd");
  return String(v || "").slice(0, 10);
}

/**
 * [v10.3] 정규장 공식 종가 조회 (스냅샷 close 가드용 — 백필과 같은 m.stock.naver.com 일봉)
 *   반환: { close, prevClose } 또는 null
 */
function fetchOfficialClosePair_(code, ymd) {
  try {
    var rows = fetchPriceHistoryDaily(normalizeKrxCode_(code), 10);
    if (!Array.isArray(rows)) return null;
    var target = String(ymd || "").slice(0, 10);
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i].date || "").slice(0, 10) === target && Number(rows[i].close) > 0) {
        var prev = (i > 0 && Number(rows[i - 1].close) > 0) ? Number(rows[i - 1].close) : null;
        return { close: Number(rows[i].close), prevClose: prev };
      }
    }
  } catch (e) {}
  return null;
}

/**
 * [v10.3] 스냅샷 기준가 공식 종가 가드 (기본 OFF: USE_OFFICIAL_CLOSE_GUARD=false)
 *   16:00 스냅샷이 시간외 단일가/캐시 가격을 기준가로 잡는 문제(12-28 스냅샷 5종목 중 4종목 불일치)를 막기 위한 초안.
 *   OFF: data.items 를 그대로 돌려준다(v10.2 와 완전히 동일 동작).
 *   ON : 종목별 dataDate 정규장 종가를 조회해 스냅샷 기준가와의 괴리가 CLOSE_GUARD_DIFF_PCT(%p) 를 초과하면
 *        공식 종가로 computeTomorrowPlan_ + applyResistanceAndRRFilter_ 를 다시 계산해 기준가·플랜·등락률을 교체하고
 *        snap_note 에 기록한다. 괴리가 허용치 이내거나 공식 종가 조회 실패면 원값 유지.
 *   반환: 새 items 배열(원본 data.items 는 변경하지 않음)
 */
function applyOfficialCloseGuardToItems_(items, dataDate) {
  if (!USE_OFFICIAL_CLOSE_GUARD) return items;
  var outDate = toIsoDateCell_(dataDate);
  return (items || []).map(function (it) {
    var copy = Object.assign({}, it);
    var snapPrice = Number(it.price) || 0;
    var code = String(it.code || "").trim();
    if (!(snapPrice > 0) || !code) return copy;
    var off = fetchOfficialClosePair_(code, outDate);
    if (!off || !(off.close > 0)) {
      copy.snapNote = "close_guard: 공식 종가 조회 실패 — 스냅샷 원값 유지";
      return copy;
    }
    var diffPct = round2((snapPrice / off.close - 1) * 100);
    if (Math.abs(diffPct) <= CLOSE_GUARD_DIFF_PCT) return copy;
    var pd = it.priceData || {};
    var newPlan = computeTomorrowPlan_({ price: off.close, high: pd.high, low: pd.low }, Number(it.plan && it.plan.atr14) || 0, pd.ma5);
    if (newPlan) {
      var flt = applyResistanceAndRRFilter_(newPlan, pd.high20);
      newPlan = applyEntryStyle_(newPlan, pd.high20, pd.closeStrengthPct);
      copy.plan = newPlan;
      copy.snapNote = "close_guard: 공식 정규장 종가 기준 재계산 (스냅샷 " + snapPrice + " → " + off.close + ", " + (diffPct >= 0 ? "+" : "") + diffPct + "%)";
      if (flt && flt.ok === false) copy.snapNote += " · 재계산 후 필터: " + flt.reason;
    } else {
      copy.snapNote = "close_guard: 공식 종가 조회됨(" + off.close + ") — 플랜 재계산 불가, 원값 유지";
    }
    copy.price = off.close;
    if (off.prevClose > 0) copy.changePct = round2((off.close / off.prevClose - 1) * 100);
    return copy;
  });
}

/**
 * [트리거] 평일 16:00 KST — 오늘 종가 기준 TOP 5를 선정스냅샷에 멱등 기록
 */
function runDailySnapshot() {
  var now = new Date();
  var todayKst = kstDateStr_(now);
  // [v10.2] 15:59 장중(OPEN) 캐시를 16:00 스냅샷이 재사용하지 않도록 nocache 읽기 스킵
  var data = handleTomorrow({ limit: 5, nocache: 1, includePool: 1 });
  if (!data || !data.ok || !Array.isArray(data.items)) {
    return { ok: false, error: "handleTomorrow failed: " + (data && data.error ? data.error : "unknown") };
  }
  if (!data.dataDate || data.dataDate !== todayKst) {
    return { ok: true, skipped: true, reason: "휴장일·개장 전(오늘 " + todayKst + " ≠ 기준일 " + data.dataDate + ") — 스냅샷 생략", dataDate: data.dataDate };
  }
  if (data.partial === true) {
    return { ok: false, skipped: true, partial: true, reason: "partial 결과 — 기존 스냅샷 보호 및 재시도 대기", dataDate: data.dataDate };
  }
  var ss = getVerifierSpreadsheet_();
  var sh = ensureVerifierTab_(ss, VERIFIER_SNAPSHOT_TAB, VERIFIER_SNAPSHOT_HEADERS);
  var ts = kstDateTimeStr_(now);
  var mk = data.market || {};
  var kTr = (mk.kospi && mk.kospi.trend) ? mk.kospi.trend : null;
  var qTr = (mk.kosdaq && mk.kosdaq.trend) ? mk.kosdaq.trend : null;
  // [v10.3] 정규장 종가 가드 — USE_OFFICIAL_CLOSE_GUARD=false(기본)면 data.items 그대로(동작 변화 0)
  var snapItems = applyOfficialCloseGuardToItems_(data.items, data.dataDate);
  function snapRowOf_(it) {
    var plan = it.plan || {};
    var sc = it.scores || {};
    var pd = it.priceData || {};
    var sd = it.supplyData || {};
    // [v10.3] entryHigh 폴백도 호가단위 up 반올림으로 일관화(계획이 있으면 plan.entryHigh 그대로)
    var entryHigh = plan.entryHigh || (plan.entry1 ? roundToTickKrx_(plan.entry1 * (1 + TOMORROW_PLAN.entryBandPct / 100), "up") : "");
    function scoreOf(k) { return (sc[k] && sc[k].score !== undefined) ? sc[k].score : ""; }
    function numOrEmpty(v) { return (v === null || v === undefined || v === "") ? "" : v; }
    return [
      "'" + data.dataDate, ts, it.rank, it.code, it.name, it.market,
      (it.theme && it.theme.name) ? it.theme.name : "",
      it.score, it.baseScore, it.preMarketDelta, it.price, it.changePct, it.tradingValue,
      plan.entry1, plan.entry2, plan.stop, plan.t1, plan.t2, plan.t3, plan.gapAbandon, plan.atr14,
      "'" + data.dataDate,
      numOrEmpty(mk.temperature), numOrEmpty(mk.tone),
      (kTr && typeof kTr.aboveMa20 === "boolean") ? kTr.aboveMa20 : "",
      (qTr && typeof qTr.aboveMa20 === "boolean") ? qTr.aboveMa20 : "",
      numOrEmpty(it.regimePenalty), numOrEmpty(it.riskPenalty),
      scoreOf("intraday"), scoreOf("theme"), scoreOf("supply"), scoreOf("chart"), scoreOf("newsDisclosure"), scoreOf("company"),
      numOrEmpty(pd.ma5), numOrEmpty(pd.ma20), numOrEmpty(pd.ma60), numOrEmpty(pd.cum5dPct), numOrEmpty(pd.volumeRatio),
      numOrEmpty(sd.foreignNet), numOrEmpty(sd.organNet),
      entryHigh, numOrEmpty(pd.high20),
      (it.risks || []).join("; "),
      (it.snapNote ? String(it.snapNote) : "") + (data.partial ? (it.snapNote ? "; partial" : "partial") : "")
    ];
  }
  var rows = snapItems.map(snapRowOf_);
  deleteRowsByFirstColumn_(sh, data.dataDate);
  if (rows.length) {
    sh.getRange(sh.getLastRow() + 1, 1, rows.length, VERIFIER_SNAPSHOT_HEADERS.length).setValues(rows);
  }
  var poolSh = ensureVerifierTab_(ss, VERIFIER_POOL_TAB, VERIFIER_POOL_HEADERS);
  var poolData = applyOfficialCloseGuardToItems_(data.pool || [], data.dataDate);
  var poolRows = poolData.map(function (it) {
    var base = snapRowOf_(it);
    base[2] = it.rank || it.poolRank || base[2];
    return base.concat([
      it.poolTier || "main_v10_3",
      (it.poolRank !== undefined && it.poolRank !== null) ? it.poolRank : "",
      it.isBreakout20 === true,
      (it.rrT1Raw !== null && it.rrT1Raw !== undefined) ? it.rrT1Raw : ((it.plan && typeof it.plan.rrT1Net === "number") ? it.plan.rrT1Net : ""),
      it.usSectorTag || getUsSectorTag_((it.theme && it.theme.name) ? it.theme.name : "", it.name || "")
    ]);
  });
  deleteRowsByFirstColumn_(poolSh, data.dataDate);
  if (poolRows.length) {
    poolSh.getRange(poolSh.getLastRow() + 1, 1, poolRows.length, VERIFIER_POOL_HEADERS.length).setValues(poolRows);
  }
  return { ok: true, selectionDate: data.dataDate, saved: rows.length, poolSaved: poolRows.length, dataDate: data.dataDate, todayKst: todayKst };
}

function runMorningFinalPick(opts) {
  var now = (opts && opts.now instanceof Date && !isNaN(opts.now.getTime())) ? opts.now : new Date();
  var tz = "Asia/Seoul";
  var todayKst = Utilities.formatDate(now, tz, "yyyy-MM-dd");
  var ts = Utilities.formatDate(now, tz, "yyyy-MM-dd HH:mm:ss");
  var dow = Number(Utilities.formatDate(now, tz, "u"));
  if (dow < 2 || dow > 6) {
    return { ok: true, skipped: true, reason: "화~토 08:00 전용(오늘 요일 " + dow + ")" };
  }
  var isSaturday = (dow === 6);
  var targetDate = isSaturday ? addDaysYmd_(todayKst, 2) : todayKst;
  if (!isSaturday) {
    var krx = fetchTodayMarketStatus_();
    var tinfo = (krx && krx.today) ? krx.today : null;
    if (tinfo && tinfo.isTradingDay === false) {
      return { ok: true, skipped: true, reason: "KRX 휴장일" };
    }
  }
  var ss = getVerifierSpreadsheet_();
  var poolSheet = ensureVerifierTab_(ss, VERIFIER_POOL_TAB, VERIFIER_POOL_HEADERS);
  var poolRows = readSheetObjects_(poolSheet, VERIFIER_POOL_HEADERS);
  var prevDates = {};
  poolRows.forEach(function (r) {
    var d = toIsoDateCell_(r.selection_date);
    if (d && d < todayKst) prevDates[d] = true;
  });
  var sortedDates = Object.keys(prevDates).sort();
  if (!sortedDates.length) {
    return { ok: true, skipped: true, reason: "후보풀 없음" };
  }
  var poolDate = sortedDates[sortedDates.length - 1];
  var candidates = poolRows.filter(function (r) {
    return toIsoDateCell_(r.selection_date) === poolDate && String(r.code || "").trim() !== "";
  });
  if (!candidates.length) {
    return { ok: true, skipped: true, reason: "후보풀 없음" };
  }

  var batch = [
    { key: "ixic", url: "https://polling.finance.naver.com/api/realtime/worldstock/index/.IXIC" },
    { key: "inx", url: "https://polling.finance.naver.com/api/realtime/worldstock/index/.INX" },
    { key: "sox", url: "https://polling.finance.naver.com/api/realtime/worldstock/index/.SOX" },
    { key: "nqf", url: "https://polling.finance.naver.com/api/realtime/worldstock/index/NQ=F" },
    { key: "fx", url: "https://m.stock.naver.com/front-api/marketIndex/prices?category=exchange&reutersCode=FX_USDKRW" },
    { key: "yahoo_nqf", url: "https://query1.finance.yahoo.com/v8/finance/chart/NQ=F?interval=1d&range=2d" },
    { key: "etf_SMH", url: "https://query1.finance.yahoo.com/v8/finance/chart/SMH?interval=1d&range=2d" },
    { key: "etf_TAN", url: "https://query1.finance.yahoo.com/v8/finance/chart/TAN?interval=1d&range=2d" },
    { key: "etf_XBI", url: "https://query1.finance.yahoo.com/v8/finance/chart/XBI?interval=1d&range=2d" },
    { key: "etf_LIT", url: "https://query1.finance.yahoo.com/v8/finance/chart/LIT?interval=1d&range=2d" },
    { key: "etf_NVDA", url: "https://query1.finance.yahoo.com/v8/finance/chart/NVDA?interval=1d&range=2d" }
  ];
  candidates.forEach(function (r) {
    var code = String(r.code || "").trim();
    batch.push({ key: "news_" + code, url: "https://m.stock.naver.com/api/news/stock/" + encodeURIComponent(code) + "?page=1&pageSize=5" });
  });
  var usRes = fetchJsonBatch_(batch, 20);

  function parseNaverIndex_(res) {
    var d0 = res && Array.isArray(res.datas) && res.datas[0];
    if (!d0) return { pct: null, tradedAt: "" };
    var rawPct = (d0.fluctuationsRatioRaw !== undefined && d0.fluctuationsRatioRaw !== null && d0.fluctuationsRatioRaw !== "") ? d0.fluctuationsRatioRaw : d0.fluctuationsRatio;
    var pct = toNullableNumber(rawPct);
    var tradedAt = String(d0.localTradedAt || d0.tradedAt || "");
    return { pct: pct !== null ? round2(pct) : null, tradedAt: tradedAt };
  }
  function parseYahooPct_(yData) {
    var yRes = (yData && yData.chart && Array.isArray(yData.chart.result)) ? yData.chart.result[0] : null;
    if (!yRes) return null;
    var yMeta = yRes.meta || {};
    var yPrice = toNumber(yMeta.regularMarketPrice, 0);
    var yPrev = toNumber(yMeta.previousClose, 0) || toNumber(yMeta.chartPreviousClose, 0);
    if (!(yPrice > 0 && yPrev > 0)) {
      var yQuote = (yRes.indicators && Array.isArray(yRes.indicators.quote)) ? yRes.indicators.quote[0] : null;
      var yCloses = (yQuote && Array.isArray(yQuote.close)) ? yQuote.close : [];
      var yValid = yCloses.filter(function (v) { return typeof v === "number" && v > 0; });
      if (yValid.length >= 2) {
        if (!(yPrice > 0)) yPrice = yValid[yValid.length - 1];
        yPrev = yValid[yValid.length - 2];
      }
    }
    if (yPrice > 0 && yPrev > 0) return round2(((yPrice - yPrev) / yPrev) * 100);
    return null;
  }

  var ixicInfo = parseNaverIndex_(usRes.ixic);
  var inxInfo = parseNaverIndex_(usRes.inx);
  var soxInfo = parseNaverIndex_(usRes.sox);
  var nqfInfo = parseNaverIndex_(usRes.nqf);
  var usNqPct = ixicInfo.pct;
  var usSpxPct = inxInfo.pct;
  var usSoxPct = soxInfo.pct;
  var usFuturesPct = (nqfInfo.pct !== null) ? nqfInfo.pct : parseYahooPct_(usRes.yahoo_nqf);

  var fxData = usRes.fx;
  var fx0 = Array.isArray(fxData) ? fxData[0] : (fxData && Array.isArray(fxData.result) ? fxData.result[0] : null);
  var fxPct = fx0 ? toNullableNumber(fx0.fluctuationsRatio) : null;
  if (fxPct !== null) fxPct = round2(fxPct);

  var etfPctMap = {
    semi: parseYahooPct_(usRes.etf_SMH),
    solar: parseYahooPct_(usRes.etf_TAN),
    bio: parseYahooPct_(usRes.etf_XBI),
    battery: parseYahooPct_(usRes.etf_LIT),
    ai: parseYahooPct_(usRes.etf_NVDA)
  };
  var etfNameMap = { semi: "SMH", solar: "TAN", bio: "XBI", battery: "LIT", ai: "NVDA" };

  var usFresh = false;
  if (ixicInfo.tradedAt) {
    var usMs = Date.parse(ixicInfo.tradedAt);
    if (!isNaN(usMs)) {
      var usKstDate = Utilities.formatDate(new Date(usMs), tz, "yyyy-MM-dd");
      usFresh = (usKstDate === todayKst);
    }
  }

  var usDelta = 0;
  if (usFresh) {
    var uSum = 0;
    var primary = (usFuturesPct !== null) ? usFuturesPct : usNqPct;
    if (primary !== null) {
      if (primary >= 1.5) uSum += 4;
      else if (primary >= 0.5) uSum += 2;
      else if (primary <= -1.5) uSum -= 4;
      else if (primary <= -0.5) uSum -= 2;
    }
    if (usSoxPct !== null) {
      if (usSoxPct >= 2.0) uSum += 1;
      else if (usSoxPct <= -2.0) uSum -= 1;
    }
    if (fxPct !== null) {
      if (fxPct <= -0.5) uSum += 1;
      else if (fxPct >= 0.5) uSum -= 1;
    }
    usDelta = Math.round(clampNum(uSum, -5, 5));
  }

  var cutoffMs = Date.parse(poolDate + "T16:00:00+09:00");
  var newsPosReM = /수주|계약|공급|실적|흑자|턴어라운드|상향|신제품|출시|진출|수혜|확대|인수|합병|증설|수요|특허|대규모/;
  var newsNegReM = /유상증자|전환사채|횡령|배임|적자|소송|조사|압수|하향|경고|불성실/;

  var scored = candidates.map(function (r) {
    var code = String(r.code || "").trim();
    var name = String(r.name || "").trim();
    var tag = String(r.us_sector_tag || "").trim() || getUsSectorTag_(r.theme_name || "", name);
    var sectorDelta = 0;
    var etfPct = null;
    if (usFresh && tag && tag !== "none" && Object.prototype.hasOwnProperty.call(etfPctMap, tag)) {
      etfPct = etfPctMap[tag];
      if (etfPct !== null) {
        if (etfPct >= 2.0) sectorDelta = 3;
        else if (etfPct >= 1.0) sectorDelta = 1;
        else if (etfPct <= -2.0) sectorDelta = -3;
      }
    }

    var newsDelta = 0;
    var newsNote = "";
    var groups = usRes["news_" + code];
    if (Array.isArray(groups)) {
      var hasPos = false;
      var hasNeg = false;
      groups.forEach(function (g) {
        var items = (g && Array.isArray(g.items)) ? g.items : [];
        items.forEach(function (it) {
          var dtStr = String((it && it.datetime) || "").trim();
          var m = dtStr.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
          if (!m) return;
          var dtMs = Date.parse(m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":00+09:00");
          if (isNaN(dtMs) || isNaN(cutoffMs) || dtMs < cutoffMs) return;
          var title = decodeHtmlEntities((it && (it.titleFull || it.title)) || "");
          if (!title) return;
          if (title.indexOf(name) < 0 && title.indexOf(code) < 0) return;
          if (newsNegReM.test(title)) hasNeg = true;
          else if (newsPosReM.test(title)) hasPos = true;
        });
      });
      if (hasNeg) {
        newsDelta = -5;
        newsNote = "야간뉴스 악재 → news -5";
      } else if (hasPos) {
        newsDelta = 3;
        newsNote = "야간뉴스 호재 → news +3";
      }
    }

    var baseScore = Number(r.score) || 0;
    var morningScore = round2(baseScore + usDelta + sectorDelta + newsDelta);
    var noteParts = [];
    if (!usFresh) {
      noteParts.push("US 휴장/미갱신(가감점 0)");
    } else {
      var uDesc = [];
      if (usFuturesPct !== null) uDesc.push("NQ선물 " + (usFuturesPct >= 0 ? "+" : "") + usFuturesPct + "%");
      if (usNqPct !== null) uDesc.push("나스닥 " + (usNqPct >= 0 ? "+" : "") + usNqPct + "%");
      noteParts.push("US " + (uDesc.length ? uDesc.join("·") : "중립") + " → us " + (usDelta >= 0 ? "+" : "") + usDelta);
      if (sectorDelta !== 0 && etfNameMap[tag] && etfPct !== null) {
        noteParts.push(etfNameMap[tag] + " " + (etfPct >= 0 ? "+" : "") + etfPct + "% → sector " + (sectorDelta >= 0 ? "+" : "") + sectorDelta);
      }
    }
    if (newsNote) noteParts.push(newsNote);
    var note = noteParts.join("; ");
    if (isSaturday) note += " | 토요일 08:00 → 월요일장 참고";

    return {
      row: r,
      code: code,
      name: name,
      baseScore: baseScore,
      sectorDelta: sectorDelta,
      newsDelta: newsDelta,
      morningScore: morningScore,
      tradingValue: Number(r.trading_value) || 0,
      note: note
    };
  });

  scored.sort(function (a, b) {
    if (b.morningScore !== a.morningScore) return b.morningScore - a.morningScore;
    return b.tradingValue - a.tradingValue;
  });

  var topRows = scored.slice(0, MORNING_TOP_N);
  function numOrBlank_(v) { return (v === null || v === undefined || v === "") ? "" : v; }
  function posNumOrBlank_(v) { var n = Number(v); return n > 0 ? n : ""; }

  var outRows = topRows.map(function (x, idx) {
    var r = x.row;
    return [
      "'" + targetDate,
      "'" + poolDate,
      ts,
      idx + 1,
      x.code,
      x.name,
      String(r.market || ""),
      String(r.theme_name || ""),
      String(r.pool_tier || ""),
      x.baseScore,
      numOrBlank_(usNqPct),
      numOrBlank_(usSpxPct),
      numOrBlank_(usSoxPct),
      numOrBlank_(usFuturesPct),
      numOrBlank_(fxPct),
      usDelta,
      x.sectorDelta,
      x.newsDelta,
      x.morningScore,
      posNumOrBlank_(r.entry1),
      posNumOrBlank_(r.entry2),
      posNumOrBlank_(r.stop),
      posNumOrBlank_(r.t1),
      posNumOrBlank_(r.t2),
      posNumOrBlank_(r.t3),
      posNumOrBlank_(r.gap_abandon),
      posNumOrBlank_(r.atr14),
      MORNING_PICK_STAGE,
      x.note,
      MORNING_SCHEMA_VERSION
    ];
  });

  var morningSheet = ensureVerifierTab_(ss, VERIFIER_MORNING_TAB, VERIFIER_MORNING_HEADERS);
  deleteRowsByFirstColumn_(morningSheet, targetDate);
  if (outRows.length) {
    morningSheet.getRange(morningSheet.getLastRow() + 1, 1, outRows.length, VERIFIER_MORNING_HEADERS.length).setValues(outRows);
  }
  return {
    ok: true,
    targetDate: targetDate,
    selectionDate: poolDate,
    picks: outRows.length,
    saturdayReference: isSaturday,
    usFresh: usFresh,
    usDelta: usDelta,
    top: topRows.map(function (x) { return x.code; })
  };
}

function fetchSiseJsonDaily_(symbol, startYmd, endYmd) {
  var out = {};
  try {
    var pf = consumeTomorrowPrefetch_("sise_" + symbol);
    var text;
    if (pf.hit && typeof pf.value === "string") {
      text = pf.value;
    } else {
      var url = "https://api.finance.naver.com/siseJson.naver?symbol=" + encodeURIComponent(symbol) +
        "&requestType=1&startTime=" + startYmd + "&endTime=" + endYmd + "&timeframe=day";
      var res = UrlFetchApp.fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, muteHttpExceptions: true, followRedirects: true });
      text = res.getContentText();
    }
    var re = /\["(\d{8})"\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)/g;
    var m;
    while ((m = re.exec(text)) !== null) {
      var d = m[1].slice(0, 4) + "-" + m[1].slice(4, 6) + "-" + m[1].slice(6, 8);
      out[d] = { open: Number(m[2]), high: Number(m[3]), low: Number(m[4]), close: Number(m[5]) };
    }
  } catch (e) {}
  return out;
}

function fetchUsdKrwDaily_() {
  var out = {};
  try {
    var data = fetchJson("https://m.stock.naver.com/front-api/marketIndex/prices?category=exchange&reutersCode=FX_USDKRW");
    var arr = (data && Array.isArray(data.result)) ? data.result : [];
    arr.forEach(function (x) {
      var d = String(x.localTradedAt || "").slice(0, 10);
      if (d) out[d] = toNullableNumber(x.closePrice);
    });
  } catch (e) {}
  return out;
}

function addDaysYmd_(ymd, delta) {
  var p = String(ymd).split("-");
  var t = Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])) + delta * 86400000;
  var d = new Date(t);
  var mm = ("0" + (d.getUTCMonth() + 1)).slice(-2);
  var dd = ("0" + d.getUTCDate()).slice(-2);
  return d.getUTCFullYear() + "-" + mm + "-" + dd;
}

/**
 * [v10.2] 검증기 체결 시뮬레이션
 *  - 밴드 진입: entry1~entryHigh, p1 = open<=entryHigh ? max(open, entry1) : entryHigh
 *  - w1 = 0.5 고정, w2 = fill2 ? 0.5 : 0 (position_weight = w1 + w2)
 *  - 목표 40/40/20 · 1차 후 stop = max(stop, avgEntry) · 본전 스톱은 event "be_stop"
 *  - 비용 0.23% 차감, MFE/MAE, T+1/3/5/10 고정기간 종가수익률, 시장별 벤치마크·알파, 후터치(late_entry_day)
 *  - benchMaps = { kospi: {date:{close}}, kosdaq: {date:{close}} } (없으면 벤치/알파 공백)
 */
function simulateVerifierTrade_(snap, histAsc, benchMaps) {
  var selDate = toIsoDateCell_(snap.selection_date);
  var entry1 = Number(snap.entry1) || 0;
  var entry2 = Number(snap.entry2) || 0;
  var stop0 = Number(snap.stop) || 0;
  var t1 = Number(snap.t1) || 0, t2 = Number(snap.t2) || 0, t3 = Number(snap.t3) || 0;
  // [v10.3] entry_high 폴백 일관화 — 22열(v10.1) 스냅샷처럼 entry_high 가 없으면 v10.2 공식 computeTomorrowPlan_ 과 같은
  //         KRX 호가단위 up 반올림(roundToTickKrx_(entry1 × 1.01, "up"))으로 계산한다(기존 Math.round 폴백은 호가 배수가 아니었음).
  //         폴백 사용 여부는 반환값 entry_high_fallback 과 sh_rule_version "v1;legacy_22col_fallback" 으로 분리 집계된다.
  var entryHiMissing = !(Number(snap.entry_high) > 0);
  var gapAbandon = Number(snap.gap_abandon) || roundToTickKrx_(entry1 * (1 + TOMORROW_PLAN.gapAbandonPct / 100), "nearest");
  var entryHi = Number(snap.entry_high) || roundToTickKrx_(entry1 * (1 + TOMORROW_PLAN.entryBandPct / 100), "up");
  var code = String(snap.code || "");
  var market = String(snap.market || "").trim().toUpperCase();
  var idxMap = null;
  if (benchMaps) idxMap = /KOSDAQ/i.test(market) ? benchMaps.kosdaq : benchMaps.kospi;

  var allDays = (histAsc || []).filter(function (r) { return r.date > selDate; });
  var days5 = allDays.slice(0, VERIFIER_MAX_HOLD_DAYS);   // 청산 추적 5거래일
  var days10 = allDays.slice(0, 10);                      // 고정기간 T+1/3/5/10 (신호 자체 성과)

  function fixedCloseRet(N) {
    var idx = days10[N - 1];
    if (idx && Number(idx.close) > 0 && entry1 > 0) return round2((Number(idx.close) / entry1 - 1) * 100);
    return "";
  }
  var fixedRets = {
    ret_t1_close: fixedCloseRet(1),
    ret_t3_close: fixedCloseRet(3),
    ret_t5_close: fixedCloseRet(5),
    ret_t10_close: fixedCloseRet(10)
  };

  function baseRow(extra) {
    var r = {
      selection_date: selDate, code: code, market: market,
      day_no: "", trade_date: "", open: "", high: "", low: "", close: "",
      event: "", fill_price: "", fill_price_1: "", fill_kind: "", exit_price: "",
      ret_gross_pct: "", cost_pct: VERIFIER_COST_PCT, ret_net_pct: "", ambiguity_flag: "",
      mfe_pct: "", mae_pct: "",
      ret_t1_close: fixedRets.ret_t1_close, ret_t3_close: fixedRets.ret_t3_close,
      ret_t5_close: fixedRets.ret_t5_close, ret_t10_close: fixedRets.ret_t10_close,
      bench_ret_pct: "", alpha_pct: "", late_entry_day: "", position_weight: "",
      entry_high_fallback: entryHiMissing
    };
    Object.keys(extra || {}).forEach(function (k) { r[k] = extra[k]; });
    return r;
  }

  if (!days5.length) {
    return baseRow({ event: "pending" });
  }
  var d0 = days5[0];
  var day1 = { day_no: 1, trade_date: d0.date, open: d0.open, high: d0.high, low: d0.low, close: d0.close };

  // 후터치: fill1 없을 때 days5[1..4] 중 처음 저가 ≤ entryHi 인 1-based day_no (2~5)
  function findLateEntryDay() {
    for (var li = 1; li < days5.length; li++) {
      var dl = days5[li];
      if (dl && dl.low > 0 && dl.low <= entryHi) return li + 1;
    }
    return "";
  }

  if (!(entry1 > 0)) {
    return baseRow(Object.assign({ event: "no_entry", late_entry_day: findLateEntryDay() }, day1));
  }
  // 갭상승 추격 포기
  if (d0.open > 0 && gapAbandon > 0 && d0.open >= gapAbandon) {
    return baseRow(Object.assign({ event: "gap_abandon", ambiguity_flag: "시가 ≥ 갭포기선", late_entry_day: findLateEntryDay() }, day1));
  }
  // 1차 진입 밴드: 다음 거래일 저가가 entryHi 이하 (시가는 갭포기선 미만)
  var fill1 = d0.low > 0 && d0.low <= entryHi;
  if (!fill1) {
    return baseRow(Object.assign({ event: "no_entry", late_entry_day: findLateEntryDay() }, day1));
  }
  var p1 = (d0.open > 0 && d0.open <= entryHi) ? Math.max(d0.open, entry1) : entryHi;
  var fillKind = (d0.open > 0 && d0.open < entry1) ? "open_gap_down" : ((d0.open > 0 && d0.open <= entryHi) ? "band_open" : "band_pullback");
  var fill2 = entry2 > 0 && fill2Check(d0.low, entry2);
  var w1 = 0.5;
  var w2 = fill2 ? 0.5 : 0;
  var positionWeight = w1 + w2;
  var totalCost = w1 * p1 + (fill2 ? w2 * entry2 : 0); // 포지션 전체 원금
  var avgEntry = totalCost / (w1 + w2);

  var stop = stop0;
  var beStopArmed = false;
  var targets = [
    { price: t1, frac: 0.4, hit: false },
    { price: t2, frac: 0.4, hit: false },
    { price: t3, frac: 0.2, hit: false }
  ];
  var remaining = 1.0; // 포지션 잔량 비율
  var proceeds = 0;    // 포지션 기준 청산 대금 (Σ fraction * positionWeight * price)
  var ambiguity = [];
  var event = "";
  var done = false;
  var exitDate = "";
  var maxHigh = d0.high > 0 ? d0.high : 0;
  var minLow = d0.low > 0 ? d0.low : 0;
  var cur = { day_no: 1, trade_date: d0.date, open: d0.open, high: d0.high, low: d0.low, close: d0.close };

  for (var di = 0; di < days5.length; di++) {
    var day = days5[di];
    cur = { day_no: di + 1, trade_date: day.date, open: day.open, high: day.high, low: day.low, close: day.close };
    if (day.high > maxHigh) maxHigh = day.high;
    if (day.low > 0 && (minLow <= 0 || day.low < minLow)) minLow = day.low;
    // 보수적 가정: 저가(손절)가 고가(목표)보다 먼저 온 것으로 본다
    var stopHit = stop > 0 && day.low > 0 && day.low <= stop;
    var anyTargetTouch = targetTouch(day.high, targets);
    if (stopHit) {
      var exitPx = (day.open > 0 && day.open < stop) ? day.open : stop;
      if (day.open > 0 && day.open < stop) ambiguity.push("갭하락 시가 손절");
      if (di === 0) ambiguity.push("진입·손절 동시터치(보수적 손절)");
      if (anyTargetTouch) ambiguity.push("손절·목표 동시터치(보수적 손절)");
      proceeds += remaining * positionWeight * exitPx;
      remaining = 0;
      event = beStopArmed ? "be_stop" : "stop_loss";
      if (beStopArmed) ambiguity.push("1차 익절 후 본전 스톱");
      done = true;
      exitDate = day.date;
      break;
    }
    for (var ti = 0; ti < targets.length; ti++) {
      var tg = targets[ti];
      if (tg.hit || !(tg.price > 0) || remaining <= 0.0001) continue;
      if (day.high >= tg.price) {
        var f = Math.min(tg.frac, remaining);
        proceeds += f * positionWeight * tg.price;
        remaining -= f;
        tg.hit = true;
        if (ti === 0 && stop < avgEntry) { stop = Math.max(stop, avgEntry); beStopArmed = true; } // 1차 익절 후 손절 본전 상향
      }
    }
    if (remaining <= 0.0001) {
      event = "target_hit";
      done = true;
      exitDate = day.date;
      break;
    }
    if (di === 0 && (targets[0].hit || targets[1].hit || targets[2].hit)) ambiguity.push("진입·목표 동시터치");
    if (di === days5.length - 1) {
      if (days5.length >= VERIFIER_MAX_HOLD_DAYS) {
        proceeds += remaining * positionWeight * (day.close || 0);
        remaining = 0;
        event = "time_exit";
      } else {
        proceeds += remaining * positionWeight * (day.close || 0);
        remaining = 0;
        event = "holding";
      }
      done = true;
      exitDate = day.date;
      break;
    }
  }
  if (!done) { event = "holding"; exitDate = cur.trade_date; }

  var exitPrice = round2(proceeds / Math.max(0.0001, (w1 + w2)));
  var retGross = (totalCost > 0) ? round2(((proceeds / totalCost) - 1) * 100) : "";
  var retNet = (retGross !== "") ? round2(retGross - VERIFIER_COST_PCT) : "";
  var mfe = (avgEntry > 0 && maxHigh > 0) ? round2((maxHigh / avgEntry - 1) * 100) : "";
  var mae = (avgEntry > 0 && minLow > 0) ? round2((minLow / avgEntry - 1) * 100) : "";

  // 벤치마크·알파: 시장(KOSDAQ→kosdaqMap, 그 외 kospiMap), selection_date 종가 → 청산일 종가
  var closedNow = (event === "stop_loss" || event === "target_hit" || event === "time_exit" || event === "be_stop");
  var benchRet = "";
  var alphaPct = "";
  if (closedNow && idxMap && idxMap[selDate] && idxMap[exitDate] && Number(idxMap[selDate].close) > 0) {
    benchRet = round2((Number(idxMap[exitDate].close) / Number(idxMap[selDate].close) - 1) * 100);
    if (retNet !== "") alphaPct = round2(retNet - benchRet);
  }

  return baseRow({
    day_no: cur.day_no, trade_date: cur.trade_date, open: cur.open, high: cur.high, low: cur.low, close: cur.close,
    event: event,
    fill_price: round2(avgEntry),
    fill_price_1: p1,
    fill_kind: fillKind,
    exit_price: exitPrice,
    ret_gross_pct: retGross,
    cost_pct: VERIFIER_COST_PCT,
    ret_net_pct: retNet,
    ambiguity_flag: ambiguity.join("; "),
    mfe_pct: mfe,
    mae_pct: mae,
    bench_ret_pct: benchRet,
    alpha_pct: alphaPct,
    late_entry_day: "",
    position_weight: positionWeight
  });
}


/**
 * [v10.3] 그림자 A/B 검증 시뮬레이션 — 기준선 28열과 완전히 분리된 sh_* 열에만 기록
 *   - E-A sh_open_*  : D+1 시가에 전량(1.0) 진입. 시가 ≥ gap_abandon 이면 기준선과 동일하게 gap_abandon(미진입).
 *                      청산은 기준선과 동일(40/40/20 · 1차 후 본전 스톱 · 스톱 우선 · 최대 5거래일 · 마지막 날 종가)
 *   - E-B sh_break_* : D+1 시가 ≥ entryHigh → entry1×1.07 이내면 시가 진입(gap_break), 초과면 no_entry.
 *                      시가 < entryHigh 이면 D+1 고가 ≥ entryHigh 일 때 entryHigh 로 진입(break_intraday), 미달이면 no_entry.
 *                      전량(1.0) · 청산은 기준선과 동일(40/40/20 · 최대 5거래일)
 *   - X-C sh_trail_* : 진입은 기준선 체결(fill_price·position_weight) 재사용. 기준선이 no_entry/gap_abandon/pending 이면 빈칸.
 *                      t1 20% · t2 30% 익절 + 잔여 50% 고점(runHigh) 대비 −10% 트레일링 · 최대 10거래일(마지막 날 종가)
 *                      SH_TRAIL_ARM_STAGE="t2"(기본): 트레일링은 t2 터치 후 활성 → t1~t2 구간 잔량 80%는 본전 스톱만
 *                      SH_TRAIL_ARM_STAGE="t1": t1 터치 후부터 잔량에도 −10% 트레일링 활성
 *   공통: 비용 0.23%(VERIFIER_COST_PCT) 동일 · 스톱/손절을 목표보다 먼저 검사(보수적, 기준선과 동일)
 *   반환: { sh_open_*, sh_break_*, sh_trail_*, sh_rule_version } — VERIFIER_SHADOW_HEADERS 와 1:1
 *         sh_rule_version = "v1" (22열 레거시 스냅샷 entry_high 폴백이면 "v1;legacy_22col_fallback")
 */
function simulateShadowTrades_(snap, histAsc, mainRow) {
  var selDate = toIsoDateCell_(snap.selection_date);
  var entry1 = Number(snap.entry1) || 0;
  var stop0 = Number(snap.stop) || 0;
  var t1 = Number(snap.t1) || 0, t2 = Number(snap.t2) || 0, t3 = Number(snap.t3) || 0;
  var entryHiMissing = !(Number(snap.entry_high) > 0);
  var gapAbandon = Number(snap.gap_abandon) || roundToTickKrx_(entry1 * (1 + TOMORROW_PLAN.gapAbandonPct / 100), "nearest");
  var entryHi = Number(snap.entry_high) || roundToTickKrx_(entry1 * (1 + TOMORROW_PLAN.entryBandPct / 100), "up");
  var main = mainRow || {};

  var allDays = (histAsc || []).filter(function (r) { return r.date > selDate; });
  var days5 = allDays.slice(0, SH_OPEN_MAX_HOLD_DAYS);
  var days10 = allDays.slice(0, SH_MAX_HOLD_DAYS);

  var out = {
    sh_open_event: "", sh_open_entry: "", sh_open_exit: "", sh_open_exit_day: "", sh_open_ret_net_pct: "", sh_open_mfe_pct: "", sh_open_mae_pct: "",
    sh_break_event: "", sh_break_fill_kind: "", sh_break_entry: "", sh_break_exit: "", sh_break_exit_day: "", sh_break_ret_net_pct: "", sh_break_mfe_pct: "", sh_break_mae_pct: "",
    sh_trail_event: "", sh_trail_exit: "", sh_trail_exit_day: "", sh_trail_ret_net_pct: "", sh_trail_mfe_pct: "", sh_trail_mae_pct: "",
    sh_rule_version: SHADOW_RULES_VERSION + (entryHiMissing ? ";legacy_22col_fallback" : "")
  };

  if (!days5.length) {
    // D+1 봉 자체가 아직 없음 → 기준선과 같이 pending (X-C 는 기준선 pending 이므로 빈칸)
    out.sh_open_event = "pending";
    out.sh_break_event = "pending";
    return out;
  }

  // ── E-A · E-B 공용: 고정 목표 40/40/20 청산 엔진 (전량 체결 weight, 스톱 우선, 1차 후 본전 스톱, 최대 5거래일) ──
  function runFixedExit_(entryPx, weight, days) {
    var targets = [
      { price: t1, frac: 0.4, hit: false },
      { price: t2, frac: 0.4, hit: false },
      { price: t3, frac: 0.2, hit: false }
    ];
    var stop = stop0;
    var beArmed = false;
    var remaining = 1.0;
    var proceeds = 0;
    var maxHigh = 0, minLow = 0;
    var event = "", exitDay = 1;
    var done = false;
    for (var di = 0; di < days.length; di++) {
      var day = days[di];
      if (day.high > maxHigh) maxHigh = day.high;
      if (day.low > 0 && (minLow <= 0 || day.low < minLow)) minLow = day.low;
      // 보수적 가정: 저가(손절)가 고가(목표)보다 먼저 온 것으로 본다 (기준선과 동일)
      var stopHit = stop > 0 && day.low > 0 && day.low <= stop;
      if (stopHit) {
        var exitPx = (day.open > 0 && day.open < stop) ? day.open : stop;
        proceeds += remaining * weight * exitPx;
        remaining = 0;
        event = beArmed ? "be_stop" : "stop_loss";
        done = true; exitDay = di + 1; break;
      }
      for (var ti = 0; ti < targets.length; ti++) {
        var tg = targets[ti];
        if (tg.hit || !(tg.price > 0) || remaining <= 0.0001) continue;
        if (day.high >= tg.price) {
          var f = Math.min(tg.frac, remaining);
          proceeds += f * weight * tg.price;
          remaining -= f;
          tg.hit = true;
          if (ti === 0 && stop < entryPx) { stop = Math.max(stop, entryPx); beArmed = true; } // 1차 익절 후 본전 스톱
        }
      }
      if (remaining <= 0.0001) { event = "target_hit"; done = true; exitDay = di + 1; break; }
      if (di === days.length - 1) {
        proceeds += remaining * weight * (day.close || 0);
        remaining = 0;
        event = (days.length >= SH_OPEN_MAX_HOLD_DAYS) ? "time_exit" : "holding";
        done = true; exitDay = di + 1; break;
      }
    }
    if (!done) { event = "holding"; exitDay = days.length; }
    var costBasis = entryPx * weight;
    var exitPrice = round2(proceeds / Math.max(0.0001, weight));
    var retGross = costBasis > 0 ? round2((proceeds / costBasis - 1) * 100) : "";
    var retNet = (retGross !== "") ? round2(retGross - VERIFIER_COST_PCT) : "";
    var mfe = (entryPx > 0 && maxHigh > 0) ? round2((maxHigh / entryPx - 1) * 100) : "";
    var mae = (entryPx > 0 && minLow > 0) ? round2((minLow / entryPx - 1) * 100) : "";
    return { event: event, entry: entryPx, exit: exitPrice, exit_day: exitDay, ret_net_pct: retNet, mfe_pct: mfe, mae_pct: mae };
  }

  // ── 그림자 E-A: 시가 진입 ──
  var d0 = days5[0];
  if (!(entry1 > 0) || !(d0.open > 0)) {
    out.sh_open_event = "no_entry";
  } else if (gapAbandon > 0 && d0.open >= gapAbandon) {
    out.sh_open_event = "gap_abandon";
  } else {
    var rA = runFixedExit_(d0.open, 1.0, days5);
    out.sh_open_event = rA.event;
    out.sh_open_entry = rA.entry;
    out.sh_open_exit = rA.exit;
    out.sh_open_exit_day = rA.exit_day;
    out.sh_open_ret_net_pct = rA.ret_net_pct;
    out.sh_open_mfe_pct = rA.mfe_pct;
    out.sh_open_mae_pct = rA.mae_pct;
  }

  // ── 그림자 E-B: 돌파 진입 ──
  (function () {
    if (!(entry1 > 0) || !(d0.open > 0) || !(entryHi > 0)) { out.sh_break_event = "no_entry"; return; }
    var gapLimit = entry1 * (1 + SH_GAP_LIMIT_PCT / 100);
    var entryPx = 0, fillKind = "";
    if (d0.open >= entryHi) {
      // 갭업 돌파: +7% 이내면 시가 진입, 초과면 추격 포기(no_entry)
      if (d0.open <= gapLimit) { entryPx = d0.open; fillKind = "gap_break"; }
      else { out.sh_break_event = "no_entry"; return; }
    } else {
      // 시가가 밴드 아래: D+1 장중 고가가 entryHigh 에 닿으면 entryHigh 로 진입 (하루만 본다 — SHADOW_RULES_VERSION v1)
      if (d0.high >= entryHi) { entryPx = entryHi; fillKind = "break_intraday"; }
      else { out.sh_break_event = "no_entry"; return; }
    }
    var rB = runFixedExit_(entryPx, 1.0, days5);
    out.sh_break_event = rB.event;
    out.sh_break_fill_kind = fillKind;
    out.sh_break_entry = rB.entry;
    out.sh_break_exit = rB.exit;
    out.sh_break_exit_day = rB.exit_day;
    out.sh_break_ret_net_pct = rB.ret_net_pct;
    out.sh_break_mfe_pct = rB.mfe_pct;
    out.sh_break_mae_pct = rB.mae_pct;
  })();

  // ── 그림자 X-C: 기준선 진입 + 20/30/50 + 고점 대비 −10% 트레일링 (최대 10거래일) ──
  var mainEv = String(main.event || "");
  var filled = mainEv !== "no_entry" && mainEv !== "gap_abandon" && mainEv !== "pending" && mainEv !== "" &&
    Number(main.position_weight) > 0 && Number(main.fill_price) > 0;
  if (filled && days10.length) {
    var avgEntry = Number(main.fill_price) || 0;
    var posW = Number(main.position_weight) || 0;
    var totalCost = avgEntry * posW;
    var stop = stop0;
    var beArmed = false;
    var trailArmed = false;
    var t1Hit = false, t2Hit = false;
    var remaining = 1.0;
    var proceeds = 0;
    var runHigh = 0, maxHigh = 0, minLow = 0;
    var event = "", exitDay = days10.length, done = false;
    for (var di = 0; di < days10.length; di++) {
      var day = days10[di];
      if (day.high > maxHigh) maxHigh = day.high;
      if (day.low > 0 && (minLow <= 0 || day.low < minLow)) minLow = day.low;
      if (day.high > runHigh) runHigh = day.high;
      // 1) 손절선 먼저 검사(보수적): 초기 stop · t1 후 본전 · 트레일링 활성 시 max(stop, runHigh×0.90)
      var trailLine = trailArmed ? Math.max(stop, runHigh * (1 - SH_TRAIL_PCT / 100)) : 0;
      var effectiveStop = trailArmed ? Math.max(stop, trailLine) : stop;
      if (effectiveStop > 0 && day.low > 0 && day.low <= effectiveStop) {
        var stopPx = (day.open > 0 && day.open < effectiveStop) ? day.open : effectiveStop;
        proceeds += remaining * posW * stopPx;
        remaining = 0;
        if (trailArmed && trailLine > stop) event = "trail_exit";
        else event = beArmed ? "be_stop" : "stop_loss";
        done = true; exitDay = di + 1; break;
      }
      // 2) t1 20% · t2 30% 익절
      if (!t1Hit && t1 > 0 && day.high >= t1) {
        var f1 = Math.min(SH_TARGETS[0], remaining);
        proceeds += f1 * posW * t1;
        remaining -= f1;
        t1Hit = true;
        if (stop < avgEntry) { stop = Math.max(stop, avgEntry); beArmed = true; }
        if (SH_TRAIL_ARM_STAGE === "t1") trailArmed = true;
      }
      if (!t2Hit && t2 > 0 && day.high >= t2) {
        var f2 = Math.min(SH_TARGETS[1], remaining);
        proceeds += f2 * posW * t2;
        remaining -= f2;
        t2Hit = true;
        if (SH_TRAIL_ARM_STAGE !== "t1") trailArmed = true; // 기본: t2 터치 후 잔여 50% 트레일링 활성
      }
      if (remaining <= 0.0001) { event = "target_hit"; done = true; exitDay = di + 1; break; }
      // 3) 당일 트레일링 라인 터치: 새로 올라간 본전 스톱은 기준선처럼 다음 날부터 적용하므로, 본전보다 위에 있는
      //    트레일 라인(tl2 > stop)만 당일 검사한다 (t2 터치 당일에도 고점 대비 −10% 이탈이면 청산)
      if (trailArmed) {
        var tl2 = Math.max(stop, runHigh * (1 - SH_TRAIL_PCT / 100));
        if (tl2 > stop && day.low > 0 && day.low <= tl2) {
          var tPx = (day.open > 0 && day.open < tl2) ? day.open : tl2;
          proceeds += remaining * posW * tPx;
          remaining = 0;
          event = "trail_exit";
          done = true; exitDay = di + 1; break;
        }
      }
      // 4) 최대 10거래일 → 마지막 날 종가 (10거래일이 없으면 holding)
      if (di === days10.length - 1) {
        proceeds += remaining * posW * (day.close || 0);
        remaining = 0;
        event = (days10.length >= SH_MAX_HOLD_DAYS) ? "time_exit" : "holding";
        done = true; exitDay = di + 1; break;
      }
    }
    if (!done) { event = "holding"; exitDay = days10.length; }
    var exitPrice = round2(proceeds / Math.max(0.0001, posW));
    var retGrossC = totalCost > 0 ? round2((proceeds / totalCost - 1) * 100) : "";
    var retNetC = (retGrossC !== "") ? round2(retGrossC - VERIFIER_COST_PCT) : "";
    out.sh_trail_event = event;
    out.sh_trail_exit = exitPrice;
    out.sh_trail_exit_day = exitDay;
    out.sh_trail_ret_net_pct = retNetC;
    out.sh_trail_mfe_pct = (avgEntry > 0 && maxHigh > 0) ? round2((maxHigh / avgEntry - 1) * 100) : "";
    out.sh_trail_mae_pct = (avgEntry > 0 && minLow > 0) ? round2((minLow / avgEntry - 1) * 100) : "";
  }
  return out;
}

function fill2Check(low, entry2) { return low > 0 && low <= entry2; }
function targetTouch(high, targets) {
  for (var i = 0; i < targets.length; i++) {
    if (!targets[i].hit && targets[i].price > 0 && high >= targets[i].price) return true;
  }
  return false;
}

/**
 * [v10.3] 종목코드 6자리 정규화 — 시트에 숫자로 저장돼 앞자리 0이 사라진 코드(예: 68270 → 068270) 복원.
 *   m.stock.naver.com 시세는 6자리 패딩 코드만 응답한다(68270 → [] · 068270 → 정상, 2026-12-29 실측).
 *   12-28 22열 스냅샷의 code 셀은 숫자 68270 형태로 저장돼 있어, 정규화 없이는 백필이 시세 이력을 못 받아 pending 으로 남는다.
 */
function normalizeKrxCode_(code) {
  var c = String(code === null || code === undefined ? "" : code).trim().replace(/\.0+$/, "");
  if (/^\d{1,6}$/.test(c)) return ("000000" + c).slice(-6);
  return c;
}

function fetchPriceRowsAscForVerifier_(code) {
  var arr = fetchPriceHistoryDaily(normalizeKrxCode_(code), 40);
  if (!Array.isArray(arr)) return [];
  return arr.map(function (r) {
    return { date: String(r.date || "").slice(0, 10), open: Number(r.open) || 0, high: Number(r.high) || 0, low: Number(r.low) || 0, close: Number(r.close) || 0 };
  }).filter(function (r) { return r.date && r.close > 0; }).sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
}

function writeBenchmarkTab_(sheet, kospiMap, kosdaqMap, fxMap, startDate, endDate) {
  var dateSet = {};
  [kospiMap, kosdaqMap, fxMap].forEach(function (m) {
    Object.keys(m || {}).forEach(function (d) { if (d >= startDate && d <= endDate) dateSet[d] = true; });
  });
  var dates = Object.keys(dateSet).sort();
  var delN = sheet.getLastRow() - 1;
  if (delN > 0) sheet.deleteRows(2, delN);
  if (dates.length) {
    var rows = dates.map(function (d) {
      return ["'" + d, (kospiMap[d] ? kospiMap[d].close : ""), (kosdaqMap[d] ? kosdaqMap[d].close : ""), (fxMap[d] !== undefined && fxMap[d] !== null ? fxMap[d] : "")];
    });
    sheet.getRange(2, 1, rows.length, VERIFIER_BENCH_HEADERS.length).setValues(rows);
  }
  return dates.length;
}

/**
 * [트리거] 평일 16:10 KST — 최근 5거래일 미완료 스냅샷의 일봉·벤치마크를 읽어 결과·성적표 갱신
 */
function runDailyBackfill() {
  var now = new Date();
  var todayKst = kstDateStr_(now);
  var ss = getVerifierSpreadsheet_();
  var snapSheet = ensureVerifierTab_(ss, VERIFIER_SNAPSHOT_TAB, VERIFIER_SNAPSHOT_HEADERS);
  // [v10.3] 결과 탭 헤더 자동 확장 15열(v10.1)/28열(v10.2) → 50열(v10.3). 헤더 행만 갱신, 데이터 행 무변경
  var resMig = migrateVerifierResultSheetV3_(ss);
  var resSheet = ss.getSheetByName(VERIFIER_RESULT_TAB);
  var benchSheet = ensureVerifierTab_(ss, VERIFIER_BENCH_TAB, VERIFIER_BENCH_HEADERS);
  var reportSheet = ensureVerifierTab_(ss, VERIFIER_REPORT_TAB, VERIFIER_REPORT_HEADERS);

  var snaps = readSheetObjects_(snapSheet, VERIFIER_SNAPSHOT_HEADERS);
  var groups = {};
  var scoreByKey = {};
  snaps.forEach(function (r) {
    var d = toIsoDateCell_(r.selection_date);
    var code = String(r.code || "").trim();
    if (!d || !code) return;
    if (!groups[d]) groups[d] = [];
    groups[d].push(r);
    scoreByKey[d + "|" + code] = Number(r.score) || 0;
  });
  var allDates = Object.keys(groups).sort();

  var existingResults = readSheetObjects_(resSheet, VERIFIER_RESULT_HEADERS);
  var existingByDate = {};
  existingResults.forEach(function (r) {
    var d = toIsoDateCell_(r.selection_date);
    if (!existingByDate[d]) existingByDate[d] = [];
    existingByDate[d].push(r);
  });
  // [v10.2] closed 판정에 be_stop 포함
  var finalEvents = { stop_loss: true, target_hit: true, time_exit: true, be_stop: true };
  // [v10.3] 그림자 최종 이벤트 — 그림자 X-C 는 최대 10거래일이라 기준선(5일)보다 늦게 끝난다
  var shadowFinalEvents = { stop_loss: true, target_hit: true, time_exit: true, be_stop: true, trail_exit: true, no_entry: true, gap_abandon: true };
  function isShadowCompleteRow(r) {
    if (!shadowFinalEvents[String(r.sh_open_event || "")]) return false;
    if (!shadowFinalEvents[String(r.sh_break_event || "")]) return false;
    var mainEvS = String(r.event || "");
    if (mainEvS === "no_entry" || mainEvS === "gap_abandon") return true; // 기준선 미진입 → sh_trail 빈칸이 정상(완료)
    return !!shadowFinalEvents[String(r.sh_trail_event || "")];
  }
  function isCompleteGroup(d) {
    var ex = existingByDate[d] || [];
    if (!ex.length || ex.length < groups[d].length) return false;
    for (var i = 0; i < ex.length; i++) {
      var ev = String(ex[i].event || "");
      if (!finalEvents[ev]) return false;
      // [v10.3] 그림자 이벤트까지 모두 최종이어야 완료(10거래일). 기존 28열 행(그림자 빈칸)은 미완료 → 자동 재계산
      if (!isShadowCompleteRow(ex[i])) return false;
    }
    return true;
  }
  // [v10.2] 최근 8개 선정일 + 최근 8개 밖이어도 미완료 그룹은 포함
  var targetSet = {};
  allDates.slice(-8).forEach(function (d) { targetSet[d] = true; });
  allDates.forEach(function (d) { if (!isCompleteGroup(d)) targetSet[d] = true; });
  var targetDates = allDates.filter(function (d) { return targetSet[d]; });

  var startYmd = (targetDates[0] || todayKst).replace(/-/g, "");
  var endYmd = todayKst.replace(/-/g, "");
  var kospiMap = targetDates.length ? fetchSiseJsonDaily_("KOSPI", startYmd, endYmd) : {};
  var kosdaqMap = targetDates.length ? fetchSiseJsonDaily_("KOSDAQ", startYmd, endYmd) : {};
  var fxMap = targetDates.length ? fetchUsdKrwDaily_() : {};

  var processed = [];
  var benchMaps = { kospi: kospiMap, kosdaq: kosdaqMap };
  for (var di = 0; di < targetDates.length; di++) {
    var d = targetDates[di];
    if (isCompleteGroup(d)) continue;
    var priceCache = {};
    var rows = [];
    groups[d].forEach(function (snap) {
      var code = String(snap.code || "").trim();
      if (!priceCache[code]) priceCache[code] = fetchPriceRowsAscForVerifier_(code);
      var sim = simulateVerifierTrade_(snap, priceCache[code], benchMaps);
      // [v10.3] 그림자 A/B 22열 — 기준선 결과(sim.fill_price·position_weight)를 X-C 진입에 재사용
      var shSim = simulateShadowTrades_(snap, priceCache[code], sim);
      Object.assign(sim, shSim);
      var out = VERIFIER_RESULT_HEADERS.map(function (h) { return sim[h] !== undefined ? sim[h] : ""; });
      out[0] = sim.selection_date ? ("'" + toIsoDateCell_(sim.selection_date)) : "";
      out[3] = sim.trade_date ? ("'" + toIsoDateCell_(sim.trade_date)) : "";
      rows.push(out);
    });
    deleteRowsByFirstColumn_(resSheet, d);
    if (rows.length) {
      resSheet.getRange(resSheet.getLastRow() + 1, 1, rows.length, VERIFIER_RESULT_HEADERS.length).setValues(rows);
    }
    processed.push(d);
  }

  writeBenchmarkTab_(benchSheet, kospiMap, kosdaqMap, fxMap, (targetDates[0] || todayKst), todayKst);

  var freshResults = readSheetObjects_(resSheet, VERIFIER_RESULT_HEADERS);
  var report = writeVerifierReport_(reportSheet, freshResults, scoreByKey, kospiMap, kosdaqMap);

  // [v10.4] 2단 파이프라인 백필 — 최종선정_08시 → 결과_2단 · 성적표_2단 (본 기준과 완전 분리)
  var morningSheet = ensureVerifierTab_(ss, VERIFIER_MORNING_TAB, VERIFIER_MORNING_HEADERS);
  var res2Sheet = ensureVerifierTab_(ss, VERIFIER_RESULT2_TAB, VERIFIER_RESULT_HEADERS);
  var rep2Sheet = ensureVerifierTab_(ss, VERIFIER_REPORT2_TAB, VERIFIER_REPORT_HEADERS);
  var morningAll = readSheetObjects_(morningSheet, VERIFIER_MORNING_HEADERS).filter(function (r) {
    return String(r.pick_stage || "").trim() === MORNING_PICK_STAGE && String(r.code || "").trim() !== "";
  });
  var mGroups = {};
  var mScoreByKey = {};
  morningAll.forEach(function (r) {
    var md = toIsoDateCell_(r.selection_date);
    var mcode = String(r.code || "").trim();
    if (!md || !mcode) return;
    if (!mGroups[md]) mGroups[md] = [];
    mGroups[md].push(r);
    mScoreByKey[md + "|" + mcode] = Number(r.morning_score) || 0;
  });
  var morningDates = Object.keys(mGroups).sort();
  var existing2 = readSheetObjects_(res2Sheet, VERIFIER_RESULT_HEADERS);
  var existingByDate2 = {};
  existing2.forEach(function (r) {
    var md2 = toIsoDateCell_(r.selection_date);
    if (!existingByDate2[md2]) existingByDate2[md2] = [];
    existingByDate2[md2].push(r);
  });
  function isCompleteGroup2(md) {
    var ex = existingByDate2[md] || [];
    if (!ex.length || ex.length < mGroups[md].length) return false;
    for (var i = 0; i < ex.length; i++) {
      if (!finalEvents[String(ex[i].event || "")]) return false;
      if (!isShadowCompleteRow(ex[i])) return false;
    }
    return true;
  }
  var targetSet2 = {};
  morningDates.slice(-8).forEach(function (md) { targetSet2[md] = true; });
  morningDates.forEach(function (md) { if (!isCompleteGroup2(md)) targetSet2[md] = true; });
  var targetDates2 = morningDates.filter(function (md) { return targetSet2[md]; });
  var processed2 = [];
  for (var mdi = 0; mdi < targetDates2.length; mdi++) {
    var md3 = targetDates2[mdi];
    if (isCompleteGroup2(md3)) continue;
    var mPriceCache = {};
    var mRows = [];
    mGroups[md3].forEach(function (mr) {
      var mcode3 = String(mr.code || "").trim();
      if (!mPriceCache[mcode3]) mPriceCache[mcode3] = fetchPriceRowsAscForVerifier_(mcode3);
      var e1 = Number(mr.entry1) || 0;
      var snap2 = {
        selection_date: md3,
        code: mcode3,
        name: String(mr.name || ""),
        market: String(mr.market || ""),
        entry1: e1,
        entry2: Number(mr.entry2) || 0,
        stop: Number(mr.stop) || 0,
        t1: Number(mr.t1) || 0,
        t2: Number(mr.t2) || 0,
        t3: Number(mr.t3) || 0,
        gap_abandon: Number(mr.gap_abandon) || 0,
        atr14: Number(mr.atr14) || 0,
        entry_high: e1 > 0 ? roundToTickKrx_(e1 * (1 + TOMORROW_PLAN.entryBandPct / 100), "up") : 0,
        score: Number(mr.morning_score) || 0
      };
      var sim2 = simulateVerifierTrade_(snap2, mPriceCache[mcode3], benchMaps);
      var shSim2 = simulateShadowTrades_(snap2, mPriceCache[mcode3], sim2);
      Object.assign(sim2, shSim2);
      var out2 = VERIFIER_RESULT_HEADERS.map(function (h) { return sim2[h] !== undefined ? sim2[h] : ""; });
      out2[0] = sim2.selection_date ? ("'" + toIsoDateCell_(sim2.selection_date)) : "";
      out2[3] = sim2.trade_date ? ("'" + toIsoDateCell_(sim2.trade_date)) : "";
      mRows.push(out2);
    });
    deleteRowsByFirstColumn_(res2Sheet, md3);
    if (mRows.length) {
      res2Sheet.getRange(res2Sheet.getLastRow() + 1, 1, mRows.length, VERIFIER_RESULT_HEADERS.length).setValues(mRows);
    }
    processed2.push(md3);
  }
  var freshResults2 = readSheetObjects_(res2Sheet, VERIFIER_RESULT_HEADERS);
  var report2 = writeVerifierReport_(rep2Sheet, freshResults2, mScoreByKey, kospiMap, kosdaqMap);

  return {
    ok: true,
    todayKst: todayKst,
    snapshotDates: allDates,
    processedDates: processed,
    resultRows: freshResults.length,
    reportSummary: report,
    resultSchemaMigration: resMig,
    processedDates2: processed2,
    result2Rows: freshResults2.length,
    reportSummary2: report2
  };
}

function pctText_(v) {
  if (v === null || v === undefined || v === "" || isNaN(Number(v))) return "-";
  var n = Number(v);
  return (n >= 0 ? "+" : "") + n.toFixed(2) + "%";
}

function writeVerifierReport_(sheet, results, scoreByKey, kospiMap, kosdaqMap) {
  // [v10.2] closed 판정에 be_stop 포함, EV·손익비·PF·MFE/MAE·터치율·시장별 알파·T+1/3/5/10 추가
  var closedEvents = { stop_loss: true, target_hit: true, time_exit: true, be_stop: true };
  function numOrNull(v) {
    if (v === null || v === undefined || v === "") return null;
    var n = Number(v);
    return (isNaN(n) || !isFinite(n)) ? null : n;
  }
  function mean(arr) {
    return arr.length ? arr.reduce(function (a, b) { return a + b; }, 0) / arr.length : null;
  }
  var rows = (results || []).map(function (r) {
    return {
      date: toIsoDateCell_(r.selection_date),
      code: String(r.code || "").trim(),
      market: String(r.market || "").trim().toUpperCase(),
      day_no: numOrNull(r.day_no),
      trade_date: toIsoDateCell_(r.trade_date),
      event: String(r.event || ""),
      fill_price: r.fill_price,
      fill_price_1: numOrNull(r.fill_price_1),
      exit_price: r.exit_price,
      ret_gross: numOrNull(r.ret_gross_pct),
      ret_net: numOrNull(r.ret_net_pct),
      ambiguity: String(r.ambiguity_flag || ""),
      mfe: numOrNull(r.mfe_pct),
      mae: numOrNull(r.mae_pct),
      bench: numOrNull(r.bench_ret_pct),
      alpha: numOrNull(r.alpha_pct),
      late: numOrNull(r.late_entry_day),
      t1: numOrNull(r.ret_t1_close),
      t3: numOrNull(r.ret_t3_close),
      t5: numOrNull(r.ret_t5_close),
      t10: numOrNull(r.ret_t10_close)
    };
  });
  var total = rows.length;
  var entered = rows.filter(function (r) { return Number(r.fill_price) > 0; }).length;
  var closed = rows.filter(function (r) { return closedEvents[r.event] && r.ret_net !== null && isFinite(r.ret_net); });
  var n = closed.length;
  var wins = closed.filter(function (r) { return r.ret_net > 0; }).length;
  var avgNet = n ? closed.reduce(function (s, r) { return s + r.ret_net; }, 0) / n : null;
  var stops = closed.filter(function (r) { return r.event === "stop_loss"; }).length;
  var beStops = closed.filter(function (r) { return r.event === "be_stop"; }).length;
  var winRate = n ? (wins / n * 100) : null;
  var entryRate = total ? (entered / total * 100) : null;
  var stopRate = entered ? (stops / entered * 100) : null;
  var beStopRate = entered ? (beStops / entered * 100) : null;

  // [v10.2] 추가 지표
  var winRows = closed.filter(function (r) { return r.ret_net > 0; });
  var lossRows = closed.filter(function (r) { return r.ret_net < 0; });
  var avgWin = mean(winRows.map(function (r) { return r.ret_net; }));
  var avgLoss = mean(lossRows.map(function (r) { return r.ret_net; }));
  var payoff = (avgWin !== null && avgLoss !== null && avgLoss !== 0) ? Math.abs(avgWin / avgLoss) : null;
  var ev = avgNet;
  var grossWin = winRows.reduce(function (s, r) { return s + r.ret_net; }, 0);
  var grossLossAbs = Math.abs(lossRows.reduce(function (s, r) { return s + r.ret_net; }, 0));
  var profitFactor = grossLossAbs > 0 ? (grossWin / grossLossAbs) : null;
  var holdDays = mean(closed.map(function (r) { return r.day_no; }).filter(function (v) { return v !== null && v > 0; }));
  var avgMfe = mean(rows.map(function (r) { return r.mfe; }).filter(function (v) { return v !== null; }));
  var avgMae = mean(rows.map(function (r) { return r.mae; }).filter(function (v) { return v !== null; }));
  var gapCount = rows.filter(function (r) { return r.event === "gap_abandon"; }).length;
  var gapRate = total ? (gapCount / total * 100) : null;
  var noEntryCount = rows.filter(function (r) { return r.event === "no_entry"; }).length;
  var noEntryRate = total ? (noEntryCount / total * 100) : null;
  var lateCount = rows.filter(function (r) { return r.late !== null && r.late >= 2; }).length;
  var lateEntryRate = total ? (lateCount / total * 100) : null;
  function marketAlpha(mkt) {
    var arr = rows.filter(function (r) { return r.alpha !== null && r.market === mkt; }).map(function (r) { return r.alpha; });
    return { n: arr.length, avg: mean(arr) };
  }
  var alphaMktK = marketAlpha("KOSPI");
  var alphaMktQ = marketAlpha("KOSDAQ");
  function tnStats(key) {
    var arr = rows.map(function (r) { return r[key]; }).filter(function (v) { return v !== null; });
    var bw = arr.filter(function (v) { return v > 0; }).length;
    return { n: arr.length, winRate: arr.length ? (bw / arr.length * 100) : null, avg: mean(arr) };
  }
  var tn1 = tnStats("t1"), tn3 = tnStats("t3"), tn5 = tnStats("t5"), tn10 = tnStats("t10");
  function tnRow(label, st) {
    return [label, st.avg === null ? "-" : pctText_(st.avg), "표본 " + st.n + " · 승률 " + (st.winRate === null ? "-" : st.winRate.toFixed(1) + "%") + " · entry1 종가 기준(신호 성과)"];
  }

  // Alpha vs KOSPI/KOSDAQ (동일기간: selection_date 종가 → trade_date 종가) — 기존 유지
  var alphaK = null, alphaQ = null;
  var alphaKArr = [], alphaQArr = [];
  closed.forEach(function (r) {
    if (kospiMap && kospiMap[r.date] && kospiMap[r.trade_date]) {
      alphaKArr.push(r.ret_net - ((kospiMap[r.trade_date].close / kospiMap[r.date].close - 1) * 100));
    }
    if (kosdaqMap && kosdaqMap[r.date] && kosdaqMap[r.trade_date]) {
      alphaQArr.push(r.ret_net - ((kosdaqMap[r.trade_date].close / kosdaqMap[r.date].close - 1) * 100));
    }
  });
  if (alphaKArr.length) alphaK = alphaKArr.reduce(function (a, b) { return a + b; }, 0) / alphaKArr.length;
  if (alphaQArr.length) alphaQ = alphaQArr.reduce(function (a, b) { return a + b; }, 0) / alphaQArr.length;

  // 누적 MDD (청산일 순으로 비용 후 수익률 복리 누적)
  var ordered = closed.slice().sort(function (a, b) {
    if (a.trade_date !== b.trade_date) return a.trade_date < b.trade_date ? -1 : 1;
    return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0);
  });
  var equity = 1, peak = 1, mdd = 0;
  ordered.forEach(function (r) {
    equity *= (1 + r.ret_net / 100);
    if (equity > peak) peak = equity;
    var dd = (equity / peak - 1) * 100;
    if (dd < mdd) mdd = dd;
  });

  // 점수 구간별
  var buckets = [
    { label: "80+", test: function (s) { return s >= 80; } },
    { label: "70대", test: function (s) { return s >= 70 && s < 80; } },
    { label: "60대", test: function (s) { return s >= 60 && s < 70; } },
    { label: "60미만", test: function (s) { return s < 60; } }
  ];
  function bucketStats(label, test) {
    var arr = closed.filter(function (r) {
      var sc = scoreByKey[r.date + "|" + r.code];
      return sc !== undefined && test(sc);
    });
    var bn = arr.length;
    var bw = bn ? arr.filter(function (r) { return r.ret_net > 0; }).length / bn * 100 : null;
    var ba = bn ? arr.reduce(function (s, r) { return s + r.ret_net; }, 0) / bn : null;
    return [label, bn, bw === null ? "-" : bw.toFixed(1) + "%", ba === null ? "-" : pctText_(ba)];
  }

  // [v10.3] 그림자 A/B 요약 — 기준선 라벨·반환 키는 그대로 두고 맨 아래에 비교 블록만 append
  var shadowClosedEvents = { stop_loss: true, target_hit: true, time_exit: true, be_stop: true, trail_exit: true };
  var shadowNoEntryEvents = { no_entry: true, gap_abandon: true, pending: true, "": true };
  function shStats(eventKey, retKey, dayKey) {
    var arr = (results || []).map(function (r) {
      return { ev: String(r[eventKey] || ""), ret: numOrNull(r[retKey]), day: numOrNull(r[dayKey]) };
    }).filter(function (x) { return shadowClosedEvents[x.ev] && x.ret !== null && isFinite(x.ret); });
    var sn = arr.length;
    var sw = arr.filter(function (x) { return x.ret > 0; });
    var sl = arr.filter(function (x) { return x.ret < 0; });
    var sAvg = mean(arr.map(function (x) { return x.ret; }));
    var sAvgWin = mean(sw.map(function (x) { return x.ret; }));
    var sAvgLoss = mean(sl.map(function (x) { return x.ret; }));
    var sPayoff = (sAvgWin !== null && sAvgLoss !== null && sAvgLoss !== 0) ? Math.abs(sAvgWin / sAvgLoss) : null;
    var sGrossWin = sw.reduce(function (s, x) { return s + x.ret; }, 0);
    var sGrossLossAbs = Math.abs(sl.reduce(function (s, x) { return s + x.ret; }, 0));
    var sPF = sGrossLossAbs > 0 ? (sGrossWin / sGrossLossAbs) : null;
    var sHold = mean(arr.map(function (x) { return x.day; }).filter(function (v) { return v !== null && v > 0; }));
    return { n: sn, winRate: sn ? (sw.length / sn * 100) : null, avgNet: sAvg, avgWin: sAvgWin, avgLoss: sAvgLoss, payoff: sPayoff, profitFactor: sPF, ev: sAvg, holdDays: sHold };
  }
  function shEntered(eventKey) {
    return (results || []).filter(function (r) { return !shadowNoEntryEvents[String(r[eventKey] || "")]; }).length;
  }
  function shRateText(st) { return st.n ? (st.n + "건 · 승률 " + st.winRate.toFixed(1) + "%") : "0건"; }
  function shNumText(v) { return (v === null || v === undefined || !isFinite(v)) ? "-" : Number(v).toFixed(2); }
  function shHoldText(st) { return st.holdDays === null ? "-" : st.holdDays.toFixed(2) + "일"; }
  var shBase = { n: n, winRate: winRate, avgNet: avgNet, payoff: payoff, profitFactor: profitFactor, ev: ev, holdDays: holdDays };
  var shA = shStats("sh_open_event", "sh_open_ret_net_pct", "sh_open_exit_day");
  var shB = shStats("sh_break_event", "sh_break_ret_net_pct", "sh_break_exit_day");
  var shC = shStats("sh_trail_event", "sh_trail_ret_net_pct", "sh_trail_exit_day");
  var warning = n < 30 ? "⚠️ 검증 진행 중 — 표본 n < 30 (현재 " + n + "건)" : "표본 n ≥ 30 — 통계 참고 가능(여전히 투자 자문 아님)";
  var gen = kstDateTimeStr_(new Date());
  var out = [
    ["AI 주식 검증장부 — 내일장 TOP 5 성적표", "", "자동 갱신(Apps Script)"],
    ["갱신 시각(KST)", gen, ""],
    ["상태", warning, "n < 30이면 '검증 진행 중' 경고"],
    ["표본 수(n)", n, "진입 후 청산 완료된 거래 수 (be_stop 포함)"],
    ["전체 선정 건수", total, "선정스냅샷 기준 결과 행 수"],
    ["진입 건수", entered, "1차 진입 밴드 터치"],
    ["진입률", entryRate === null ? "-" : entryRate.toFixed(1) + "%", "진입 건수 / 전체 선정"],
    ["승률", winRate === null ? "-" : winRate.toFixed(1) + "%", "비용 후 수익 > 0 / n"],
    ["비용 후 평균 수익률", avgNet === null ? "-" : pctText_(avgNet), "기본 비용 " + VERIFIER_COST_PCT + "% 차감"],
    ["기본 비용(%)", VERIFIER_COST_PCT, "왕복 거래비용 가정"],
    ["KOSPI 대비 초과수익률(Alpha)", alphaK === null ? "-" : pctText_(alphaK) + "p", "동일기간 KOSPI 수익률 대비"],
    ["KOSDAQ 대비 초과수익률(Alpha)", alphaQ === null ? "-" : pctText_(alphaQ) + "p", "동일기간 KOSDAQ 수익률 대비"],
    ["손절률", stopRate === null ? "-" : stopRate.toFixed(1) + "%", "초기손절 청산 / 진입 건수"],
    ["누적 MDD", pctText_(mdd), "청산일 순 복리 누적 최대낙폭"],
    ["평균 이익(비용 후)", avgWin === null ? "-" : pctText_(avgWin), "수익 거래(" + winRows.length + "건) 평균"],
    ["평균 손실", avgLoss === null ? "-" : pctText_(avgLoss), "손실 거래(" + lossRows.length + "건) 평균"],
    ["손익비", payoff === null ? "-" : payoff.toFixed(2), "평균 이익 ÷ |평균 손실|"],
    ["기대값(EV)", ev === null ? "-" : pctText_(ev), "비용 후 평균 수익률 = 기대값"],
    ["Profit Factor", profitFactor === null ? "-" : profitFactor.toFixed(2), "총 이익 ÷ |총 손실| (비용 후)"],
    ["평균 보유일수", holdDays === null ? "-" : holdDays.toFixed(2) + "일", "청산 완료 거래 기준"],
    ["본전스톱(be_stop) 비율", beStopRate === null ? "-" : beStopRate.toFixed(1) + "%", "1차 익절 후 본전 스톱 / 진입 건수"],
    ["평균 MFE", avgMfe === null ? "-" : pctText_(avgMfe), "진입~청산 최대 상승률"],
    ["평균 MAE", avgMae === null ? "-" : pctText_(avgMae), "진입~청산 최대 하락률"],
    ["갭포기율", gapRate === null ? "-" : gapRate.toFixed(1) + "%", "갭상승 포기 / 전체 선정"],
    ["미터치율", noEntryRate === null ? "-" : noEntryRate.toFixed(1) + "%", "다음 거래일 1차 밴드 미터치(전체) / 전체 선정"],
    ["후터치율", lateEntryRate === null ? "-" : lateEntryRate.toFixed(1) + "%", "D+2~D+5 저가가 1차 밴드 터치(late_entry_day) / 전체 선정"],
    ["시장별 초과수익 평균 — KOSPI", alphaMktK.avg === null ? "-" : pctText_(alphaMktK.avg) + "p", "alpha_pct 평균 (n=" + alphaMktK.n + ")"],
    ["시장별 초과수익 평균 — KOSDAQ", alphaMktQ.avg === null ? "-" : pctText_(alphaMktQ.avg) + "p", "alpha_pct 평균 (n=" + alphaMktQ.n + ")"],
    tnRow("T+1 종가수익률", tn1),
    tnRow("T+3 종가수익률", tn3),
    tnRow("T+5 종가수익률", tn5),
    tnRow("T+10 종가수익률", tn10),
    ["", "", ""],
    ["점수 구간별", "표본 수", "승률", "비용 후 평균 수익률"],
    bucketStats(buckets[0].label, buckets[0].test),
    bucketStats(buckets[1].label, buckets[1].test),
    bucketStats(buckets[2].label, buckets[2].test),
    bucketStats(buckets[3].label, buckets[3].test),
    ["", "", "", ""],
    ["계산 가정", "다음 거래일 1차 진입 밴드(entry1~entryHigh) 터치 시 진입(p1 = 시가≤entryHigh ? max(시가, entry1) : entryHigh, w1 0.5 고정) · 2차는 저가≤entry2면 w2 0.5 · 목표 40/40/20 분할(1차 후 손절 본전 상향 → be_stop) · 최대 5거래일 · 비용 0.23% · 휴장일 제외", "", ""],
    // ↓ [v10.3] 그림자 A/B 비교 블록 — 기존 라벨·값·반환 키는 위쪽 그대로
    ["", "", "", ""],
    ["그림자 비교 (기준선 무변경 · SHADOW_RULES_VERSION " + SHADOW_RULES_VERSION + ")", "표본 n / 승률", "비용 후 평균 수익률", "비고"],
    ["기준선: 밴드 눌림목 + 40/40/20(최대 5일)", shRateText(shBase), shBase.avgNet === null ? "-" : pctText_(shBase.avgNet), "기존 성적표 값과 동일해야 함 · 진입 " + entered + "/" + total + " · 평균 보유 " + shHoldText(shBase)],
    ["그림자 E-A: 시가 진입 + 40/40/20(최대 5일)", shRateText(shA), shA.avgNet === null ? "-" : pctText_(shA.avgNet), "진입 " + shEntered("sh_open_event") + "/" + total + " · 평균 보유 " + shHoldText(shA)],
    ["그림자 E-B: 돌파 진입 + 40/40/20(최대 5일)", shRateText(shB), shB.avgNet === null ? "-" : pctText_(shB.avgNet), "진입 " + shEntered("sh_break_event") + "/" + total + " · 평균 보유 " + shHoldText(shB)],
    ["그림자 X-C: 기준선 진입 + 20/30/50 + 트레일링 -10%(최대 10일)", shRateText(shC), shC.avgNet === null ? "-" : pctText_(shC.avgNet), "진입 " + shEntered("sh_trail_event") + "/" + total + " · 평균 보유 " + shHoldText(shC)],
    ["그림자 손익비 비교", "손익비(payoff)", "Profit Factor", "기대값(EV)"],
    ["기준선", shNumText(shBase.payoff), shNumText(shBase.profitFactor), shBase.ev === null ? "-" : pctText_(shBase.ev)],
    ["그림자 E-A", shNumText(shA.payoff), shNumText(shA.profitFactor), shA.ev === null ? "-" : pctText_(shA.ev)],
    ["그림자 E-B", shNumText(shB.payoff), shNumText(shB.profitFactor), shB.ev === null ? "-" : pctText_(shB.ev)],
    ["그림자 X-C", shNumText(shC.payoff), shNumText(shC.profitFactor), shC.ev === null ? "-" : pctText_(shC.ev)],
    ["계산 가정(그림자)", "E-A D+1 시가 전량(갭+3% 유지) · E-B 갭+7%까지 시가 / 장중 entryHigh 돌파 전량 · X-C 기준선 체결 + 20%t1·30%t2·잔여50% 고점대비 -10% 트레일(고점 갱신·장중 터치, " + (SH_TRAIL_ARM_STAGE === "t1" ? "t1 후 활성" : "t2 후 활성") + ") · 최대 10거래일 · 비용 0.23%", "", ""],
    ["그림자 옵션", "SH_TRAIL_ARM_STAGE=" + SH_TRAIL_ARM_STAGE + " (t2: t1~t2 구간 잔량 80%는 본전 스톱만 · t1: t1 후부터 트레일링) · USE_OFFICIAL_CLOSE_GUARD=" + (USE_OFFICIAL_CLOSE_GUARD ? "true" : "false"), "", ""]
  ];
  sheet.clearContents();
  sheet.getRange(1, 1, out.length, 4).setValues(out.map(function (r) { while (r.length < 4) r.push(""); return r; }));
  try {
    sheet.getRange(1, 1, 1, 4).setFontWeight("bold").setFontSize(12);
    // [v10.2] 16행 하드코딩 제거 — '점수 구간별' 라벨 행을 찾아 굵게
    for (var ri = 0; ri < out.length; ri++) {
      if (String(out[ri][0] || "").trim() === "점수 구간별") {
        sheet.getRange(ri + 1, 1, 1, 4).setFontWeight("bold");
        break;
      }
    }
    // [v10.3] 그림자 비교 헤더 2행 굵게
    for (var rj = 0; rj < out.length; rj++) {
      var lb0 = String(out[rj][0] || "").trim();
      if (lb0.indexOf("그림자 비교") === 0 || lb0 === "그림자 손익비 비교") sheet.getRange(rj + 1, 1, 1, 4).setFontWeight("bold");
    }
    sheet.setColumnWidths(1, 2, 260);
  } catch (e) {}
  return {
    n: n, winRate: winRate === null ? null : Math.round(winRate * 10) / 10,
    avgNet: avgNet === null ? null : Math.round(avgNet * 100) / 100,
    alphaK: alphaK === null ? null : Math.round(alphaK * 100) / 100,
    alphaQ: alphaQ === null ? null : Math.round(alphaQ * 100) / 100,
    mdd: Math.round(mdd * 100) / 100, warning: warning,
    ev: ev === null ? null : Math.round(ev * 100) / 100,
    profitFactor: profitFactor === null ? null : Math.round(profitFactor * 100) / 100,
    avgMfe: avgMfe === null ? null : Math.round(avgMfe * 100) / 100,
    avgMae: avgMae === null ? null : Math.round(avgMae * 100) / 100,
    t1Avg: tn1.avg === null ? null : Math.round(tn1.avg * 100) / 100,
    t3Avg: tn3.avg === null ? null : Math.round(tn3.avg * 100) / 100,
    t5Avg: tn5.avg === null ? null : Math.round(tn5.avg * 100) / 100,
    t10Avg: tn10.avg === null ? null : Math.round(tn10.avg * 100) / 100,
    lateEntryRate: lateEntryRate === null ? null : Math.round(lateEntryRate * 10) / 10,
    // [v10.3] 그림자 요약(추가 키 — 기존 키·값은 그대로)
    shadowRulesVersion: SHADOW_RULES_VERSION,
    shTrailArmStage: SH_TRAIL_ARM_STAGE,
    shOpenN: shA.n, shOpenWinRate: shA.winRate === null ? null : Math.round(shA.winRate * 10) / 10, shOpenAvgNet: shA.avgNet === null ? null : Math.round(shA.avgNet * 100) / 100,
    shBreakN: shB.n, shBreakWinRate: shB.winRate === null ? null : Math.round(shB.winRate * 10) / 10, shBreakAvgNet: shB.avgNet === null ? null : Math.round(shB.avgNet * 100) / 100,
    shTrailN: shC.n, shTrailWinRate: shC.winRate === null ? null : Math.round(shC.winRate * 10) / 10, shTrailAvgNet: shC.avgNet === null ? null : Math.round(shC.avgNet * 100) / 100
  };
}

function handleVerifierStatus() {
  var out = { ok: true, checkedAt: new Date().toISOString(), headersVersion: VERIFIER_SCHEMA_VERSION, shadowRulesVersion: SHADOW_RULES_VERSION, resultColumns: VERIFIER_RESULT_HEADERS.length, tabs: {}, triggers: [], snapshotRows: 0, resultRows: 0, benchRows: 0 };
  try {
    var ss = getVerifierSpreadsheet_();
    out.spreadsheetId = ss.getId();
    [VERIFIER_SNAPSHOT_TAB, VERIFIER_RESULT_TAB, VERIFIER_BENCH_TAB, VERIFIER_REPORT_TAB, VERIFIER_POOL_TAB, VERIFIER_MORNING_TAB, VERIFIER_RESULT2_TAB, VERIFIER_REPORT2_TAB].forEach(function (name) {
      var sh = ss.getSheetByName(name);
      out.tabs[name] = sh ? sh.getLastRow() : -1;
    });
    out.tabsAll = ss.getSheets().map(function (sh) { return sh.getName(); });
    out.snapshotRows = out.tabs[VERIFIER_SNAPSHOT_TAB] > 1 ? out.tabs[VERIFIER_SNAPSHOT_TAB] - 1 : 0;
    out.resultRows = out.tabs[VERIFIER_RESULT_TAB] > 1 ? out.tabs[VERIFIER_RESULT_TAB] - 1 : 0;
    out.benchRows = out.tabs[VERIFIER_BENCH_TAB] > 1 ? out.tabs[VERIFIER_BENCH_TAB] - 1 : 0;
  } catch (e) {
    out.error = String(e && e.message ? e.message : e);
  }
  try {
    out.triggers = ScriptApp.getProjectTriggers().map(function (t) {
      return { handler: t.getHandlerFunction(), eventType: String(t.getEventType()), uniqueId: t.getUniqueId() };
    });
  } catch (e2) {
    out.triggerError = String(e2 && e2.message ? e2.message : e2);
  }
  try {
    out.installLog = PropertiesService.getScriptProperties().getProperty("VERIFIER_TRIGGERS_INSTALLED") || "";
  } catch (e3) {}
  return out;
}

function handleRunVerifierSnapshot() { return runDailySnapshot(); }
function handleRunVerifierBackfill() { return runDailyBackfill(); }

/**
 * 시간 기반 트리거 2개 등록(기존 동일 함수 트리거는 교체)
 *   runDailySnapshot  매일 16:00 KST (주말·휴장일은 함수 내부에서 skip)
 *   runDailyBackfill  매일 16:10 KST
 */
function installVerifierTriggers() {
  var handlers = ["runDailySnapshot", "runDailyBackfill", "runMorningFinalPick"];
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (handlers.indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  var tz = "Asia/Seoul";
  ScriptApp.newTrigger("runDailySnapshot").timeBased().atHour(16).nearMinute(0).everyDays(1).inTimezone(tz).create();
  ScriptApp.newTrigger("runDailyBackfill").timeBased().atHour(16).nearMinute(10).everyDays(1).inTimezone(tz).create();
  ScriptApp.newTrigger("runMorningFinalPick").timeBased().atHour(8).nearMinute(0).everyDays(1).inTimezone(tz).create();
  var info = JSON.stringify({
    installedAt: new Date().toISOString(),
    timezone: tz,
    triggers: [
      { handler: "runDailySnapshot", at: "16:00" },
      { handler: "runDailyBackfill", at: "16:10" },
      { handler: "runMorningFinalPick", at: "08:00 (내부 화~토·KRX 거래일 가드)" }
    ]
  });
  PropertiesService.getScriptProperties().setProperty("VERIFIER_TRIGGERS_INSTALLED", info);
  return { ok: true, count: 3, info: info };
}

/**
 * 편집기에서 1회 실행: 검증기 탭 4개 생성 + 트리거 2개 등록
 */
function setupVerifierOnce() {
  var sheets = initVerifierSheets();
  var trig = installVerifierTriggers();
  var out = { ok: true, sheets: sheets, triggers: trig };
  Logger.log(JSON.stringify(out));
  return out;
}
