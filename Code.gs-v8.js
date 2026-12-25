/**
 * Google Apps Script 웹 앱: 주식 시세 프록시 + 목표가·손절가 알림 장부 API (v8)
 * v8 추가: ?mode=tomorrow 장전 선물(NQ=F)·환율 preMarket (네이버 NQ=F가 비면 Yahoo Finance 대체)
 * v7 추가: 테마·급등주 뉴스(상승 사유) + ?mode=value (저평가 가치투자 TOP 5)
 * - 단일 종목: ?q=삼성전자 또는 ?q=NVDA (JSON / JSONP)
 *   → fundamentals, disclosures, dartStatus, dartDisclosures, dartMessage
 * - 급등주 목록: ?mode=movers (선택: &market=KOSPI|KOSDAQ&limit=10)
 * - 테마 랭킹/주도주: ?mode=themes (선택: &limit=5, 1~8)
 * - 내일장 유망주 포착(종합 100점, 정예 TOP 5): ?mode=tomorrow (선택: &limit=5, 1~10)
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
    } else if (mode === "tomorrow") {
      result = handleTomorrow(params);
    } else if (mode === "value") {
      result = handleValue(params);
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

  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    kospi: kospi,
    kosdaq: kosdaq,
    items: itemsWithNews,
    top5Codes: top5Codes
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
 * ?mode=tomorrow — 장전 선물(NQ=F)·환율 반영
 * 나스닥100 선물 등락률과 원/달러 등락률로 scoreDelta(-8 ~ +6)와 tone(strong/weak/neutral)을 산출.
 * 네이버 NQ=F 응답이 빈 배열이면 Yahoo Finance NQ=F(전일 종가 대비)로 대체한다.
 */
function fetchTomorrowPreMarket(macro) {
  var pre = {
    session: "PREMARKET",
    tone: "neutral",
    scoreDelta: 0,
    futures: null,
    futuresSource: null,
    summary: "장전 선물·동시호가 데이터 제한 — 전일 종가·야간지수 기준 적용"
  };

  var fPct = null;
  try {
    var fRes = fetchJson("https://polling.finance.naver.com/api/realtime/worldstock/index/NQ=F");
    var f0 = fRes && Array.isArray(fRes.datas) && fRes.datas[0];
    if (f0) {
      fPct = toNumber(f0.fluctuationsRatioRaw || f0.fluctuationsRatio, 0);
      pre.futures = { name: "나스닥 선물", changePct: round2(fPct) };
      pre.futuresSource = "naver";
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
        }
      }
    } catch (e2) {}
  }

  if (pre.futures) {
    if (fPct >= 0.6) pre.scoreDelta += 4;
    else if (fPct > 0) pre.scoreDelta += 2;
    else if (fPct <= -1.0) pre.scoreDelta -= 5;
    else if (fPct < 0) pre.scoreDelta -= 2;
  }

  var fxPct = (macro && macro.usdKrw) ? toNumber(macro.usdKrw.changePct, 0) : 0;
  if (fxPct >= 0.6) pre.scoreDelta -= 3;
  else if (fxPct <= -0.4) pre.scoreDelta += 2;

  pre.scoreDelta = Math.round(clampNum(pre.scoreDelta, -8, 6));
  if (pre.scoreDelta >= 3) pre.tone = "strong";
  else if (pre.scoreDelta <= -3) pre.tone = "weak";

  var parts = [];
  if (pre.futures) {
    parts.push("나스닥선물 " + (pre.futures.changePct > 0 ? "+" : "") + pre.futures.changePct + "%");
  }
  if (macro && macro.usdKrw) {
    parts.push("환율 " + (fxPct > 0 ? "+" : "") + round2(fxPct) + "%");
  }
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
  var data = fetchJson(url);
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
    var kRes = fetchJson("https://polling.finance.naver.com/api/realtime/domestic/index/KOSPI");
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
    var qRes = fetchJson("https://polling.finance.naver.com/api/realtime/domestic/index/KOSDAQ");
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
    var fxRes = fetchJson("https://m.stock.naver.com/front-api/marketIndex/prices?category=exchange&reutersCode=FX_USDKRW");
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
    var nRes = fetchJson("https://polling.finance.naver.com/api/realtime/worldstock/index/.IXIC");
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
    var sRes = fetchJson("https://polling.finance.naver.com/api/realtime/worldstock/index/.INX");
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

  var temp = 50;
  if (kospi && kospi.changePct > 0) { temp += 8; if (kospi.changePct > 1) temp += 4; }
  if (kosdaq && kosdaq.changePct > 0) { temp += 8; if (kosdaq.changePct > 1) temp += 4; }
  if (nasdaq && nasdaq.changePct > 0) { temp += 6; if (nasdaq.changePct > 1) temp += 3; }
  if (sp500 && sp500.changePct > 0) temp += 5;
  if (usdKrw) {
    if (usdKrw.changePct < 0) temp += 4;
    else if (usdKrw.changePct > 0.5) temp -= 4;
  }
  if (typeof avgTopThemePct === "number" && avgTopThemePct > 3) temp += 5;
  temp = Math.round(clampNum(temp, 0, 100));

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
      comment: comment
    }
  };
}

