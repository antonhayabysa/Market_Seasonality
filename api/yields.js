// Vercel Serverless Function: GET /api/yields
// Связь инструментов с доходностями США (2-летки и 10-летки).
// Берёт дневные свечи Yahoo Finance за ~13 месяцев и считает:
//   - корреляцию дневных изменений инструмента (%) и доходности (б.п.) за 1, 3 и 12 месяцев;
//   - бету: на сколько % в среднем двигался инструмент на каждые +10 б.п. доходности;
//   - сегодняшнее изменение доходностей и инструментов (последняя дневная свеча против предыдущей).
// Ответ кэшируется на CDN Vercel на 5 минут.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const YIELDS = [
  { id: 'US02Y', yahoo: '2YY=F' }, // CBOT 2-Year Yield futures, котируется прямо в % доходности
  { id: 'US10Y', yahoo: '^TNX' },  // CBOE 10-Year Treasury Yield
];

const INSTRUMENTS = [
  { id: 'XAUUSD', yahoo: 'GC=F' },
  { id: 'XAGUSD', yahoo: 'SI=F' },
  { id: 'XPTUSD', yahoo: 'PL=F' },
  { id: 'USOIL', yahoo: 'CL=F' },
  { id: 'UKOIL', yahoo: 'BZ=F' },
  { id: 'NDX100', yahoo: '^NDX' },
  { id: 'US500', yahoo: '^GSPC' },
  { id: 'US30', yahoo: '^DJI' },
  { id: 'US2000', yahoo: '^RUT' },
  { id: 'GER40', yahoo: '^GDAXI' },
  { id: 'FRA40', yahoo: '^FCHI' },
  { id: 'EU50', yahoo: '^STOXX50E' },
  { id: 'UK100', yahoo: '^FTSE' },
  { id: 'JP225', yahoo: '^N225' },
  { id: 'HK50', yahoo: '^HSI' },
  { id: 'AUS200', yahoo: '^AXJO' },
  { id: 'DXY', yahoo: 'DX-Y.NYB' },
  { id: 'EURUSD', yahoo: 'EURUSD=X' },
  { id: 'GBPUSD', yahoo: 'GBPUSD=X' },
  { id: 'USDJPY', yahoo: 'JPY=X' },
  { id: 'USDCHF', yahoo: 'CHF=X' },
  { id: 'USDCAD', yahoo: 'CAD=X' },
  { id: 'AUDUSD', yahoo: 'AUDUSD=X' },
  { id: 'NZDUSD', yahoo: 'NZDUSD=X' },
  { id: 'EURJPY', yahoo: 'EURJPY=X' },
  { id: 'GBPJPY', yahoo: 'GBPJPY=X' },
  { id: 'AUDJPY', yahoo: 'AUDJPY=X' },
  { id: 'CADJPY', yahoo: 'CADJPY=X' },
  { id: 'EURGBP', yahoo: 'EURGBP=X' },
];

// окна в торговых днях: ~1 месяц, ~3 месяца, ~1 год
const WINDOWS = { m1: 21, m3: 63, y1: 250 };

function round(x, d = 2) {
  if (x == null || !isFinite(x)) return null;
  const p = 10 ** d;
  return Math.round(x * p) / p;
}

// Yahoo chart JSON -> { dates: ['2026-12-17', ...], v: [close, ...] } по дате биржи
function parseDaily(json) {
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r || !r.timestamp) throw new Error('no data');
  const meta = r.meta || {};
  let fmt = null;
  try {
    if (meta.exchangeTimezoneName) fmt = new Intl.DateTimeFormat('en-CA', { timeZone: meta.exchangeTimezoneName, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch (e) { fmt = null; }
  const tz = meta.gmtoffset || 0;
  const close = r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close;
  if (!close) throw new Error('no close');
  const map = new Map();
  r.timestamp.forEach((t, i) => {
    const v = close[i];
    if (v == null || !isFinite(v) || v <= 0) return;
    let key;
    if (fmt) key = fmt.format(new Date(t * 1000));
    else { const dt = new Date((t + tz + 43200) * 1000); key = dt.toISOString().slice(0, 10); }
    map.set(key, v); // одна свеча на день, остаётся последняя
  });
  // живая цена, если сегодняшней свечи ещё нет в массиве
  const live = meta.regularMarketPrice, lt = meta.regularMarketTime;
  if (live && lt && isFinite(live) && live > 0) {
    const key = fmt ? fmt.format(new Date(lt * 1000)) : new Date((lt + tz + 43200) * 1000).toISOString().slice(0, 10);
    map.set(key, live);
  }
  const dates = [...map.keys()].sort();
  return { dates, v: dates.map((d) => map.get(d)) };
}

// доходность: если Yahoo отдал её ×10 (старый формат ^TNX: 49.8 вместо 4.98), делим
function normYield(series) {
  const s = series.v.slice().sort((a, b) => a - b);
  const med = s[Math.floor(s.length / 2)];
  if (med > 20) series.v = series.v.map((x) => x / 10);
  return series;
}

function pearson(x, y) {
  const n = x.length;
  if (n < 10) return null;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += x[i]; sy += y[i]; }
  const mx = sx / n, my = sy / n;
  let cxy = 0, cxx = 0, cyy = 0;
  for (let i = 0; i < n; i++) { const a = x[i] - mx, b = y[i] - my; cxy += a * b; cxx += a * a; cyy += b * b; }
  if (!cxx || !cyy) return null;
  return cxy / Math.sqrt(cxx * cyy);
}
// наклон y на x (сколько % инструмента на 1 б.п. доходности)
function slope(x, y) {
  const n = x.length;
  if (n < 10) return null;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += x[i]; sy += y[i]; }
  const mx = sx / n, my = sy / n;
  let cxy = 0, cxx = 0;
  for (let i = 0; i < n; i++) { const a = x[i] - mx; cxy += a * (y[i] - my); cxx += a * a; }
  return cxx ? cxy / cxx : null;
}

