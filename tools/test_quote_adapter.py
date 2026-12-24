"""Offline contract tests for tools/quote_adapter.py.

These tests never access Tencent. Run from E:\模拟 with:
    python -B -m unittest discover -s tools -p test_quote_adapter.py -v

A failing test is an adapter contract failure, not a reason to weaken fixtures.
"""
from __future__ import annotations

import math
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import MagicMock
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import quote_adapter  # noqa: E402


BEIJING = timezone(timedelta(hours=8))
FIXTURE_TIMESTAMP = "20261216150000"
FIXTURE_DT = datetime(2026, 12, 16, 15, 0, 0, tzinfo=BEIJING)
OBSERVED_NOW = datetime(2026, 12, 17, 10, 0, 0, tzinfo=BEIJING)


def make_tencent_row(
    *,
    code="000001",
    prefix="sz",
    name="平安银行",
    overrides=None,
):
    """Build a deterministic Tencent-style row; it is not live data."""
    fields = [""] * 58
    fields[0] = "51"
    fields[1] = name
    fields[2] = code
    fields[3] = "12.10"                 # price
    fields[4] = "12.00"                 # previous close
    fields[5] = "12.02"                 # open
    fields[6] = "12345"                # volume, lots
    fields[30] = FIXTURE_TIMESTAMP       # Beijing local time
    fields[31] = "0.10"                 # price - previous close
    fields[32] = "0.83"                 # percentage change
    fields[33] = "12.20"                # high
    fields[34] = "11.90"                # low
    fields[35] = "12.10/12345/14900000.50"  # amount, yuan
    fields[37] = "9999.25"              # fallback amount, 10,000 yuan
    for index, value in (overrides or {}).items():
        fields[index] = str(value)
    return f'v_{prefix}{code}="' + "~".join(fields) + '";'


def quote_error(result, code="000001"):
    quote = result[code]
    return quote


class NormalizeCodeTests(unittest.TestCase):
    def test_supported_stock_code_families_and_prefixes(self):
        sh_codes = ("600601", "601000", "603000", "605000", "688001", "689001")
        sz_codes = ("000001", "001001", "002001", "003001", "300001", "301001")
        for code in sh_codes + sz_codes:
            with self.subTest(code=code):
                self.assertEqual(quote_adapter.normalize_code(code), code)
        self.assertEqual(quote_adapter.normalize_code("sh600601"), "600601")
        self.assertEqual(quote_adapter.normalize_code("SZ000001"), "000001")
        self.assertEqual(quote_adapter.normalize_code("  sZ300001\n"), "300001")

    def test_exchange_prefix_mismatch_is_rejected(self):
        for raw in ("sz600601", "sz688001", "sh000001", "sh300001", "sh301001"):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    quote_adapter.normalize_code(raw)

    def test_unsupported_shapes_and_markets_are_rejected(self):
        for raw in (None, "", " ", "60060", "6006010", "abc001", "000001.SZ",
                    "szsz000001", "430001", "830001", "510300", "159916", "900901"):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    quote_adapter.normalize_code(raw)


class MarketPrefixTests(unittest.TestCase):
    def test_shanghai_prefixes(self):
        for code in ("600601", "601000", "603000", "605000", "688001", "689001"):
            with self.subTest(code=code):
                self.assertEqual(quote_adapter.market_prefix(code), "sh")

    def test_shenzhen_prefixes(self):
        for code in ("000001", "001001", "002001", "003001", "300001", "301001"):
            with self.subTest(code=code):
                self.assertEqual(quote_adapter.market_prefix(code), "sz")


