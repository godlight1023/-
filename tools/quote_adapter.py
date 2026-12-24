#!/usr/bin/env python3
"""Loopback-only, read-only public stock/allowlisted-ETF snapshot adapter (no trading API).

Unofficial Tencent snapshot access for local research; no real-time SLA,
redistribution permission or tick/queue correctness is inferred. No dependencies.
"""
from __future__ import annotations
import copy
import json
import math
import os
import re
import ssl
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.parse import parse_qs, quote as urlquote, urlparse
from urllib.request import Request, urlopen

HOST = '127.0.0.1'  # Intentionally cannot be configured to listen on a public interface.
PORT = int(os.getenv('QUOTE_PORT', '8765'))
MAX_CODES = 30
STALE_MS = 120_000
SHANGHAI = timezone(timedelta(hours=8))
ORIGINS = {f'http://{host}:{port}' for host in ('127.0.0.1', 'localhost') for port in (5173, 4173)}
LOCK = threading.Lock()
CACHE = {}  # Volatile quote-only cache; no holdings/financial account data.
CACHE_TTL = 10
LAST_REQUEST = 0.0
QUOTE_IN_FLIGHT = None
HISTORY_LOCK = threading.Lock()  # Metadata only: never held during I/O or Future.result().
HISTORY_CACHE = {}  # (Beijing date, count, code) -> successful indicator history only.
HISTORY_IN_FLIGHT = None  # One admitted batch; identical concurrent callers share its Future.
HISTORY_WORKERS = 4
HISTORY_TIMEOUT = 8  # Per socket operation, not an end-to-end deadline.
HISTORY_BATCH_TIMEOUT = 25  # Leave room inside the history client's 30-second budget.
HISTORY_CACHE_MAX = 300
HISTORY_RATE_SECONDS = 3
# Shared across batches, including late workers after a deadline: never >4 upstreams.
HISTORY_POOL = ThreadPoolExecutor(max_workers=HISTORY_WORKERS, thread_name_prefix='history')
LAST_HISTORY_REQUEST = 0.0
HISTORY_CACHE_TTL = 3600
# Quote-only allowlist. This is NOT an instrument/trading-rules registry.
# Do not infer settlement, tax, limits or tradeability from these entries.
ETF_EXCHANGES = {
    '159609': 'sz',  # Photovoltaic ETF, AXA SPDB
    '159752': 'sz',  # New energy ETF, SWS MU
    '159770': 'sz',  # Robotics ETF, Tianhong
    '159915': 'sz',  # ChiNext ETF, E Fund
    '513330': 'sh',  # Hang Seng Internet ETF, ChinaAMC
    '588000': 'sh',  # STAR 50 ETF, ChinaAMC
}
STOCK_PREFIXES = ('600', '601', '603', '605', '000', '001', '002', '003', '300', '301', '688', '689')


def normalize_code(raw: str) -> str:
    value = str(raw or '').strip().lower()
    match = re.fullmatch(r'(?:(sh|sz))?(\d{6})', value)
    if not match:
        raise ValueError(f'invalid stock code: {raw}')
    prefix, code = match.groups()
    if code not in ETF_EXCHANGES and not code.startswith(STOCK_PREFIXES):
        raise ValueError('only mainland SH/SZ stock prefixes and six allowlisted ETFs supported; no other index/fund/BJ symbols')
    if prefix and prefix != market_prefix(code):
        raise ValueError('stock code and exchange prefix mismatch')
    return code


def market_prefix(code: str) -> str:
    return ETF_EXCHANGES.get(code, 'sh' if code.startswith('6') else 'sz')


def numeric(value, *, positive=False):
    number = float(value)
    if not math.isfinite(number) or (number <= 0 if positive else number < 0):
        raise ValueError('non-finite or invalid price/volume/amount')
    return number


