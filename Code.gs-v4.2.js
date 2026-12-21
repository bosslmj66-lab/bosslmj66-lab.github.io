/**
 * Google Apps Script 웹 앱: 주식 시세 프록시 + 목표가·손절가 알림 장부 API (v4)
 * - 단일 종목: ?q=삼성전자 또는 ?q=NVDA (JSON / JSONP)
 *   → fundamentals, disclosures, dartStatus, dartDisclosures, dartMessage
 * - 급등주 목록: ?mode=movers (선택: &market=KOSPI|KOSDAQ&limit=10)
 * - 테마 랭킹/주도주: ?mode=themes (선택: &limit=5, 1~8)
 * - 알림 목록: ?mode=alerts
 * - 알림 추가/수정: ?mode=addalert&code=005930&name=삼성전자&currency=KRW&target=80000&stop=65000
 * - 알림 삭제: ?mode=removealert&code=005930 (또는 &id=UUID)
 * - 알림 시세 점검: ?mode=checkalerts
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

function doGet(e) {
  const params = (e && e.parameter) || {};
  const callback = (params.callback || "").trim();
  const mode = (params.mode || "").trim().toLowerCase();

  let result;
  try {
    if (mode === "movers") {
      result = handleMovers(params);
    } else if (mode === "themes") {
      result = handleThemes(params);
    } else if (mode === "alerts") {
      result = handleListAlerts();
    } else if (mode === "addalert") {
      result = handleAddAlert(params);
    } else if (mode === "removealert") {
      result = handleRemoveAlert(params);
    } else if (mode === "checkalerts") {
      result = handleCheckAlerts();
    } else {
      const q = (params.q || "").trim();
      if (!q) {
        result = { ok: false, error: "검색어(q)를 입력해 주세요." };
      } else {
        result = handleSingleQuote(q);
      }
    }
  } catch (err) {
    result = { ok: false, error: err && err.message ? err.message : String(err) };
  }

  return buildOutput(result, callback);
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
function fetchDomesticFundamentals(code) {
  const cacheKey = "fund_kr_" + code;
  const cached = readScriptCacheJson(cacheKey);
  if (cached) return cached;

  try {
    const finUrl = "https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/finance/annual";
    const finData = fetchJson(finUrl);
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
      const intData = fetchJson(intUrl);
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

  const fetchKospi = marketParam === "" || marketParam === "KOSPI";
  const fetchKosdaq = marketParam === "" || marketParam === "KOSDAQ";

  let kospi = [];
  let kosdaq = [];

  if (fetchKospi) {
    try {
      kospi = fetchNaverMovers("KOSPI", limit);
    } catch (e) {
      kospi = [];
    }
  }
  if (fetchKosdaq) {
    try {
      kosdaq = fetchNaverMovers("KOSDAQ", limit);
    } catch (e) {
      kosdaq = [];
    }
  }

  const items = kospi.concat(kosdaq).sort(function (a, b) {
    return b.changePct - a.changePct;
  });

  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    kospi: kospi,
    kosdaq: kosdaq,
    items: items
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
    return {
      name: s.stockName || "",
      code: s.itemCode || "",
      price: toNumber(s.closePrice),
      change: toNumber(s.compareToPreviousClosePrice),
      changePct: toNumber(s.fluctuationsRatio),
      volume: toNumber(s.accumulatedTradingVolume, 0),
      tradingValue: toNumber(s.accumulatedTradingValue, 0),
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
  var cacheKey = "themes_resp_v4_" + limit;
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
      bigCaps: bigCaps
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
    if (outJson.length < 95000) cache.put(cacheKey, outJson, 120);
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

    return {
      ok: true,
      item: savedItem,
      items: getActiveAlertItems(sheet)
    };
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

    items.push(merged);
    if (quoteOk && condition !== null) {
      triggered.push(merged);
    }
  }

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    items: items,
    triggered: triggered
  };
}