class ParseTencentTests(unittest.TestCase):
    def setUp(self):
        # Make future-timestamp validation deterministic and prohibit accidental
        # use of the network from any parsing test.
        self.time_patch = patch.object(quote_adapter.time, "time", return_value=OBSERVED_NOW.timestamp())
        self.time_patch.start()
        self.addCleanup(self.time_patch.stop)
        self.urlopen_patch = patch.object(
            quote_adapter, "urlopen", side_effect=AssertionError("network forbidden in parser tests")
        )
        self.urlopen_patch.start()
        self.addCleanup(self.urlopen_patch.stop)

    def parse(self, *, code="000001", prefix="sz", name="平安银行", overrides=None, requested=None):
        requested = [code] if requested is None else requested
        return quote_adapter.parse_tencent(
            make_tencent_row(code=code, prefix=prefix, name=name, overrides=overrides),
            requested,
        )

    def assert_invalid_quote(self, result, code="000001"):
        quote = quote_error(result, code)
        self.assertIsNone(quote.get("price"), quote)
        self.assertEqual(quote.get("status"), "error", quote)
        self.assertTrue(quote.get("error"), quote)
        self.assertTrue(quote.get("stale"), quote)

    def test_valid_fixture_has_expected_values(self):
        result = self.parse()
        quote = result["000001"]
        self.assertIsNone(quote["error"])
        self.assertEqual(quote["code"], "000001")
        self.assertEqual(quote["name"], "平安银行")
        self.assertEqual(quote["rawTimestamp"], FIXTURE_TIMESTAMP)
        self.assertTrue(math.isfinite(quote["price"]))
        self.assertAlmostEqual(quote["price"], 12.10)
        self.assertAlmostEqual(quote["prevClose"], 12.00)
        self.assertAlmostEqual(quote["change"], 0.10)
        self.assertAlmostEqual(quote["changePct"], 0.8333, places=4)

    def test_timestamp_is_beijing_plus_eight(self):
        quote = self.parse()["000001"]
        self.assertEqual(quote["timestamp"], "2026-12-16T15:00:00+08:00")
        parsed = datetime.fromisoformat(quote["timestamp"])
        self.assertEqual(parsed.utcoffset(), timedelta(hours=8))
        self.assertEqual(parsed, FIXTURE_DT)

    def test_chinese_name_is_preserved(self):
        quote = self.parse(name="贵州茅台")["000001"]
        self.assertEqual(quote["name"], "贵州茅台")
        self.assertNotIn("\ufffd", quote["name"])

    def test_volume_lots_are_converted_to_shares(self):
        quote = self.parse()["000001"]
        self.assertEqual(quote["volume"], 1_234_500)
        self.assertEqual(quote["volumeUnit"], "share")

    def test_amount_prefers_field35_terminal_yuan_value(self):
        quote = self.parse(overrides={35: "12.10/12345/14900000.50", 37: "1.25"})["000001"]
        self.assertEqual(quote["amount"], 14_900_000.50)
        self.assertEqual(quote["amountUnit"], "CNY")

    def test_amount_falls_back_to_field37_ten_thousand_yuan(self):
        for summary in ("", "12.10/12345/", "12.10/12345"):
            with self.subTest(summary=summary):
                quote = self.parse(overrides={35: summary, 37: "1490.125"})["000001"]
                self.assertEqual(quote["amount"], 14_901_250.0)

    def test_zero_field35_amount_is_valid_and_not_replaced(self):
        quote = self.parse(overrides={35: "12.10/0/0", 6: "0"})["000001"]
        self.assertIsNone(quote["error"])
        self.assertEqual(quote["amount"], 0)
        self.assertEqual(quote["volume"], 0)

    def test_at_least_38_fields_are_required(self):
        raw = 'v_sz000001="51~平安银行~000001~12.10~12.00";'
        result = quote_adapter.parse_tencent(raw, ["000001"])
        self.assert_invalid_quote(result)

    def test_wrong_payload_code_is_not_accepted(self):
        result = self.parse(overrides={2: "600601"})
        self.assert_invalid_quote(result)

    def test_wrong_symbol_exchange_prefix_is_not_accepted(self):
        result = self.parse(prefix="sh")
        self.assert_invalid_quote(result)

    def test_missing_requested_code_is_an_error_not_a_price(self):
        result = quote_adapter.parse_tencent("", ["000001"])
        self.assert_invalid_quote(result)

    def test_duplicate_code_in_response_is_an_error_not_last_write_wins(self):
        raw = make_tencent_row() + make_tencent_row(overrides={3: "12.15", 31: "0.15", 32: "1.25"})
        result = quote_adapter.parse_tencent(raw, ["000001"])
        self.assert_invalid_quote(result)

    def test_duplicate_requested_code_does_not_create_duplicate_result_keys(self):
        result = quote_adapter.parse_tencent(make_tencent_row(), ["000001", "000001"])
        self.assertEqual(list(result), ["000001"])
        self.assertIsNone(result["000001"]["error"])

    def test_invalid_prices_and_nan_are_never_usable(self):
        for value in ("0", "-1", "", "not-a-price", "NaN", "nan", "Infinity", "inf", "-inf", "1e309"):
            with self.subTest(value=value):
                self.assert_invalid_quote(self.parse(overrides={3: value}))

    def test_invalid_previous_close_and_non_finite_change_are_rejected(self):
        for overrides in ({4: "0"}, {4: "NaN"}, {31: "NaN"}, {32: "Infinity"}):
            with self.subTest(overrides=overrides):
                self.assert_invalid_quote(self.parse(overrides=overrides))

    def test_inconsistent_change_fields_are_rejected(self):
        for overrides in ({31: "0.20"}, {32: "2.00"}):
            with self.subTest(overrides=overrides):
                self.assert_invalid_quote(self.parse(overrides=overrides))

    def test_future_timestamp_is_not_a_valid_price(self):
        result = self.parse(overrides={30: "20261217110000"})
        self.assert_invalid_quote(result)

    def test_malformed_timestamp_is_not_a_valid_price(self):
        for value in ("", "not-a-date", "2026121615", "20260230000000"):
            with self.subTest(value=value):
                self.assert_invalid_quote(self.parse(overrides={30: value}))


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.old_cache = quote_adapter.CACHE
        self.old_last_request = quote_adapter.LAST_REQUEST
        quote_adapter.CACHE = {}
        quote_adapter.LAST_REQUEST = 0.0
        self.addCleanup(self.restore_globals)

    def restore_globals(self):
        quote_adapter.CACHE = self.old_cache
        quote_adapter.LAST_REQUEST = self.old_last_request

    @staticmethod
    def fetched_quote(code, price=12.10):
        return {code: {"code": code, "price": price, "error": None, "status": "snapshot"}}

    def test_cache_is_reused_for_ten_seconds_without_fetch(self):
        clock = iter((100.0, 100.0, 105.0))
        with patch.object(quote_adapter.time, "monotonic", side_effect=lambda: next(clock)), \
             patch.object(quote_adapter, "fetch_tencent", return_value=self.fetched_quote("000001")) as fetch:
            first = quote_adapter.snapshot(["000001"])
            second = quote_adapter.snapshot(["000001"])
        self.assertEqual(fetch.call_count, 1)
        self.assertFalse(first["cacheHit"])
        self.assertTrue(second["cacheHit"])
        self.assertEqual(second["quotes"]["000001"]["price"], 12.10)

    def test_cache_expires_after_ten_seconds_and_fetches_again(self):
        clock = iter((100.0, 100.0, 111.0, 111.0))
        fetch = patch.object(
            quote_adapter,
            "fetch_tencent",
            side_effect=(self.fetched_quote("000001", 12.10), self.fetched_quote("000001", 12.20)),
        )
        with patch.object(quote_adapter.time, "monotonic", side_effect=lambda: next(clock)), fetch as mocked:
            first = quote_adapter.snapshot(["000001"])
            second = quote_adapter.snapshot(["000001"])
        self.assertEqual(mocked.call_count, 2)
        self.assertFalse(first["cacheHit"])
        self.assertFalse(second["cacheHit"])
        self.assertEqual(second["quotes"]["000001"]["price"], 12.20)

    def test_global_three_second_limit_applies_when_codes_are_not_cached(self):
        clock = iter((100.0, 100.0, 102.0))
        with patch.object(quote_adapter.time, "monotonic", side_effect=lambda: next(clock)), \
             patch.object(quote_adapter, "fetch_tencent", return_value=self.fetched_quote("000001")) as fetch:
            quote_adapter.snapshot(["000001"])
            with self.assertRaisesRegex(ValueError, "rate limited"):
                quote_adapter.snapshot(["000002"])
        self.assertEqual(fetch.call_count, 1)

    def test_upstream_failure_does_not_return_cached_old_price(self):
        clock = iter((100.0, 100.0, 111.0))
        with patch.object(quote_adapter.time, "monotonic", side_effect=lambda: next(clock)), \
             patch.object(quote_adapter, "fetch_tencent", side_effect=(self.fetched_quote("000001"), RuntimeError("upstream down"))):
            quote_adapter.snapshot(["000001"])
            with self.assertRaisesRegex(RuntimeError, "upstream down"):
                quote_adapter.snapshot(["000001"])
        self.assertEqual(quote_adapter.CACHE["000001"]["quote"]["price"], 12.10)