def parse_tencent(raw: str, requested: list[str]) -> dict:
    """Parse only whitelisted response rows; prices are never synthesized.

    Timestamp field 30 is Beijing time. Volume field 6 is lots (100 stock
    shares or ETF units); the existing volumeUnit=share contract covers both.
    Preserve vendor decimal prices, including three-decimal ETF quotes.
    Amount prefers field 35's yuan summary, otherwise field 37 (10,000 yuan).
    The vendor's first field is NOT an exchange-session trading-status flag.
    """
    results = {}
    for symbol, payload in re.findall(r'v_([a-z]{2}\d{6})="(.*?)";', raw, re.S | re.I):
        code = symbol[-6:]
        if code not in requested:
            continue
        try:
            normalize_code(symbol)  # Also enforce the allowlist for direct parser callers.
            fields = payload.split('~')
            if len(fields) < 38 or fields[2] != code or symbol[:2].lower() != market_prefix(code):
                raise ValueError('unexpected or mismatched response fields')
            price = numeric(fields[3], positive=True)
            prev = numeric(fields[4], positive=True)
            open_price = numeric(fields[5])
            volume = numeric(fields[6]) * 100
            high, low = numeric(fields[33]), numeric(fields[34])
            stamp = fields[30]
            if not re.fullmatch(r'\d{14}', stamp):
                raise ValueError('missing or malformed quote timestamp')
            dt = datetime.strptime(stamp, '%Y%m%d%H%M%S').replace(tzinfo=SHANGHAI)
            if dt.timestamp() > time.time() + 60:
                raise ValueError('quote timestamp is in the future')
            summary = fields[35].split('/')
            amount = numeric(summary[2]) if len(summary) == 3 and summary[2] else numeric(fields[37]) * 10000
            # Keep finite signed deltas, but ensure they agree with price/previous close.
            vendor_change, vendor_pct = float(fields[31]), float(fields[32])
            if not math.isfinite(vendor_change) or not math.isfinite(vendor_pct):
                raise ValueError('invalid quote change')
            change = round(price - prev, 4)
            change_pct = round(change / prev * 100, 4)
            if abs(vendor_change - change) > .02 or abs(vendor_pct - change_pct) > .05:
                raise ValueError('quote price and change fields inconsistent')
            name = fields[1].strip()
            if not name or '\ufffd' in name:
                raise ValueError('invalid quote name encoding')
            quote = {
                'code': code, 'name': name, 'source': 'tencent-qt',
                'timestamp': dt.isoformat(), 'rawTimestamp': stamp,
                'price': price, 'prevClose': prev, 'open': open_price, 'high': high, 'low': low,
                'change': change, 'changePct': change_pct,
                'volume': volume, 'volumeUnit': 'share', 'amount': amount, 'amountUnit': 'CNY',
                'marketCode': fields[0], 'status': 'snapshot',
                'statusNote': 'public snapshot; exchange session/suspension status is not verified',
                'error': None,
            }
            if code in results:
                raise ValueError('duplicate quote in response')
            results[code] = quote
        except (ValueError, IndexError, OverflowError) as exc:
            results[code] = {'code': code, 'source': 'tencent-qt', 'error': f'parse error: {exc}', 'price': None, 'stale': True, 'status': 'error'}
    for code in requested:
        results.setdefault(code, {'code': code, 'source': 'tencent-qt', 'error': 'code missing from response', 'price': None, 'stale': True, 'status': 'error'})
    return results


def fetch_tencent(codes: list[str]) -> dict:
    codes = list(dict.fromkeys(normalize_code(code) for code in codes))
    symbols = ','.join(f'{market_prefix(code)}{code}' for code in codes)
    req = Request(f'https://qt.gtimg.cn/q={symbols}', headers={'User-Agent': 'Mozilla/5.0', 'Accept': 'text/plain,*/*'})
    with urlopen(req, timeout=8, context=ssl.create_default_context()) as response:
        if response.status != 200:
            raise RuntimeError(f'quote HTTP {response.status}')
        payload = response.read(200_001)
        if len(payload) > 200_000:
            raise ValueError('oversized quote response')
        raw = payload.decode('gb18030', errors='strict')
    return parse_tencent(raw, codes)


