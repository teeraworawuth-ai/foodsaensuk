# -*- coding: utf-8 -*-
"""
Weekly Market Benchmark Updater for ครัวแสนสุข (FoodSaensuk)
------------------------------------------------------------
Updates `market_benchmarks.json` and `market_benchmarks.js` safely:
1. Preserves all manual/local quotes and existing history (keeps last 26 snapshots ~6 months).
2. Attempts optional fetch from Thailand Ministry of Commerce / public wholesale sources
   when `--fetch` is passed. Never overwrites existing valid prices with empty/erroneous values
   or wild outliers (> ±60% sanity guard unless `--force`).
3. Recomputes real `change_percent` and `prev_price` / `prev_date` from the prior snapshot.
4. Supports importing a supplier CSV/JSON file (`--import-file quotes.json`).
5. Emits both `market_benchmarks.json` (for HTTP fetch) and `market_benchmarks.js`
   (for offline / file:// protocol compatibility).

Usage:
  python scripts/update_market_benchmarks.py --recalc
  python scripts/update_market_benchmarks.py --fetch
  python scripts/update_market_benchmarks.py --import-file quotes.json
"""

import argparse
import datetime
import json
import os
import re
import sys
import urllib.error
import urllib.request

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JSON_PATH = os.path.join(ROOT_DIR, 'market_benchmarks.json')
JS_PATH = os.path.join(ROOT_DIR, 'market_benchmarks.js')
MAX_HISTORY = 26  # ~6 months of weekly snapshots

# Optional mapping to DIT / MOC keywords for automated weekly scraping/API matching
DIT_KEYWORDS = {
    'RM_PORK_BELLY': ['หมูสามชั้น', 'สุกรชำแหละ สามชั้น'],
    'RM_PORK_MINCED': ['หมูบด', 'เนื้อสุกรบด'],
    'RM_PORK_SLICED': ['สันนอก', 'เนื้อแดง สะโพก'],
    'RM_PORK_CARTILAGE': ['ซี่โครงหมู', 'ซี่โครงอ่อน'],
    'RM_CHICKEN_MEAT': ['อกไก่', 'สะโพกไก่'],
    'RM_CHICKEN_WINGS': ['ปีกไก่กลาง', 'ปีกไก่'],
    'RM_CHICKEN_FEET': ['ตีนไก่', 'ขาไก่'],
    'RM_EGG_FRESH': ['ไข่ไก่ เบอร์ 2'],
    'RM_SHRIMP_WHITE': ['กุ้งขาว'],
    'RM_SQUID_BANANA': ['ปลาหมึกกล้วย'],
    'RM_CABBAGE': ['กะหล่ำปลี'],
    'RM_KALE': ['คะน้า'],
    'RM_MORNING_GLORY': ['ผักบุ้งจีน'],
    'RM_WATER_MIMOSA': ['ผักกระเฉด'],
    'RM_MUSHROOM_STRAW': ['เห็ดฟาง'],
    'RM_FRYING_OIL_PORTION': ['น้ำมันปาล์ม'],
}


def load_benchmarks():
    if not os.path.exists(JSON_PATH):
        raise FileNotFoundError(f'Missing {JSON_PATH}')
    with open(JSON_PATH, 'r', encoding='utf-8') as f:
        return json.load(f)