class ETFQuoteTests(unittest.TestCase):
    CASES = {
        '159609': ('sz', '\u5149\u4f0fETF\u6d66\u94f6'),
        '159752': ('sz', '\u65b0\u80fd\u6e90ETF\u7533\u4e07\u83f1\u4fe1'),
        '159770': ('sz', '\u673a\u5668\u4ebaETF\u5929\u5f18'),
        '159915': ('sz', '\u521b\u4e1a\u677fETF\u6613\u65b9\u8fbe'),
        '513330': ('sh', '\u6052\u751f\u4e92\u8054\u7f51ETF\u534e\u590f'),
        '588000': ('sh', '\u79d1\u521b50ETF\u534e\u590f'),
    }

    def setUp(self):
        patcher = patch.object(quote_adapter.time, 'time', return_value=OBSERVED_NOW.timestamp())
        patcher.start()
        self.addCleanup(patcher.stop)

    def etf_row(self, code, *, prefix=None, overrides=None):
        exchange, name = self.CASES[code]
        values = {3: '0.381', 4: '0.384', 5: '0.384', 6: '38808',
                  31: '-0.003', 32: '-0.78', 33: '0.385', 34: '0.380',
                  35: '0.381/38808/1476324', 37: '148'}
        values.update(overrides or {})
        return make_tencent_row(code=code, prefix=prefix or exchange, name=name, overrides=values)

    def test_exact_six_etfs_accept_plain_and_correct_exchange_codes(self):
        self.assertEqual(set(quote_adapter.ETF_EXCHANGES), set(self.CASES))
        for code, (prefix, _) in self.CASES.items():
            with self.subTest(code=code):
                self.assertEqual(quote_adapter.normalize_code(code), code)
                self.assertEqual(quote_adapter.normalize_code(prefix.upper() + code), code)
                self.assertEqual(quote_adapter.market_prefix(code), prefix)

    def test_all_six_wrong_exchange_prefixes_are_rejected(self):
        for code, (prefix, _) in self.CASES.items():
            wrong = ('sh' if prefix == 'sz' else 'sz') + code
            with self.subTest(symbol=wrong), self.assertRaises(ValueError):
                quote_adapter.normalize_code(wrong)

    def test_other_etf_or_index_prefixes_stay_closed(self):
        for code in ('159001', '159608', '159610', '159753', '159771', '159916',
                     '510300', '513331', '588001', 'sh000001', 'sh000300', 'sz399006'):
            with self.subTest(code=code), self.assertRaises(ValueError):
                quote_adapter.normalize_code(code)

    def test_batch_parser_preserves_each_etf_identity_and_name(self):
        raw = '\n'.join(self.etf_row(code) for code in self.CASES)
        results = quote_adapter.parse_tencent(raw, list(self.CASES))
        self.assertEqual(set(results), set(self.CASES))
        for code, (_, name) in self.CASES.items():
            with self.subTest(code=code):
                self.assertIsNone(results[code]['error'])
                self.assertEqual(results[code]['name'], name)
                self.assertEqual(results[code]['code'], code)
                self.assertEqual(results[code]['timestamp'], FIXTURE_DT.isoformat())

    def test_etf_three_decimal_price_and_delta_are_not_rounded_to_cents(self):
        quote = quote_adapter.parse_tencent(self.etf_row('159609'), ['159609'])['159609']
        self.assertEqual(quote['price'], 0.381)
        self.assertEqual(quote['prevClose'], 0.384)
        self.assertEqual(quote['change'], -0.003)
        self.assertEqual(quote['low'], 0.380)
        self.assertEqual(quote['high'], 0.385)

    def test_etf_lots_become_units_using_existing_share_contract(self):
        quote = quote_adapter.parse_tencent(self.etf_row('159609'), ['159609'])['159609']
        self.assertEqual(quote['volume'], 3_880_800)
        self.assertEqual(quote['volumeUnit'], 'share')
        self.assertEqual(quote['amount'], 1_476_324)
        self.assertGreaterEqual(quote['amount'] / quote['volume'], quote['low'])
        self.assertLessEqual(quote['amount'] / quote['volume'], quote['high'])

    def test_wrong_exchange_response_is_error_even_when_code_matches(self):
        for code, (prefix, _) in self.CASES.items():
            wrong = 'sh' if prefix == 'sz' else 'sz'
            quote = quote_adapter.parse_tencent(self.etf_row(code, prefix=wrong), [code])[code]
            with self.subTest(code=code):
                self.assertIsNone(quote['price'])
                self.assertEqual(quote['status'], 'error')

    def test_sh000001_index_is_never_ping_an_bank_quote(self):
        index = make_tencent_row(prefix='sh', name='Shanghai Composite')
        quote = quote_adapter.parse_tencent(index, ['000001'])['000001']
        self.assertIsNone(quote['price'])
        self.assertEqual(quote['status'], 'error')
        bank = quote_adapter.parse_tencent(make_tencent_row(), ['000001'])['000001']
        self.assertIsNone(bank['error'])
        self.assertEqual(bank['price'], 12.10)

    def test_direct_parser_does_not_bypass_fund_allowlist(self):
        raw = make_tencent_row(code='510300', prefix='sh', name='Not allowlisted')
        quote = quote_adapter.parse_tencent(raw, ['510300'])['510300']
        self.assertIsNone(quote['price'])
        self.assertEqual(quote['status'], 'error')

    def test_fetch_refuses_wrong_prefix_before_any_network_request(self):
        with patch.object(quote_adapter, 'urlopen') as request:
            for symbol in ('sh000001', 'sz513330', 'sh159609', 'sh510300'):
                with self.subTest(symbol=symbol), self.assertRaises(ValueError):
                    quote_adapter.fetch_tencent([symbol])
            request.assert_not_called()

    def test_fetch_routes_etfs_to_precise_exchange_and_decodes_gb18030(self):
        from unittest.mock import MagicMock
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.read.return_value = '\n'.join(self.etf_row(code) for code in self.CASES).encode('gb18030')
        with patch.object(quote_adapter, 'urlopen', return_value=response) as request:
            result = quote_adapter.fetch_tencent(list(self.CASES))
        self.assertEqual(request.call_args.args[0].full_url,
                         'https://qt.gtimg.cn/q=sz159609,sz159752,sz159770,sz159915,sh513330,sh588000')
        for code, (_, name) in self.CASES.items():
            with self.subTest(code=code):
                self.assertIsNone(result[code]['error'])
                self.assertEqual(result[code]['name'], name)