def parse_tencent_history(raw: str, code: str, count: int, today: str) -> dict:
    """Parse Tencent daily bars; use qfq for stocks as signal-only history and raw day for ETFs.

    The current/incomplete Beijing date is excluded. These bars are for indicators,
    never fills. Tencent row order: date, open, close, high, low, volume(lots).
    """
    code = normalize_code(code)
    symbol = f'{market_prefix(code)}{code}'
    try:
        payload = json.loads(raw)
        if not isinstance(payload, dict) or payload.get('code') != 0:
            raise ValueError('Tencent kline response returned an error')
        data = payload.get('data')
        item = data.get(symbol) if isinstance(data, dict) else None
        if not isinstance(item, dict):
            raise ValueError('Tencent kline response omitted requested symbol')
        # Tencent's qfq API returns `day` for some ETFs and `qfqday` for others.
        # Use raw `day` when present; otherwise use qfq only as an indicator series.
        rows = item.get('day') if code in ETF_EXCHANGES else None
        basis = 'unadjusted-etf-daily' if isinstance(rows, list) else 'qfq-indicator-only'
        if not isinstance(rows, list):
            rows = item.get('qfqday')
        if not isinstance(rows, list):
            raise ValueError('Tencent kline response has no supported daily series')
        bars = []
        seen = set()
        for row in rows:
            if not isinstance(row, list) or len(row) < 6:
                continue
            date = str(row[0])
            if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', date) or date >= today or date in seen:
                continue
            try:
                parsed_date = datetime.strptime(date, '%Y-%m-%d').date()
                values = [numeric(value, positive=True) for value in row[1:5]]
                volume = numeric(numeric(row[5]) * 100)
                open_price, close, high, low = values
                if low > min(open_price, close) or high < max(open_price, close) or low > high:
                    continue
            except (ValueError, TypeError):
                continue
            seen.add(date)
            bars.append({'date': parsed_date.isoformat(), 'open': open_price, 'close': close,
                         'high': high, 'low': low, 'volume': volume})
        bars.sort(key=lambda bar: bar['date'])
        bars = bars[-count:]
        if len(bars) < 20:
            raise ValueError(f'fewer than 20 completed daily bars (received {len(bars)})')
        return {'code': code, 'source': 'tencent-kline', 'priceBasis': basis,
                'signalOnly': True, 'bars': bars, 'error': None}
    except (ValueError, TypeError, json.JSONDecodeError) as exc:
        return {'code': code, 'source': 'tencent-kline', 'priceBasis': None,
                'signalOnly': True, 'bars': [], 'error': str(exc)}


def _history_error(code, message):
    return {'code': code, 'source': 'tencent-kline', 'priceBasis': None,
            'signalOnly': True, 'bars': [], 'error': message}