def save_benchmarks(data):
    with open(JSON_PATH, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write('\n')
    with open(JS_PATH, 'w', encoding='utf-8') as f:
        f.write('// Auto-generated from market_benchmarks.json — do not edit manually\n')
        f.write('window.MARKET_BENCHMARKS = ')
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write(';\n')


def round2(n):
    return round(float(n), 2)


def recompute_item_stats(item):
    hist = item.get('history') or []
    # Deduplicate by date keeping latest value, sort ascending
    by_date = {}
    for pt in hist:
        if pt and pt.get('date') and pt.get('price') is not None:
            by_date[str(pt['date'])] = round2(pt['price'])
    sorted_pts = [{'date': d, 'price': by_date[d]} for d in sorted(by_date.keys())][-MAX_HISTORY:]
    item['history'] = sorted_pts

    cur_price = item.get('price')
    if sorted_pts:
        latest = sorted_pts[-1]
        if cur_price is None:
            cur_price = latest['price']
            item['price'] = cur_price
        if len(sorted_pts) >= 2:
            prev = sorted_pts[-2]
            item['prev_price'] = prev['price']
            item['prev_date'] = prev['date']
            if prev['price'] and prev['price'] > 0:
                item['change_percent'] = round(((float(cur_price) - float(prev['price'])) / float(prev['price'])) * 100.0, 1)
            else:
                item['change_percent'] = 0.0
        else:
            item['prev_price'] = cur_price
            item['prev_date'] = latest['date']
            item['change_percent'] = 0.0
    else:
        item['change_percent'] = 0.0


def apply_price_update(item, new_price, today_str, source=None, source_url=None,
                       min_p=None, max_p=None, confidence=None, force=False):
    new_price = round2(new_price)
    if new_price <= 0:
        return False, 'non-positive price'
    old_price = item.get('price')
    if not force and old_price and old_price > 0:
        pct = abs(new_price - float(old_price)) / float(old_price) * 100.0
        if pct > 60.0:
            return False, f'outlier rejected ({old_price} -> {new_price}, {pct:.1f}% > 60%)'

    item['price'] = new_price
    if min_p is not None and min_p > 0:
        item['min'] = round2(min_p)
    if max_p is not None and max_p > 0:
        item['max'] = round2(max_p)
    if source:
        item['source'] = source
    if source_url:
        item['source_url'] = source_url
    if confidence:
        item['confidence'] = confidence
    item['updated_at'] = today_str

    hist = item.setdefault('history', [])
    hist = [h for h in hist if h.get('date') != today_str]
    hist.append({'date': today_str, 'price': new_price})
    item['history'] = hist
    recompute_item_stats(item)
    return True, 'updated'


def try_fetch_moc_api(today_str):
    """
    Best-effort check against Thailand MOC Open Data public GIS price endpoint.
    Returns dict: { rm_id: { price, min, max, source, source_url } }.
    Fails gracefully without aborting the workflow if offline or endpoint changes.
    """
    api_url = os.environ.get('MOC_PRICE_API_URL', '').strip()
    api_key = os.environ.get('MOC_API_KEY', '').strip()
    if not api_url:
        print('[info] MOC_PRICE_API_URL not set; skipping remote API fetch.')
        return {}

    headers = {'User-Agent': 'FoodSaensuk-MarketSync/1.0'}
    if api_key:
        headers['Authorization'] = f'Bearer {api_key}'

    req = urllib.request.Request(api_url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            payload = json.loads(resp.read().decode('utf-8', errors='replace'))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
        print(f'[warn] Remote fetch failed safely: {e}')
        return {}

    rows = payload if isinstance(payload, list) else (payload.get('data') or payload.get('results') or [])
    updates = {}
    for rm_id, kws in DIT_KEYWORDS.items():
        for row in rows:
            name = str(row.get('product_name') or row.get('name') or '')
            if any(re.search(re.escape(kw), name) for kw in kws):
                p_min = row.get('price_min') or row.get('min_price')
                p_max = row.get('price_max') or row.get('max_price')
                p_avg = row.get('price_avg') or row.get('price')
                if p_avg is None and p_min is not None and p_max is not None:
                    p_avg = (float(p_min) + float(p_max)) / 2.0
                if p_avg is not None:
                    updates[rm_id] = {
                        'price': float(p_avg),
                        'min': float(p_min) if p_min is not None else None,
                        'max': float(p_max) if p_max is not None else None,
                        'source': 'กรมการค้าภายใน (MOC API)',
                        'source_url': 'https://pricelist.dit.go.th/main_price.php',
                        'confidence': 'web_verified',
                    }
                    break
    return updates


def main():
    parser = argparse.ArgumentParser(description='Update FoodSaensuk weekly market benchmarks')
    parser.add_argument('--recalc', action='store_true', help='Recompute trend percentages and regenerate JS bundle')
    parser.add_argument('--fetch', action='store_true', help='Attempt automated fetch from configured MOC/DIT API')
    parser.add_argument('--import-file', help='Path to JSON file with { rm_id: { price, min?, max?, source?, source_url? } }')
    parser.add_argument('--date', help='Override update date (YYYY-MM-DD)')
    parser.add_argument('--force', action='store_true', help='Bypass ±60% outlier guard')
    args = parser.parse_args()

    tz_bkk = datetime.timezone(datetime.timedelta(hours=7))
    now_bkk = datetime.datetime.now(tz_bkk)
    today_str = args.date or now_bkk.strftime('%Y-%m-%d')
    next_sync_str = (datetime.date.fromisoformat(today_str) + datetime.timedelta(days=7)).isoformat()

    data = load_benchmarks()
    items = data.get('items', {})
    updated_count = 0
    skipped = []

    if args.fetch:
        fetched = try_fetch_moc_api(today_str)
        for rm_id, upd in fetched.items():
            if rm_id in items:
                ok, msg = apply_price_update(
                    items[rm_id], upd['price'], today_str,
                    source=upd.get('source'), source_url=upd.get('source_url'),
                    min_p=upd.get('min'), max_p=upd.get('max'),
                    confidence=upd.get('confidence', 'web_verified'),
                    force=args.force
                )
                if ok:
                    updated_count += 1
                else:
                    skipped.append((rm_id, msg))

    if args.import_file:
        with open(args.import_file, 'r', encoding='utf-8') as f:
            incoming = json.load(f)
        for rm_id, upd in incoming.items():
            if rm_id not in items:
                skipped.append((rm_id, 'unknown rm_id'))
                continue
            price = upd if isinstance(upd, (int, float)) else upd.get('price')
            ok, msg = apply_price_update(
                items[rm_id], price, today_str,
                source=upd.get('source') if isinstance(upd, dict) else None,
                source_url=upd.get('source_url') if isinstance(upd, dict) else None,
                min_p=upd.get('min') if isinstance(upd, dict) else None,
                max_p=upd.get('max') if isinstance(upd, dict) else None,
                confidence=upd.get('confidence', 'local_quote') if isinstance(upd, dict) else 'local_quote',
                force=args.force
            )
            if ok:
                updated_count += 1
            else:
                skipped.append((rm_id, msg))

    for item in items.values():
        recompute_item_stats(item)

    if updated_count > 0:
        data['meta']['last_sync'] = today_str
        data['meta']['next_sync'] = next_sync_str
    data['meta']['last_checked'] = today_str
    data['meta']['total_items'] = len(items)

    save_benchmarks(data)
    print(f'[ok] Synced {len(items)} items (updated: {updated_count}, skipped: {len(skipped)}) -> {today_str}')
    for rm_id, msg in skipped:
        print(f'  - skipped {rm_id}: {msg}')


if __name__ == '__main__':
    main()