class HistoryParserTests(unittest.TestCase):
    def _payload(self, code, series_key):
        prefix = quote_adapter.market_prefix(code)
        symbol = prefix + code
        rows = []
        cursor = datetime(2026, 11, 18).date()
        n = 0
        while n < 21:
            if cursor.weekday() < 5:
                opened = 10 + n * .1
                closed = opened + .2
                rows.append([cursor.isoformat(), f'{opened:.2f}', f'{closed:.2f}', f'{closed+.1:.2f}', f'{opened-.1:.2f}', str(123+n)])
                n += 1
            cursor += timedelta(days=1)
        rows.append(['2026-12-17','12.10','12.30','12.40','12.00','789'])  # current day excluded
        return json.dumps({'code':0,'data':{symbol:{series_key:rows}}})

    def test_stocks_use_qfq_signal_bars_and_exclude_current_day(self):
        result=quote_adapter.parse_tencent_history(self._payload('300274','qfqday'),'300274',30,'2026-12-17')
        self.assertIsNone(result['error'])
        self.assertEqual(result['priceBasis'],'qfq-indicator-only')
        self.assertTrue(result['signalOnly'])
        self.assertEqual(len(result['bars']),21)
        self.assertEqual(result['bars'][-1]['date'],'2026-12-16')
        self.assertEqual(result['bars'][0]['open'],10)
        self.assertEqual(result['bars'][0]['close'],10.2)
        self.assertEqual(result['bars'][0]['volume'],12300)

    def test_etf_prefers_raw_day_and_falls_back_to_qfqday(self):
        raw=quote_adapter.parse_tencent_history(self._payload('159609','day'),'159609',30,'2026-12-17')
        adjusted=quote_adapter.parse_tencent_history(self._payload('159915','qfqday'),'159915',30,'2026-12-17')
        self.assertEqual(raw['priceBasis'],'unadjusted-etf-daily')
        self.assertEqual(adjusted['priceBasis'],'qfq-indicator-only')
        self.assertEqual(len(raw['bars']),21)
        self.assertEqual(adjusted['bars'][-1]['date'],'2026-12-16')

    def test_history_rejects_future_only_and_malformed_ohlc(self):
        future=json.dumps({'code':0,'data':{'sz159609':{'day':[['2026-12-17','1','1','1','1','1']]}}})
        result=quote_adapter.parse_tencent_history(future,'159609',30,'2026-12-17')
        self.assertEqual(result['bars'],[])
        self.assertIn('fewer than 20',result['error'])
        bad=json.dumps({'code':0,'data':{'sz159609':{'day':[['2026-12-16','10','10','9','11','1']]}}})
        self.assertEqual(quote_adapter.parse_tencent_history(bad,'159609',30,'2026-12-17')['bars'],[])

    def test_invalid_history_codes_and_counts_rejected(self):
        with self.assertRaises(ValueError): quote_adapter.fetch_tencent_history(['sh000001'],30,'2026-12-17')
        with self.assertRaises(ValueError): quote_adapter.fetch_tencent_history(['300274'],10,'2026-12-17')