// пары дневных изменений по общим датам: инструмент в %, доходность в б.п.
function pairs(ins, yl) {
  const yi = new Map(yl.dates.map((d, i) => [d, yl.v[i]]));
  const common = ins.dates.map((d, i) => [d, ins.v[i], yi.get(d)]).filter((x) => x[2] != null);
  const dx = [], dy = [];
  for (let i = 1; i < common.length; i++) {
    dx.push((common[i][2] - common[i - 1][2]) * 100);          // б.п.
    dy.push((common[i][1] / common[i - 1][1] - 1) * 100);      // %
  }
  return { dx, dy };
}

function stats(ins, yl) {
  const { dx, dy } = pairs(ins, yl);
  const out = {};
  Object.entries(WINDOWS).forEach(([k, n]) => {
    const a = dx.slice(-n), b = dy.slice(-n);
    const s = slope(a, b);
    out[k] = { r: round(pearson(a, b)), b10: round(s == null ? null : s * 10, 3), n: a.length };
  });
  return out;
}

function today(series) {
  const n = series.v.length;
  if (n < 2) return null;
  return { last: series.v[n - 1], prev: series.v[n - 2], date: series.dates[n - 1] };
}

async function fetchYahoo(symbol) {
  const now = Math.floor(Date.now() / 1000);
  const p1 = now - 400 * 86400;
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr;
  for (const h of hosts) {
    try {
      const url = `https://${h}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&period1=${p1}&period2=${now}`;
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

// ── запасной источник для 2-леток: FRED (история, без ключа) + CNBC (живая цена) ──
async function getText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}
function parseFred(csv) {
  const map = new Map();
  csv.split(/\r?\n/).slice(1).forEach((line) => {
    const [d, v] = line.split(',');
    const x = parseFloat(v);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && isFinite(x) && x > 0) map.set(d, x);
  });
  return map;
}
function parseCnbc(json) {
  const q = json && json.FormattedQuoteResult && json.FormattedQuoteResult.FormattedQuote && json.FormattedQuoteResult.FormattedQuote[0];
  const x = q ? parseFloat(String(q.last).replace('%', '')) : NaN;
  if (!isFinite(x) || x <= 0 || x > 20) throw new Error('cnbc bad');
  return x;
}
async function fetchUS2Yfallback() {
  const from = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
  const map = parseFred(await getText(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS2&cosd=${from}`));
  try {
    const j = JSON.parse(await getText('https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=US2Y&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json'));
    const nyDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    map.set(nyDay, parseCnbc(j));
  } catch (e) { /* без живой цены: последняя точка FRED (вчерашнее закрытие) */ }
  const dates = [...map.keys()].sort();
  if (dates.length < 30) throw new Error('fred short');
  return { dates, v: dates.map((d) => map.get(d)), src: 'fred' };
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch (e) { out[k] = { error: String((e && e.message) || e) }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function build(fetcher = fetchYahoo) {
  const all = YIELDS.concat(INSTRUMENTS);
  const res = await pool(all, 6, async (x) => parseDaily(await fetcher(x.yahoo)));
  const out = { updated: new Date().toISOString(), windows: WINDOWS, yields: {}, rows: {}, failed: [] };
  const ys = {};
  // 2-летки: если Yahoo (2YY=F) не отдал данные, берём FRED + CNBC
  if (!res[0] || res[0].error || res[0].v.length < 30) {
    try { res[0] = await fetchUS2Yfallback(); } catch (e) { /* останется в failed */ }
  }
  YIELDS.forEach((y, k) => {
    const s = res[k];
    if (!s || s.error || s.v.length < 30) { out.failed.push(y.id); return; }
    ys[y.id] = normYield(s);
    const t = today(ys[y.id]);
    out.yields[y.id] = t ? { last: round(t.last, 3), chgBp: round((t.last - t.prev) * 100, 1), date: t.date, src: s.src || 'yahoo' } : null;
  });
  INSTRUMENTS.forEach((ins, j) => {
    const s = res[YIELDS.length + j];
    if (!s || s.error || s.v.length < 30) { out.failed.push(ins.id); return; }
    const t = today(s);
    const row = { last: t ? t.last : null, chg: t ? round((t.last / t.prev - 1) * 100) : null, date: t ? t.date : null, c: {} };
    Object.keys(ys).forEach((yid) => { row.c[yid] = stats(s, ys[yid]); });
    out.rows[ins.id] = row;
  });
  if (!Object.keys(ys).length) throw new Error('yields unavailable');
  return out;
}

module.exports = async (req, res) => {
  try {
    const data = await build();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    // CDN держит ответ 5 минут и ещё 30 минут отдаёт старый, пока обновляет в фоне
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=1800');
    res.status(200).send(JSON.stringify(data));
  } catch (e) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, s-maxage=60');
    res.status(502).send(JSON.stringify({ error: String((e && e.message) || e) }));
  }
};

module.exports._test = { parseFred, parseCnbc, fetchUS2Yfallback, parseDaily, normYield, pearson, slope, pairs, stats, build, YIELDS, INSTRUMENTS };