def _history_inputs(codes, count, today=None):
    codes = list(codes)
    if not 1 <= len(codes) <= MAX_CODES:
        raise ValueError(f'history codes must contain 1-{MAX_CODES} symbols')
    codes = list(dict.fromkeys(normalize_code(code) for code in codes))
    if type(count) is not int or not 20 <= count <= 60:
        raise ValueError('history count must be between 20 and 60')
    today = today or datetime.now(SHANGHAI).date().isoformat()
    if not isinstance(today, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', today):
        raise ValueError('today must be YYYY-MM-DD')
    datetime.strptime(today, '%Y-%m-%d')  # Reject impossible dates before any network I/O.
    return codes, today


def _fetch_history_code(code, count, today):
    symbol = f'{market_prefix(code)}{code}'
    # Tencent requires qfq even for ETFs; the parser prefers their raw `day` series.
    param = f'{symbol},day,,,{count},qfq'
    url = f'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={urlquote(param, safe=",")}'
    req = Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Referer': 'https://gu.qq.com/'})
    with urlopen(req, timeout=HISTORY_TIMEOUT, context=ssl.create_default_context()) as response:
        if response.status != 200:
            raise RuntimeError(f'Tencent kline HTTP {response.status}')
        raw = response.read(300_001)
        if len(raw) > 300_000:
            raise ValueError('oversized Tencent kline response')
    return parse_tencent_history(raw.decode('utf-8', errors='strict'), code, count, today)


def fetch_tencent_history(codes: list[str], count: int = 30, today: str | None = None) -> dict:
    """Bounded fan-out, one attempt per symbol, no fabricated or stale fallback.

    A shared pool bounds actual upstream concurrency even if an old socket outlives
    the batch deadline. Late workers only return data to their Future, never caches.
    """
    codes, today = _history_inputs(codes, count, today)
    futures = {code: HISTORY_POOL.submit(_fetch_history_code, code, count, today) for code in codes}
    done, _ = wait(futures.values(), timeout=HISTORY_BATCH_TIMEOUT)
    result = {}
    for code, future in futures.items():
        if future not in done:
            future.cancel()  # Cancel unstarted work; running sockets retain their own timeout.
            result[code] = _history_error(code, 'history batch deadline exceeded; no fallback')
            continue
        try:
            result[code] = future.result()
        except Exception as exc:
            result[code] = _history_error(code, f'history request failed ({type(exc).__name__}): {str(exc)[:240]}')
    return result


def _history_response(history, fetched_at, cached):
    errors = [f'{code}: {item["error"]}' for code, item in history.items() if item.get('error')]
    return {'ok': not errors, 'source': 'tencent-kline', 'fetchedAt': fetched_at,
            'cacheHit': cached, 'history': copy.deepcopy(history),
            'error': '; '.join(errors) if errors else None,
            'notice': 'Daily bars are indicator-only; stock series are qfq, never execution prices.'}


def historical_snapshot(codes, count=30):
    """Short metadata locks, success-only per-symbol cache and single-flight admission."""
    global LAST_HISTORY_REQUEST, HISTORY_IN_FLIGHT
    codes, today = _history_inputs(codes, count)
    key = (today, count, tuple(sorted(codes)))
    with HISTORY_LOCK:
        now = time.monotonic()
        entries = {code: HISTORY_CACHE[(today, count, code)] for code in codes
                   if (today, count, code) in HISTORY_CACHE
                   and now - HISTORY_CACHE[(today, count, code)]['time'] < HISTORY_CACHE_TTL}
        if len(entries) == len(codes):
            return _history_response({code: entries[code]['history'] for code in codes},
                                     min(entry['fetchedAt'] for entry in entries.values()), True)
        leader = False
        if HISTORY_IN_FLIGHT is not None:
            if HISTORY_IN_FLIGHT[0] != key:
                raise ValueError('history request rate limited; another batch is in progress')
            future = HISTORY_IN_FLIGHT[1]
        else:
            if now - LAST_HISTORY_REQUEST < HISTORY_RATE_SECONDS:
                raise ValueError('history request rate limited; wait at least 3 seconds')
            LAST_HISTORY_REQUEST = now  # Failures consume admission too.
            future = Future()
            HISTORY_IN_FLIGHT = (key, future)
            leader = True
    if not leader:
        return copy.deepcopy(future.result())  # Never wait holding either metadata lock.
    try:
        missing = [code for code in codes if code not in entries]
        fetched = fetch_tencent_history(missing, count, today)
        fetched_at = datetime.now(timezone.utc).isoformat()
        history = {code: copy.deepcopy(entry['history']) for code, entry in entries.items()}
        successful = {}
        for code in missing:
            item = fetched.get(code) if isinstance(fetched, dict) else None
            if not isinstance(item, dict) or item.get('code') != code:
                item = _history_error(code, 'history response omitted or mismatched requested symbol')
            elif item.get('error'):
                item = _history_error(code, str(item['error']))  # Never expose bars on error.
            elif not isinstance(item.get('bars'), list) or len(item['bars']) < 20:
                item = _history_error(code, 'fewer than 20 completed daily bars')
            else:
                successful[code] = copy.deepcopy(item)
            history[code] = item
        # Construct the response before publishing anything, then commit atomically.
        response = _history_response(history, min([fetched_at] + [e['fetchedAt'] for e in entries.values()]), False)
        with HISTORY_LOCK:
            now = time.monotonic()
            for code, item in successful.items():
                HISTORY_CACHE[(today, count, code)] = {'time': now, 'fetchedAt': fetched_at, 'history': item}
            # Bound memory, and never refresh TTL on a cache hit or upstream failure.
            for cache_key in list(HISTORY_CACHE):
                if cache_key[0] != today or now - HISTORY_CACHE[cache_key]['time'] >= HISTORY_CACHE_TTL:
                    del HISTORY_CACHE[cache_key]
            while len(HISTORY_CACHE) > HISTORY_CACHE_MAX:
                del HISTORY_CACHE[min(HISTORY_CACHE, key=lambda k: HISTORY_CACHE[k]['time'])]
        future.set_result(response)
        return copy.deepcopy(response)
    except BaseException as exc:
        future.set_exception(exc)
        raise
    finally:
        with HISTORY_LOCK:
            HISTORY_IN_FLIGHT = None


def _quote_response(codes, cached):
    """Caller holds LOCK only while copying quote/cache metadata."""
    quotes = {code: copy.deepcopy(CACHE[code]['quote']) for code in codes}
    for code, quote in quotes.items():
        quote['fetchedAt'] = CACHE[code]['fetchedAt']
        if quote.get('timestamp'):
            age_ms = int((datetime.now(timezone.utc).timestamp() - datetime.fromisoformat(quote['timestamp']).timestamp()) * 1000)
            quote['ageMs'] = max(0, age_ms)
            quote['stale'] = age_ms > STALE_MS or age_ms < -60_000
            if quote['stale']:
                quote['status'] = 'stale'
    errors = [quote['error'] for quote in quotes.values() if quote.get('error')]
    return {
        'ok': len(errors) < len(quotes), 'source': 'tencent-qt',
        'fetchedAt': max(CACHE[code]['fetchedAt'] for code in codes),
        'servedAt': datetime.now(timezone.utc).isoformat(),
        'cacheHit': cached, 'quotes': quotes,
        'error': '; '.join(errors) if errors else None,
        'notice': 'Unofficial public snapshot for local personal research. No real-time, SLA or trading permission.',
    }


def snapshot(codes):
    """Coalesce consumers without holding the shared metadata lock over network I/O."""
    global LAST_REQUEST, QUOTE_IN_FLIGHT
    codes = list(dict.fromkeys(normalize_code(code) for code in codes))
    key = tuple(sorted(codes))
    with LOCK:
        now = time.monotonic()
        cached = all(code in CACHE and now - CACHE[code]['time'] < CACHE_TTL for code in codes)
        if cached:
            return _quote_response(codes, True)
        leader = False
        if QUOTE_IN_FLIGHT is not None:
            if QUOTE_IN_FLIGHT[0] != key:
                raise ValueError('request rate limited; another quote batch is in progress')
            future = QUOTE_IN_FLIGHT[1]
        else:
            if now - LAST_REQUEST < 3:
                raise ValueError('request rate limited; wait at least 3 seconds')
            LAST_REQUEST = now
            future = Future()
            QUOTE_IN_FLIGHT = (key, future)
            leader = True
    if not leader:
        return copy.deepcopy(future.result())
    try:
        quotes = fetch_tencent(codes)
        fetched_at = datetime.now(timezone.utc).isoformat()
        with LOCK:
            for code, quote in quotes.items():
                CACHE[code] = {'time': time.monotonic(), 'quote': quote, 'fetchedAt': fetched_at}
            # Bound process memory even if different local clients query many symbols.
            while len(CACHE) > 300:
                del CACHE[min(CACHE, key=lambda key: CACHE[key]['time'])]
            response = _quote_response(codes, False)
        future.set_result(response)
        return copy.deepcopy(response)
    except BaseException as exc:
        future.set_exception(exc)
        raise
    finally:
        with LOCK:
            QUOTE_IN_FLIGHT = None


class Handler(BaseHTTPRequestHandler):
    server_version = 'QingheReadOnlyQuotes/0.2'

    def allowed(self):
        host = self.headers.get('Host', '')
        origin = self.headers.get('Origin')
        if host not in (f'127.0.0.1:{PORT}', f'localhost:{PORT}'):
            return False
        return not origin or origin in ORIGINS

    def _send(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        origin = self.headers.get('Origin')
        if origin in ORIGINS:
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if status == 429:
            self.send_header('Retry-After', '10')
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_OPTIONS(self):
        if not self.allowed():
            self._send(403, {'ok': False, 'error': 'loopback origin/host required'})
            return
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', self.headers.get('Origin', 'http://127.0.0.1:5173'))
        self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
        self.end_headers()

    def do_GET(self):
        if not self.allowed():
            self._send(403, {'ok': False, 'error': 'loopback origin/host required'})
            return
        if len(self.path) > 2000:
            self._send(400, {'ok': False, 'error': 'query too long'})
            return
        parsed = urlparse(self.path)
        if parsed.path == '/health':
            self._send(200, {'ok': True, 'service': 'local-read-only-quote-adapter', 'sources': ['tencent-qt','tencent-kline'], 'time': datetime.now(timezone.utc).isoformat()})
            return
        if parsed.path not in ('/quote', '/history'):
            self._send(404, {'ok': False, 'error': 'use /quote?codes=... or /history?codes=...&count=30'})
            return
        try:
            params = parse_qs(parsed.query)
            allowed = {'codes'} if parsed.path == '/quote' else {'codes','count'}
            if set(params)-allowed or set(params).isdisjoint({'codes'}) or len(params.get('codes',[])) != 1:
                raise ValueError('unexpected or missing query parameters')
            raw_codes = params['codes'][0].split(',')
            if not raw_codes or len(raw_codes) > MAX_CODES or any(not value.strip() for value in raw_codes):
                raise ValueError(f'codes must contain 1-{MAX_CODES} allowlisted symbols')
            codes = list(dict.fromkeys(normalize_code(code) for code in raw_codes))
            count = int(params.get('count',['30'])[0])
            if parsed.path == '/history' and not 20 <= count <= 60:
                raise ValueError('count must be between 20 and 60')
        except (ValueError, TypeError) as exc:
            self._send(400, {'ok': False, 'error': str(exc)})
            return
        try:
            self._send(200, snapshot(codes) if parsed.path == '/quote' else historical_snapshot(codes,count))
        except ValueError as exc:
            self._send(429 if 'rate limited' in str(exc) else 502, {'ok': False, 'source': 'tencent-kline' if parsed.path == '/history' else 'tencent-qt', 'error': str(exc), 'fetchedAt': datetime.now(timezone.utc).isoformat()})
        except Exception:
            self._send(502, {'ok': False, 'source': 'tencent-kline' if parsed.path == '/history' else 'tencent-qt', 'error': 'upstream quote request failed or timed out; no fabricated fallback', 'fetchedAt': datetime.now(timezone.utc).isoformat()})

    def log_message(self, format, *args):
        # Do not log submitted watchlists or full request paths.
        print('[local-quotes] response completed', flush=True)


if __name__ == '__main__':
    print(f'Qinghe read-only quotes: http://{HOST}:{PORT}', flush=True)
    print('Personal local snapshots only. No broker/trading connection. Ctrl+C to stop.', flush=True)
    try:
        ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
    except KeyboardInterrupt:
        print('Quote adapter stopped.', flush=True)