class HistoricalSnapshotTests(unittest.TestCase):
    def setUp(self):
        self.old_cache = quote_adapter.HISTORY_CACHE
        self.old_last = quote_adapter.LAST_HISTORY_REQUEST
        self.old_inflight = quote_adapter.HISTORY_IN_FLIGHT
        quote_adapter.HISTORY_CACHE = {}
        quote_adapter.LAST_HISTORY_REQUEST = 0.0
        quote_adapter.HISTORY_IN_FLIGHT = None
        self.addCleanup(self.restore_globals)
        # Catch accidental upstream access even when worker exceptions are serialized.
        network_patch = patch.object(quote_adapter, 'urlopen', side_effect=AssertionError('offline test'))
        self.network = network_patch.start()
        self.addCleanup(network_patch.stop)
        self.addCleanup(self.network.assert_not_called)

    def restore_globals(self):
        quote_adapter.HISTORY_CACHE = self.old_cache
        quote_adapter.LAST_HISTORY_REQUEST = self.old_last
        quote_adapter.HISTORY_IN_FLIGHT = self.old_inflight

    @staticmethod
    def valid(code):
        return {'code': code, 'source': 'tencent-kline', 'priceBasis': 'qfq-indicator-only',
                'signalOnly': True, 'bars': [{'date': f'2026-11-{i:02d}', 'open': 10.0,
                'high': 11.0, 'low': 9.0, 'close': 10.0, 'volume': 100.0}
                for i in range(1, 22)], 'error': None}

    def test_partial_failure_is_reported_and_never_cached_or_retried_as_stale(self):
        good = self.valid('300274')
        failed = quote_adapter._history_error('300682', 'upstream timed out')
        clock = iter([100.0, 101.0, 105.0, 106.0])
        today = datetime.now(quote_adapter.SHANGHAI).date().isoformat()
        with patch.object(quote_adapter.time, 'monotonic', side_effect=lambda: next(clock)), \
             patch.object(quote_adapter, 'fetch_tencent_history', side_effect=[
                 {'300274': good, '300682': failed}, {'300682': failed}
             ]) as fetch:
            first = quote_adapter.historical_snapshot(['300274', '300682'], 30)
            self.assertFalse(first['ok'])
            self.assertIn('upstream timed out', first['error'])
            self.assertEqual(first['history']['300682']['bars'], [])
            self.assertIn((today, 30, '300274'), quote_adapter.HISTORY_CACHE)
            self.assertNotIn((today, 30, '300682'), quote_adapter.HISTORY_CACHE)
            second = quote_adapter.historical_snapshot(['300274', '300682'], 30)
        self.assertEqual(fetch.call_count, 2)
        self.assertEqual(fetch.call_args_list[1].args[0], ['300682'])
        self.assertTrue(second['history']['300274']['bars'])
        self.assertEqual(second['history']['300682']['bars'], [])

    def test_unexpected_upstream_payload_cannot_pollute_cache(self):
        with patch.object(quote_adapter.time, 'monotonic', return_value=100.0), \
             patch.object(quote_adapter, 'fetch_tencent_history', return_value={'300274': {'bars': self.valid('300274')['bars']}}):
            response = quote_adapter.historical_snapshot(['300274'], 30)
        self.assertFalse(response['ok'])
        self.assertIn('omitted or mismatched', response['history']['300274']['error'])
        self.assertEqual(quote_adapter.HISTORY_CACHE, {})

    def test_shared_pool_caps_parallel_upstream_work_at_four(self):
        import threading
        active = 0
        maximum = 0
        guard = threading.Lock()
        gate = threading.Event()
        def worker(code, count, today):
            nonlocal active, maximum
            with guard:
                active += 1
                maximum = max(maximum, active)
            gate.wait(2)
            with guard:
                active -= 1
            return self.valid(code)
        result_holder = {}
        def run_batch():
            result_holder.update(quote_adapter.fetch_tencent_history(
                ['300274','300682','600703','000001','300001','600001','601001','603001','605001'],
                30, '2026-12-17'))
        with patch.object(quote_adapter, '_fetch_history_code', side_effect=worker):
            future = threading.Thread(target=run_batch)
            future.start()
            # Wait until all worker slots are occupied without depending on network.
            import time
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                with guard:
                    if maximum == quote_adapter.HISTORY_WORKERS:
                        break
                time.sleep(.005)
            gate.set()
            future.join(3)
        result = result_holder
        self.assertFalse(future.is_alive())
        self.assertEqual(maximum, 4)
        self.assertEqual(len(result), 9)
        self.assertTrue(all(not item['error'] for item in result.values()))

    def test_quote_metadata_lock_is_available_while_history_network_call_blocks(self):
        import threading
        entered, release = threading.Event(), threading.Event()
        def blocked(codes, count, today):
            entered.set()
            release.wait(2)
            return {code: self.valid(code) for code in codes}
        with patch.object(quote_adapter.time, 'monotonic', return_value=100.0), \
             patch.object(quote_adapter, 'fetch_tencent_history', side_effect=blocked):
            thread = threading.Thread(target=lambda: quote_adapter.historical_snapshot(['300274'], 30))
            thread.start()
            self.assertTrue(entered.wait(1))
            acquired = quote_adapter.LOCK.acquire(timeout=.2)
            if acquired:
                quote_adapter.LOCK.release()
            release.set()
            thread.join(2)
        self.assertTrue(acquired, 'history network I/O held the quote lock')
        self.assertFalse(thread.is_alive())

    def test_cache_hit_is_reorder_and_subset_safe_and_detached(self):
        with patch.object(quote_adapter.time, 'monotonic', return_value=100.0), \
             patch.object(quote_adapter, 'fetch_tencent_history', return_value={
                 code: self.valid(code) for code in ['300274', '300682']}) as fetch:
            first = quote_adapter.historical_snapshot(['300274', '300682'])
            first['history']['300274']['bars'][0]['close'] = 999
            second = quote_adapter.historical_snapshot(['300682', '300274', '300274'])
            third = quote_adapter.historical_snapshot(['300274'])
            second['history']['300274']['bars'].clear()
            fourth = quote_adapter.historical_snapshot(['300274'])
        self.assertEqual(fetch.call_count, 1)
        self.assertTrue(second['cacheHit'])
        self.assertTrue(third['cacheHit'])
        self.assertEqual(fourth['history']['300274']['bars'][0]['close'], 10)

    def test_expired_success_is_not_returned_on_failure_and_not_refreshed(self):
        clock = MagicMock(return_value=100.0)
        with patch.object(quote_adapter.time, 'monotonic', clock), \
             patch.object(quote_adapter, 'fetch_tencent_history', return_value={'300274': self.valid('300274')}) as fetch:
            quote_adapter.historical_snapshot(['300274'])
            old = next(iter(quote_adapter.HISTORY_CACHE.values()))
            clock.return_value = 100 + quote_adapter.HISTORY_CACHE_TTL
            fetch.return_value = {'300274': quote_adapter._history_error('300274', 'timeout')}
            response = quote_adapter.historical_snapshot(['300274'])
        self.assertFalse(response['ok'])
        self.assertEqual(response['history']['300274']['bars'], [])
        self.assertEqual(old['time'], 100.0)
        self.assertEqual(quote_adapter.HISTORY_CACHE, {})

    def test_count_and_beijing_day_are_cache_boundaries(self):
        class Clock(datetime):
            current = datetime(2026, 12, 17, 15, tzinfo=quote_adapter.SHANGHAI)
            @classmethod
            def now(cls, tz=None):
                return cls.current.astimezone(tz)
        clock = MagicMock(return_value=100.0)
        with patch.object(quote_adapter, 'datetime', Clock), \
             patch.object(quote_adapter.time, 'monotonic', clock), \
             patch.object(quote_adapter, 'fetch_tencent_history', return_value={'300274': self.valid('300274')}) as fetch:
            quote_adapter.historical_snapshot(['300274'], 30)
            clock.return_value = 104
            quote_adapter.historical_snapshot(['300274'], 40)
            Clock.current += timedelta(days=1)
            clock.return_value = 108
            quote_adapter.historical_snapshot(['300274'], 30)
        self.assertEqual(fetch.call_count, 3)
        self.assertEqual(fetch.call_args.args, (['300274'], 30, '2026-12-18'))
        self.assertEqual(set(quote_adapter.HISTORY_CACHE), {('2026-12-18', 30, '300274')})

    def test_failed_admission_consumes_rate_limit_and_resets_inflight(self):
        clock = MagicMock(return_value=100.0)
        with patch.object(quote_adapter.time, 'monotonic', clock), \
             patch.object(quote_adapter, 'fetch_tencent_history', side_effect=RuntimeError('down')) as fetch:
            with self.assertRaisesRegex(RuntimeError, 'down'):
                quote_adapter.historical_snapshot(['300274'])
            self.assertIsNone(quote_adapter.HISTORY_IN_FLIGHT)
            clock.return_value = 102.9
            with self.assertRaisesRegex(ValueError, 'rate limited'):
                quote_adapter.historical_snapshot(['300682'])
            clock.return_value = 103
            with self.assertRaisesRegex(RuntimeError, 'down'):
                quote_adapter.historical_snapshot(['300274'])
        self.assertEqual(fetch.call_count, 2)
        self.assertEqual(quote_adapter.HISTORY_CACHE, {})

    def test_identical_inflight_callers_share_one_batch_and_do_not_hold_locks(self):
        entered, release, joined = threading.Event(), threading.Event(), threading.Event()
        class ObservedFuture(quote_adapter.Future):
            def result(self, timeout=None):
                joined.set()
                return super().result(timeout)
        def blocked(codes, count, today):
            entered.set()
            if not release.wait(3):
                raise RuntimeError('test release timeout')
            return {code: self.valid(code) for code in codes}
        with patch.object(quote_adapter, 'Future', ObservedFuture), \
             patch.object(quote_adapter, 'fetch_tencent_history', side_effect=blocked) as fetch, \
             ThreadPoolExecutor(max_workers=2) as callers:
            leader = callers.submit(quote_adapter.historical_snapshot, ['300274', '300682'])
            try:
                self.assertTrue(entered.wait(1))
                follower = callers.submit(quote_adapter.historical_snapshot, ['300682', '300274'])
                self.assertTrue(joined.wait(1))
                with self.assertRaisesRegex(ValueError, 'rate limited'):
                    quote_adapter.historical_snapshot(['600703'])
                acquired = quote_adapter.HISTORY_LOCK.acquire(timeout=.2)
                self.assertTrue(acquired)
                if acquired:
                    quote_adapter.HISTORY_LOCK.release()
            finally:
                release.set()
            first, second = leader.result(2), follower.result(2)
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(first, second)
        first['history']['300274']['bars'].clear()
        self.assertEqual(len(second['history']['300274']['bars']), 21)
        self.assertIsNone(quote_adapter.HISTORY_IN_FLIGHT)

    def test_history_network_does_not_block_quote_fetch(self):
        entered, release = threading.Event(), threading.Event()
        def blocked(codes, count, today):
            entered.set()
            release.wait(3)
            return {code: self.valid(code) for code in codes}
        with patch.object(quote_adapter, 'CACHE', {}), \
             patch.object(quote_adapter, 'LAST_REQUEST', 0.0), \
             patch.object(quote_adapter, 'QUOTE_IN_FLIGHT', None), \
             patch.object(quote_adapter, 'fetch_tencent', return_value=SnapshotTests.fetched_quote('000001')), \
             patch.object(quote_adapter, 'fetch_tencent_history', side_effect=blocked), \
             ThreadPoolExecutor(max_workers=2) as callers:
            history = callers.submit(quote_adapter.historical_snapshot, ['300274'])
            try:
                self.assertTrue(entered.wait(1))
                quote = callers.submit(quote_adapter.snapshot, ['000001']).result(.5)
                self.assertTrue(quote['ok'])
                self.assertFalse(history.done())
            finally:
                release.set()
            history.result(2)

    def test_deadline_returns_no_bars_and_late_workers_cannot_write_cache(self):
        entered, release, finished = threading.Event(), threading.Event(), threading.Event()
        def worker(code, count, today):
            entered.set()
            release.wait(3)
            finished.set()
            return self.valid(code)
        with patch.object(quote_adapter, '_fetch_history_code', side_effect=worker), \
             patch.object(quote_adapter, 'HISTORY_BATCH_TIMEOUT', .1):
            try:
                response = quote_adapter.historical_snapshot(['300274'])
                self.assertTrue(entered.is_set())
                self.assertFalse(response['ok'])
                self.assertIn('deadline exceeded', response['error'])
                self.assertEqual(response['history']['300274']['bars'], [])
                self.assertEqual(quote_adapter.HISTORY_CACHE, {})
            finally:
                release.set()
            self.assertTrue(finished.wait(1))
        self.assertEqual(quote_adapter.HISTORY_CACHE, {})

    def test_cancelled_pending_work_never_reaches_upstream(self):
        # Occupy every shared worker so the admitted batch remains queued.
        release = threading.Event()
        barrier = threading.Barrier(quote_adapter.HISTORY_WORKERS + 1)
        def occupy():
            barrier.wait(2)
            release.wait(3)
        occupied = [quote_adapter.HISTORY_POOL.submit(occupy) for _ in range(quote_adapter.HISTORY_WORKERS)]
        barrier.wait(2)
        with patch.object(quote_adapter, '_fetch_history_code') as worker, \
             patch.object(quote_adapter, 'HISTORY_BATCH_TIMEOUT', .05):
            try:
                response = quote_adapter.historical_snapshot(['300274', '300682'])
                self.assertFalse(response['ok'])
            finally:
                release.set()
                for task in occupied:
                    task.result(2)
            # A FIFO sentinel observes queued cancelled jobs being drained.
            quote_adapter.HISTORY_POOL.submit(lambda: None).result(2)
            worker.assert_not_called()
        self.assertEqual(quote_adapter.HISTORY_CACHE, {})

    def test_cache_memory_is_bounded(self):
        today = datetime.now(quote_adapter.SHANGHAI).date().isoformat()
        quote_adapter.HISTORY_CACHE = {(today, 30, f'{i:06d}'): {
            'time': 100, 'fetchedAt': '2026-12-17T00:00:00+00:00', 'history': {}}
            for i in range(quote_adapter.HISTORY_CACHE_MAX)}
        with patch.object(quote_adapter.time, 'monotonic', return_value=100), \
             patch.object(quote_adapter, 'fetch_tencent_history', return_value={'300274': self.valid('300274')}):
            quote_adapter.historical_snapshot(['300274'])
        self.assertEqual(len(quote_adapter.HISTORY_CACHE), quote_adapter.HISTORY_CACHE_MAX)

    def test_inflight_failure_is_shared_and_never_published_to_cache(self):
        entered, release, joined = threading.Event(), threading.Event(), threading.Event()
        class ObservedFuture(quote_adapter.Future):
            def result(self, timeout=None):
                joined.set()
                return super().result(timeout)
        def blocked(*args):
            entered.set()
            release.wait(3)
            raise RuntimeError('offline upstream down')
        with patch.object(quote_adapter, 'Future', ObservedFuture), \
             patch.object(quote_adapter, 'fetch_tencent_history', side_effect=blocked) as fetch, \
             ThreadPoolExecutor(max_workers=2) as callers:
            first = callers.submit(quote_adapter.historical_snapshot, ['300274'])
            try:
                self.assertTrue(entered.wait(1))
                second = callers.submit(quote_adapter.historical_snapshot, ['300274'])
                self.assertTrue(joined.wait(1))
            finally:
                release.set()
            for call in (first, second):
                with self.assertRaisesRegex(RuntimeError, 'offline upstream down'):
                    call.result(2)
        self.assertEqual(fetch.call_count, 1)
        self.assertIsNone(quote_adapter.HISTORY_IN_FLIGHT)
        self.assertEqual(quote_adapter.HISTORY_CACHE, {})

    def test_error_items_cannot_smuggle_bars_into_response_or_cache(self):
        bad = self.valid('300274')
        bad['error'] = 'fewer than 21 bars for strategy'
        with patch.object(quote_adapter.time, 'monotonic', return_value=100), \
             patch.object(quote_adapter, 'fetch_tencent_history', return_value={'300274': bad}):
            result = quote_adapter.historical_snapshot(['300274'])
        self.assertFalse(result['ok'])
        self.assertEqual(result['history']['300274']['bars'], [])
        self.assertEqual(quote_adapter.HISTORY_CACHE, {})