function fetchRealtimeBatch(codes) {
  var map = {};
  var chunkSize = 30;
  for (var i = 0; i < codes.length; i += chunkSize) {
    var chunk = codes.slice(i, i + chunkSize);
    if (!chunk.length) continue;
    try {
      var url = "https://polling.finance.naver.com/api/realtime/domestic/stock/" + chunk.join(",");
      var res = fetchJson(url);
      var datas = (res && Array.isArray(res.datas)) ? res.datas : [];
      datas.forEach(function(d) {
        if (d && d.itemCode) map[String(d.itemCode).trim()] = d;
      });
    } catch (e) {}
  }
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
    var arr = fetchJson("https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/price?pageSize=" + n);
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
    var arr = fetchJson("https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/trend");
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

function fetchRecentNews3d(code) {
  try {
    var groups = fetchJson("https://m.stock.naver.com/api/news/stock/" + encodeURIComponent(code) + "?page=1&pageSize=5");
    if (!Array.isArray(groups)) return { items: [], latestHoursAgo: null };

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

    return { items: cleanItems, latestHoursAgo: latestHoursAgo };
  } catch (e) {
    return { items: [], latestHoursAgo: null };
  }
}

function fetchCombinedDisclosures90d(code) {
  var combined = [];
  var cutoffMs = Date.now() - 30 * 24 * 3600 * 1000;

  try {
    var naverList = fetchJson("https://m.stock.naver.com/api/stock/" + encodeURIComponent(code) + "/disclosure");
    if (Array.isArray(naverList)) {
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
  return combined.slice(0, 40);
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
  var limit = Math.max(1, Math.min(10, toNumber(params.limit, 5)));
  var cache = CacheService.getScriptCache();
  var cacheKey = "tomorrow_resp_v2_" + limit;
  try {
    var cached = cache.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch (e) {}

  var now = new Date();
  var tz = "Asia/Seoul";
  var generatedAtKst = Utilities.formatDate(now, tz, "yyyy-MM-dd HH:mm");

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
  var preMarket = fetchTomorrowPreMarket(macroBundle.macro);
  var preDelta = toNumber(preMarket.scoreDelta, 0);

  var allCodes = Object.keys(poolMap);
  var poolSize = allCodes.length;

  // 3. 실시간 통합 시세 일괄 조회
  var rtMap = fetchRealtimeBatch(allCodes);

  var excluded = [];
  var excludedChase = [];
  var candidates = [];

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
      excluded.push({ code: code, name: name, changePct: changePct, reason: "스팩·ETN·ETF(파생) 제외" });
      continue;
    }
    // 제외 (b) 투자경고·관리종목·거래불가
    if (haltRe.test(name) || (tCode && tCode !== "ok") || (tStat && tStat !== "tradable")) {
      excluded.push({ code: code, name: name, changePct: changePct, reason: "투자경고·관리종목·거래불가 제외" });
      continue;
    }
    // 제외 (c) 추격매수 제외 (+12% 이상)
    if (changePct >= 12) {
      var chaseReason = "오늘 +12% 이상 급등 — 추격매수 제외";
      excludedChase.push({ code: code, name: name, changePct: round2(changePct), reason: chaseReason });
      excluded.push({ code: code, name: name, changePct: round2(changePct), reason: chaseReason });
      continue;
    }
    // 후보 구간: +1.0% ~ +11.99%
    if (changePct < 1.0 || changePct <= 0) {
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

  // 1차 선별: 거래대금·테마순환 우선으로 상위 18개 정밀 분석
  candidates.sort(function(a, b) {
    var scoreA = (a.themeMeta ? (6 - a.themeMeta.themeRank) * 1e10 : 0) + a.tradingValue;
    var scoreB = (b.themeMeta ? (6 - b.themeMeta.themeRank) * 1e10 : 0) + b.tradingValue;
    return scoreB - scoreA;
  });

  var finalists = candidates.slice(0, 18);
  var elapsedRatio = getElapsedMarketRatioKst();
  var scoredItems = [];

  var riskHardRe = /횡령|배임|상장폐지|관리종목|투자경고|거래정지/;
  var riskSoftRe = /유상증자|전환사채|신주인수권|감자|소송|불성실공시/;
  var catalystDiscRe = /수주|공급계약|단일판매|판매계약|계약.?체결|특허|기술.?이전|실적.?개선|흑자전환|영업이익.?증가|매출.?증가|자기주식.?소각|배당.?증가|신제품|임상|FDA|승인/;
  var newsPosRe = /수주|계약|공급|실적|흑자|턴어라운드|상향|신제품|출시|진출|수혜|확대|투자|인수|합병|증설|수요|특허|대규모/;
  var newsNegRe = /유상증자|전환사채|횡령|배임|적자|소송|조사|압수|하향|경고|불성실/;

  for (var f = 0; f < finalists.length; f++) {
    var c = finalists[f];
    var disclosures = fetchCombinedDisclosures90d(c.code);

    // 제외 (e) 위험 공시
    var hardRiskTitle = "";
    for (var dIdx = 0; dIdx < disclosures.length; dIdx++) {
      if (riskHardRe.test(String(disclosures[dIdx].title || ""))) {
        hardRiskTitle = String(disclosures[dIdx].title || "");
        break;
      }
    }
    if (hardRiskTitle) {
      excluded.push({ code: c.code, name: c.name, changePct: round2(c.changePct), reason: "위험 공시: " + hardRiskTitle });
      continue;
    }

    var priceHist = fetchPriceHistory20(c.code);
    var trendArr = fetchInvestorTrend(c.code);
    var newsRes = fetchRecentNews3d(c.code);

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
    var prev19Highs = highs.slice(1, 20);
    var high20 = prev19Highs.length ? Math.max.apply(null, prev19Highs) : (highs[0] || c.high);
    var distanceToHighPct = high20 > 0 ? round2(((c.price - high20) / high20) * 100) : null;

    var cum5dPct = null;
    if (closes.length >= 6 && closes[5] > 0) {
      cum5dPct = round2(((closes[0] - closes[5]) / closes[5]) * 100);
    }

    var vol5Slice = vols.slice(1, 6).filter(function(v) { return v > 0; });
    var avgVol5 = vol5Slice.length ? (vol5Slice.reduce(function(a, b) { return a + b; }, 0) / vol5Slice.length) : 0;
    var adjVol = (c.marketStatus === "OPEN") ? (c.volume / elapsedRatio) : c.volume;
    var volumeRatio = avgVol5 > 0 ? round2(adjVol / avgVol5) : null;

    var rangeSpan = c.high - c.low;
    var closeStrengthPct = rangeSpan > 0 ? round2(((c.price - c.low) / rangeSpan) * 100) : 50;
    var upperWickPct = c.high > 0 ? round2(((c.high - c.price) / c.high) * 100) : 0;

    // A. 당일 장 강도·거래대금 (max 15)
    var scoreA = 0;
    if (closeStrengthPct >= 90) scoreA += 7;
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

    // B. 테마 순환매·대장주 (max 15)
    var scoreB = 0;
    var tm = c.themeMeta;
    if (tm) {
      if (tm.themeRank === 1) scoreB += 5;
      else if (tm.themeRank <= 3) scoreB += 4;
      else if (tm.themeRank <= 5) scoreB += 3;

      if (tm.isLeader) scoreB += 5;
      else if (tm.leaderChangePct !== null && tm.leaderChangePct >= 12) scoreB += 6;
      else scoreB += 2;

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

    var scoreC = 0;
    if (foreignQty !== null && foreignQty > 0) scoreC += 5;
    if (organQty !== null && organQty > 0) scoreC += 5;
    if (foreignQty !== null && organQty !== null && foreignQty > 0 && organQty > 0) {
      scoreC += 2;
    }
    if (c.isAfterHoursOpen && c.afterHoursPct !== null) {
      if (c.afterHoursPct >= 1) scoreC += 3;
      else if (c.afterHoursPct > 0) scoreC += 2;
    } else if (c.marketStatus === "OPEN") {
      if (foreignQty !== null && organQty !== null && foreignQty > 0 && organQty > 0) scoreC += 2;
      else if ((foreignQty !== null && foreignQty > 0) || (organQty !== null && organQty > 0)) scoreC += 1;
    }
    scoreC = round2(clampNum(scoreC, 0, 15));

    // D. 차트·위치 (max 25)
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
      if (cum5dPct <= 10) scoreD += 4;
      else if (cum5dPct <= 20) scoreD += 2;
    }

    if (upperWickPct <= 1) scoreD += 2;
    else if (upperWickPct <= 2) scoreD += 1;

    if (ma20 !== null && ma20 > 0) {
      var disp20 = Math.abs((c.price - ma20) / ma20) * 100;
      if (disp20 <= 10) scoreD += 4;
      else if (disp20 <= 20) scoreD += 2;
    }
    scoreD = round2(clampNum(scoreD, 0, 25));

    // E. 뉴스·공시 촉매 (max 15)
    var catalysts = [];
    var risks = [];
    var softPenalty = 0;

    disclosures.forEach(function(ds) {
      var title = String(ds.title || "");
      if (catalystDiscRe.test(title)) {
        catalysts.push(title);
      }
      if (riskSoftRe.test(title)) {
        var isSubRights = /유상증자/.test(title) && /종속회사/.test(title);
        if (!isSubRights) {
          var mkw = title.match(/유상증자|전환사채|신주인수권|감자|소송|불성실공시/);
          risks.push("악재공시:" + (mkw ? mkw[0] : "위험공시"));
          softPenalty = -8;
        }
      }
    });

    var newsItems = newsRes.items || [];
    var hasPosNews = newsItems.some(function(n) { return newsPosRe.test(String(n.title || "")); });
    var hasNegNews = newsItems.some(function(n) { return newsNegRe.test(String(n.title || "")); });

    var scoreE = 0;
    if (newsRes.latestHoursAgo !== null) {
      if (newsRes.latestHoursAgo <= 24) scoreE += 3;
      else if (newsRes.latestHoursAgo <= 72) scoreE += 2;
    }
    if (hasPosNews) scoreE += 3;
    if (catalysts.length > 0) scoreE += 4;
    if (hasNegNews) scoreE -= 2;
    scoreE += softPenalty;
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
    var totalScore = Math.round(clampNum(baseScore + preDelta, 0, 100));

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
    var supplySummary = supplyParts.join(" · ");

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

    scoredItems.push({
      rank: 0,
      code: c.code,
      name: c.name,
      market: c.market,
      type: type,
      score: totalScore,
      baseScore: baseScore,
      preMarketDelta: preDelta,
      price: c.price,
      changePct: round2(c.changePct),
      tradingValue: c.tradingValue,
      tradingValueText: formatKrwShort(c.tradingValue),
      marketCap: c.marketCap,
      marketCapText: formatKrwShort(c.marketCap),
      capClass: capClass,
      tags: tags,
      reason: reason,
      theme: tm ? {
        name: tm.themeName,
        rank: tm.themeRank,
        changeRate: round2(tm.themeChangeRate),
        leaderName: tm.leaderName,
        leaderChangePct: tm.leaderChangePct !== null ? round2(tm.leaderChangePct) : null
      } : null,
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
      priceData: {
        high: c.high,
        low: c.low,
        closeStrengthPct: closeStrengthPct,
        upperWickPct: upperWickPct,
        volumeRatio: volumeRatio,
        ma5: ma5 !== null ? round2(ma5) : null,
        ma20: ma20 !== null ? round2(ma20) : null,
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
      }
    });
  }

  scoredItems.sort(function(a, b) {
    if (b.score !== a.score) return b.score - a.score;
    return b.tradingValue - a.tradingValue;
  });

  var topItems = scoredItems.slice(0, limit).map(function(it, idx) {
    it.rank = idx + 1;
    return it;
  });

  excludedChase.sort(function(a, b) { return b.changePct - a.changePct; });
  var excludedChaseTop10 = excludedChase.slice(0, 10);

  var result = {
    ok: true,
    source: "naverTomorrow",
    sourceLabel: "네이버페이 증권·네이버 금융·OpenDART",
    updatedAt: now.toISOString(),
    generatedAtKst: generatedAtKst,
    marketStatus: marketStatus,
    honestNote: "100% 예측이 아닌 오늘 장 강도·테마 순환·수급·차트·뉴스·공시·기업정보 기반 내일장 유망 후보입니다. 투자 자문이 아닙니다.",
    criteria: {
      chaseExcludedPct: 12,
      candidateMinPct: 1,
      candidateMaxPct: 11.99,
      limit: limit,
      weights: {
        intraday: 15,
        theme: 15,
        supply: 15,
        chart: 25,
        newsDisclosure: 15,
        company: 15
      }
    },
    market: macroBundle.macro,
    preMarket: preMarket,
    excludedChaseCount: excludedChase.length,
    excludedChase: excludedChaseTop10,
    excludedCount: excluded.length,
    excluded: excluded,
    items: topItems,
    stats: {
      poolSize: poolSize,
      candidateCount: candidates.length,
      finalistsChecked: finalists.length
    }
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
  var cacheKey = "value_resp_v1_" + limit;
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

      var rec = {
        code: code,
        name: name,
        market: String(d.marketType || ""),
        price: price,
        changePct: toNumber(krx.changeRate, 0),
        tradingValue: toNumber(krx.tradingValue, 0),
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

  // A(엄격) → B → C(완화)
  var tierA = allPool.filter(function (x) {
    return isValuePositive(x) && x.per <= 12 && x.pbr <= 1.3 && x.roe !== null && x.roe >= 8
      && hasGrowth(x) && (x.debtRatio === null || x.debtRatio <= 200) && x.tradingValue >= 5e8;
  });
  var tierB = allPool.filter(function (x) {
    return isValuePositive(x) && x.per <= 16 && x.pbr <= 1.6 && x.roe !== null && x.roe >= 6
      && hasGrowth(x) && (x.debtRatio === null || x.debtRatio <= 250) && x.tradingValue >= 3e8;
  });
  var tierC = allPool.filter(function (x) {
    return isValuePositive(x) && x.per <= 25 && x.pbr <= 2.5 && x.roe !== null && x.roe >= 3
      && (x.debtRatio === null || x.debtRatio <= 350) && x.tradingValue >= 1e8;
  });

  var tierUsed = tierA.length >= limit ? "A" : (tierB.length >= limit ? "B" : (tierC.length >= limit ? "C" : "ALL"));
  var candidates = tierUsed === "A" ? tierA : tierUsed === "B" ? tierB : tierUsed === "C" ? tierC : allPool.filter(isValuePositive);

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
      tiers: {
        A: "PER 0~12배 · PBR 0~1.3배 · ROE 8%↑ · 영업이익 흑자 · 매출/영업이익 성장 · 부채비율 200%↓ · 거래대금 5억↑",
        B: "PER 0~16배 · PBR 0~1.6배 · ROE 6%↑ · 부채비율 250%↓ · 거래대금 3억↑",
        C: "PER 0~25배 · PBR 0~2.5배 · ROE 3%↑ · 부채비율 350%↓ · 거래대금 1억↑"
      }
    },
    items: finalItems,
    stats: {
      themesScanned: themes.length,
      poolSize: allPool.length,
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