class HistoryFetchOfflineTests(unittest.TestCase):
    def response(self, raw, status=200):
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = status
        response.read.return_value = raw
        return response

    def test_route_deduplicate_and_read_limits(self):
        fixture = HistoryParserTests()._payload('159609', 'day').encode()
        response = self.response(fixture)
        with patch.object(quote_adapter, 'urlopen', return_value=response) as network:
            result = quote_adapter.fetch_tencent_history(['159609', 'sz159609'], 30, '2026-12-17')
        self.assertEqual(network.call_count, 1)
        self.assertIn('param=sz159609,day,,,30,qfq', network.call_args.args[0].full_url)
        self.assertEqual(network.call_args.kwargs['timeout'], quote_adapter.HISTORY_TIMEOUT)
        response.read.assert_called_once_with(300_001)
        self.assertEqual(result['159609']['priceBasis'], 'unadjusted-etf-daily')

    def test_invalid_requests_do_not_touch_network(self):
        cases = [([], 30, '2026-12-17'), (['300274'] * 31, 30, '2026-12-17'),
                 (['sh000001'], 30, '2026-12-17'), (['300274'], 30.0, '2026-12-17'),
                 (['300274'], 19, '2026-12-17'), (['300274'], 61, '2026-12-17'),
                 (['300274'], 30, '2026-02-30')]
        with patch.object(quote_adapter, 'urlopen') as network:
            for codes, count, today in cases:
                with self.subTest(codes=codes, count=count, today=today), self.assertRaises(ValueError):
                    quote_adapter.fetch_tencent_history(codes, count, today)
        network.assert_not_called()

    def test_timeout_http_decode_oversize_and_malformed_json_fail_closed(self):
        cases = [TimeoutError('offline timeout'), self.response(b'{}', status=503),
                 self.response(b'x' * 300_001), self.response(b'\xff'),
                 self.response(b'not-json'), self.response(b'null'), self.response(b'[]'),
                 self.response(b'{"code":0,"data":null}'),
                 self.response(b'{"code":0,"data":{"sz300274":{"qfqday":[]}}}')]
        for case in cases:
            with self.subTest(case=case):
                kwargs = {'side_effect': case} if isinstance(case, Exception) else {'return_value': case}
                with patch.object(quote_adapter, 'urlopen', **kwargs) as network:
                    result = quote_adapter.fetch_tencent_history(['300274'], 30, '2026-12-17')
                self.assertEqual(network.call_count, 1, 'failures must not trigger implicit retries')
                self.assertTrue(result['300274']['error'])
                self.assertEqual(result['300274']['bars'], [])

    def test_bad_symbol_does_not_discard_good_symbol(self):
        valid = self.response(HistoryParserTests()._payload('159609', 'day').encode())
        def network(request, **kwargs):
            if 'sz159609' in request.full_url:
                return valid
            raise TimeoutError('offline')
        with patch.object(quote_adapter, 'urlopen', side_effect=network) as fetch:
            result = quote_adapter.fetch_tencent_history(['159609', '300274'], 30, '2026-12-17')
        self.assertEqual(fetch.call_count, 2)
        self.assertIsNone(result['159609']['error'])
        self.assertEqual(result['300274']['bars'], [])
        self.assertIn('TimeoutError', result['300274']['error'])


class QuoteConcurrencyTests(unittest.TestCase):
    def test_quote_io_releases_metadata_lock_and_identical_callers_coalesce(self):
        entered, release, joined = threading.Event(), threading.Event(), threading.Event()
        class ObservedFuture(quote_adapter.Future):
            def result(self, timeout=None):
                joined.set()
                return super().result(timeout)
        def fetch(codes):
            entered.set()
            release.wait(3)
            return SnapshotTests.fetched_quote('000001')
        with patch.object(quote_adapter, 'Future', ObservedFuture), \
             patch.object(quote_adapter, 'CACHE', {}), \
             patch.object(quote_adapter, 'LAST_REQUEST', 0.0), \
             patch.object(quote_adapter, 'QUOTE_IN_FLIGHT', None), \
             patch.object(quote_adapter, 'fetch_tencent', side_effect=fetch) as network, \
             ThreadPoolExecutor(max_workers=2) as callers:
            first = callers.submit(quote_adapter.snapshot, ['000001'])
            try:
                self.assertTrue(entered.wait(1))
                second = callers.submit(quote_adapter.snapshot, ['000001'])
                self.assertTrue(joined.wait(1))
                acquired = quote_adapter.LOCK.acquire(timeout=.2)
                if acquired:
                    quote_adapter.LOCK.release()
                self.assertTrue(acquired)
                with self.assertRaisesRegex(ValueError, 'rate limited'):
                    quote_adapter.snapshot(['000002'])
            finally:
                release.set()
            self.assertEqual(first.result(2), second.result(2))
            self.assertEqual(network.call_count, 1)
            self.assertIsNone(quote_adapter.QUOTE_IN_FLIGHT)


if __name__ == '__main__':
    unittest.main()
