// =========================================================================
// market_engine.js — Market Benchmark, Real Bill Comparison, Vendor Quotes,
// Top 80/20 Impact, Sanity Guard (±50%), Yield % & LINE Quote Importer
// =========================================================================
(function () {
    'use strict';

    let marketFilter = 'all'; // all | over | near | good | anomaly | stale | top | est
    let marketCategoryFilter = 'all';
    let showTopImpact = true;
    let benchmarksMeta = null;
    let benchmarksLoaded = false;

    const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

    function todayISO() {
        const d = new Date();
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    function parseAnyDate(s) {
        if (!s) return null;
        const str = String(s).trim();
        // YYYY-MM-DD
        if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(str)) {
            const [y, m, d] = str.split('-').map(Number);
            return new Date(y, m - 1, d);
        }
        // DD/MM/YYYY (Thai Buddhist or Gregorian)
        if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(str)) {
            let [d, m, y] = str.split('/').map(Number);
            if (y > 2400) y -= 543;
            return new Date(y, m - 1, d);
        }
        const dt = new Date(str);
        return isNaN(dt.getTime()) ? null : dt;
    }

    function daysAgoFromDate(s) {
        const dt = parseAnyDate(s);
        if (!dt) return null;
        const now = new Date();
        const a = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const b = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
        return Math.max(0, Math.round((a - b) / 86400000));
    }

    function unitFactor(rm) {
        return (rm && (rm.unit === 'g' || rm.unit === 'ml')) ? 1000 : 1;
    }

    function normName(s) {
        return String(s || '').toLowerCase().replace(/[\s()\[\]\-_/.,·•]+/g, '');
    }

    function ensureStores() {
        if (!appData) return;
        if (!appData.vendor_quotes || typeof appData.vendor_quotes !== 'object') appData.vendor_quotes = {};
        if (!appData.market_overrides || typeof appData.market_overrides !== 'object') appData.market_overrides = {};
    }

    function recomputeHistory(hist, curPrice, curDate) {
        const byDate = {};
        (hist || []).forEach(pt => {
            if (pt && pt.date && pt.price != null && Number(pt.price) > 0) {
                byDate[String(pt.date)] = r2(pt.price);
            }
        });
        if (curDate && curPrice > 0) byDate[String(curDate)] = r2(curPrice);
        const pts = Object.keys(byDate).sort().map(d => ({ date: d, price: byDate[d] })).slice(-26);
        let prevPrice = curPrice;
        let prevDate = curDate;
        let changePct = 0;
        if (pts.length >= 2) {
            const prev = pts[pts.length - 2];
            prevPrice = prev.price;
            prevDate = prev.date;
            changePct = prev.price > 0 ? Math.round(((curPrice - prev.price) / prev.price) * 1000) / 10 : 0;
        }
        return { history: pts, prevPrice, prevDate, changePct };
    }

    // ---------------------------------------------------------------------
    // Load & Hydrate Benchmarks (NEVER silently corrupts active dish costs)
    // ---------------------------------------------------------------------
    async function loadMarketBenchmarks() {
        let bm = null;
        try {
            const res = await fetch('./market_benchmarks.json?t=' + Math.floor(Date.now() / 300000));
            if (res.ok) bm = await res.json();
        } catch (e) {
            // file:// fallback below
        }
        if (!bm && window.MARKET_BENCHMARKS) {
            bm = JSON.parse(JSON.stringify(window.MARKET_BENCHMARKS));
        }
        if (!bm || !bm.items) return false;
        benchmarksMeta = bm.meta || {};
        benchmarksLoaded = true;
        hydrateBenchmarks(bm);
        return true;
    }

    function hydrateBenchmarks(bm) {
        if (!appData || !appData.raw_materials || !bm || !bm.items) return;
        ensureStores();
        const overrides = appData.market_overrides || {};

        Object.entries(bm.items).forEach(([id, entry]) => {
            const rm = appData.raw_materials[id];
            if (!rm) return;

            const oldBaseline = (entry.history && entry.history[0]) ? Number(entry.history[0].price) : null;
            const prevDisplay = Number(rm.display_price || 0);

            // Detect if Smart-Stocks previously overwrote rm.display_price before this upgrade.
            // Preserve the user's active price safely in custom/stock price so dish Food Cost doesn't jump silently!
            if (
                !rm.benchmark_migrated &&
                !rm.use_custom &&
                oldBaseline != null &&
                prevDisplay > 0 &&
                Math.abs(prevDisplay - oldBaseline) > 0.01 &&
                Math.abs(prevDisplay - Number(entry.price)) > 0.01 &&
                !(window.isHomemadeRm && isHomemadeRm(rm))
            ) {
                rm.stock_price = prevDisplay;
                rm.use_custom = true;
                rm.custom_price_display = prevDisplay;
                rm.custom_price = Math.round((prevDisplay / unitFactor(rm)) * 10000) / 10000;
                rm.price_source = rm.price_source || 'stock';
            }
            rm.benchmark_migrated = true;

            const ov = overrides[id];
            const useOverride = ov && ov.updated_at && (!entry.updated_at || ov.updated_at >= entry.updated_at);

            rm.benchmark_price = r2(useOverride ? ov.price : entry.price);
            rm.benchmark_min = r2(useOverride && ov.min ? ov.min : (entry.min || entry.price));
            rm.benchmark_max = r2(useOverride && ov.max ? ov.max : (entry.max || entry.price));
            rm.benchmark_source = useOverride && ov.source ? ov.source : (entry.source || '');
            rm.benchmark_url = useOverride && ov.source_url !== undefined ? ov.source_url : (entry.source_url || '');
            rm.benchmark_updated = useOverride ? ov.updated_at : (entry.updated_at || bm.meta?.last_sync || '');
            rm.benchmark_confidence = useOverride ? (ov.confidence || 'local_quote') : (entry.confidence || 'wholesale_est');
            rm.default_yield_pct = Number(entry.default_yield_pct) > 0 ? Number(entry.default_yield_pct) : 100;
            rm.yield_note = entry.yield_note || '';
            if (!(Number(rm.yield_pct) > 0 && Number(rm.yield_pct) <= 100)) {
                rm.yield_pct = rm.default_yield_pct;
            }

            const mergedHist = (entry.history || []).concat(useOverride && Array.isArray(ov.history) ? ov.history : []);
            const st = recomputeHistory(mergedHist, rm.benchmark_price, rm.benchmark_updated);
            rm.benchmark_history = st.history;
            rm.benchmark_prev_price = st.prevPrice;
            rm.benchmark_prev_date = st.prevDate;
            rm.benchmark_change_pct = st.changePct;

            // Keep display_price as the initial baseline unless user applies new benchmark (or is fresh unmodified load)
            if (rm.benchmark_applied_date === rm.benchmark_updated && !rm.use_custom) {
                rm.display_price = rm.benchmark_price;
                rm.market_price = Math.round((rm.benchmark_price / unitFactor(rm)) * 10000) / 10000;
            }
            rm.change_percent = st.changePct;
            rm.last_updated = rm.benchmark_updated || rm.last_updated;
        });

        // Also apply user overrides for stock-created items not in baseline 55
        Object.entries(overrides).forEach(([id, ov]) => {
            const rm = appData.raw_materials[id];
            if (!rm || bm.items[id] || !ov || !(Number(ov.price) > 0)) return;
            rm.benchmark_price = r2(ov.price);
            rm.benchmark_min = r2(ov.min || ov.price);
            rm.benchmark_max = r2(ov.max || ov.price);
            rm.benchmark_source = ov.source || 'ราคาตลาดท้องถิ่น';
            rm.benchmark_url = ov.source_url || '';
            rm.benchmark_updated = ov.updated_at || todayISO();
            rm.benchmark_confidence = ov.confidence || 'local_quote';
            const st = recomputeHistory(ov.history || [], rm.benchmark_price, rm.benchmark_updated);
            rm.benchmark_history = st.history;
            rm.benchmark_prev_price = st.prevPrice;
            rm.benchmark_prev_date = st.prevDate;
            rm.benchmark_change_pct = st.changePct;
            rm.change_percent = st.changePct;
            rm.last_updated = rm.benchmark_updated;
        });

        // Update footer sync date to latest benchmark date
        const dates = [bm.meta?.last_sync || ''];
        Object.values(overrides).forEach(ov => { if (ov && ov.updated_at) dates.push(ov.updated_at); });
        const latestDate = dates.filter(Boolean).sort().pop();
        if (latestDate && appData.restaurant_info) {
            appData.restaurant_info.last_market_sync = latestDate;
            if (bm.meta?.next_sync) appData.restaurant_info.next_market_sync = bm.meta.next_sync;
        }
    }

    // ---------------------------------------------------------------------
    // Real Purchase Bill & Vendor Analytics (from Smart-Stocks receipts)
    // ---------------------------------------------------------------------
    function computeBillStats() {
        const stats = {};
        if (!appData || !appData.raw_materials) return stats;
        const cs = window.CatalogSync && window.CatalogSync.state;
        const receipts = (cs && cs.stock && Array.isArray(cs.stock.receipts)) ? cs.stock.receipts : [];
        const catalog = (cs && cs.catalog) ? cs.catalog : {};

        // Name lookup fallback
        const nameToId = {};
        Object.values(appData.raw_materials).forEach(rm => {
            nameToId[normName(rm.name)] = rm.id;
        });

        const nowMs = Date.now();
        const ms7 = 7 * 86400000;
        const ms30 = 30 * 86400000;

        receipts.forEach(bill => {
            const bDate = parseAnyDate(bill.date);
            const bMs = bDate ? bDate.getTime() : (Number(bill.id) || 0);
            const ageMs = nowMs - bMs;
            const vendor = String(bill.vendor || 'ไม่ระบุร้าน').trim();
            (bill.items || []).forEach(li => {
                const it = li.item || {};
                let rmId = (it.catalogId && appData.raw_materials[it.catalogId]) ? it.catalogId : null;
                if (!rmId && it.name) {
                    const guessed = nameToId[normName(it.name)];
                    if (guessed) rmId = guessed;
                }
                if (!rmId) return;

                const conv = Number(it.conversionRate) > 0 ? Number(it.conversionRate) : 1;
                const qtyPurchase = Number(li.qty) || 0;
                const qtyBase = qtyPurchase * conv;
                const pricePerPurchase = Number(li.price) || 0;
                if (pricePerPurchase <= 0) return;
                const unitPrice = r2(pricePerPurchase / conv);
                const total = Number(li.total) || (qtyPurchase * pricePerPurchase);

                if (!stats[rmId]) {
                    stats[rmId] = {
                        latestPrice: null, latestDate: '', latestVendor: '', latestMs: -1,
                        sum7: 0, qty7: 0, sum30: 0, qty30: 0, spend30: 0, countAll: 0,
                        vendors: {}, stockPrice: null
                    };
                }
                const s = stats[rmId];
                s.countAll++;
                if (bMs >= s.latestMs) {
                    s.latestMs = bMs;
                    s.latestPrice = unitPrice;
                    s.latestDate = bill.date || '';
                    s.latestVendor = vendor;
                }
                if (ageMs <= ms7) { s.sum7 += unitPrice * (qtyBase || 1); s.qty7 += (qtyBase || 1); }
                if (ageMs <= ms30) { s.sum30 += unitPrice * (qtyBase || 1); s.qty30 += (qtyBase || 1); s.spend30 += total; }

                if (!s.vendors[vendor]) {
                    s.vendors[vendor] = { vendor, latest: unitPrice, latestDate: bill.date || '', latestMs: bMs, min: unitPrice, max: unitPrice, sum: 0, qty: 0, count: 0, spend: 0 };
                }
                const v = s.vendors[vendor];
                v.count++;
                v.min = Math.min(v.min, unitPrice);
                v.max = Math.max(v.max, unitPrice);
                v.sum += unitPrice * (qtyBase || 1);
                v.qty += (qtyBase || 1);
                v.spend += total;
                if (bMs >= v.latestMs) { v.latestMs = bMs; v.latest = unitPrice; v.latestDate = bill.date || ''; }
            });
        });

        Object.values(appData.raw_materials).forEach(rm => {
            const c = catalog[rm.id];
            if (!stats[rm.id]) {
                stats[rm.id] = {
                    latestPrice: null, latestDate: '', latestVendor: '', latestMs: -1,
                    sum7: 0, qty7: 0, sum30: 0, qty30: 0, spend30: 0, countAll: 0,
                    vendors: {}, stockPrice: null
                };
            }
            const s = stats[rm.id];
            s.avg7d = s.qty7 > 0 ? r2(s.sum7 / s.qty7) : null;
            s.avg30d = s.qty30 > 0 ? r2(s.sum30 / s.qty30) : null;
            s.spend30 = r2(s.spend30);
            if (s.latestPrice == null && c && c.billPrice != null && Number(c.billPrice) > 0) {
                s.latestPrice = r2(c.billPrice);
                s.latestDate = c.billDate || '';
                s.latestVendor = c.billVendor || '';
            }
            if (c && c.stockPrice != null && Number(c.stockPrice) > 0) {
                s.stockPrice = r2(c.stockPrice);
            } else if (rm.stock_price > 0) {
                s.stockPrice = r2(rm.stock_price);
            } else if (rm.from_stock && Number(rm.display_price) > 0) {
                s.stockPrice = r2(rm.display_price);
            }
            Object.values(s.vendors).forEach(v => { v.avg = v.qty > 0 ? r2(v.sum / v.qty) : v.latest; });
        });

        return stats;
    }

    function getActiveDisplayPrice(rm) {
        return (rm.use_custom && rm.custom_price_display !== undefined) ? Number(rm.custom_price_display) : Number(rm.display_price || 0);
    }

    function getBenchmarkPrice(rm) {
        if (rm.benchmark_price != null && Number(rm.benchmark_price) > 0) return Number(rm.benchmark_price);
        return null;
    }

    function getComparisonActual(rm, stat) {
        if (stat && stat.latestPrice > 0) return { price: stat.latestPrice, label: 'บิลล่าสุด' };
        if (rm.use_custom && Number(rm.custom_price_display) > 0) return { price: Number(rm.custom_price_display), label: 'ตั้งเอง/สต็อก' };
        if (stat && stat.stockPrice > 0) return { price: stat.stockPrice, label: 'สต็อก' };
        return { price: Number(rm.display_price || 0), label: 'ค่าปัจจุบัน' };
    }

    function computeVariance(actual, bench) {
        if (!(actual > 0) || !(bench > 0)) return null;
        const diff = r2(actual - bench);
        const pct = Math.round((diff / bench) * 1000) / 10;
        let level = 'good'; // <= 0%
        if (pct > 5) level = 'over';
        else if (pct > 0) level = 'near';
        return { diff, pct, level };
    }

    function detectAnomalies(rm, stat) {
        const issues = [];
        const unit = String(rm.display_unit || rm.unit || '');
        const cat = String(rm.category || '');
        const active = getActiveDisplayPrice(rm);
        const billP = stat && stat.latestPrice > 0 ? stat.latestPrice : null;
        const bench = getBenchmarkPrice(rm);
        const checkP = billP || active;

        const isKg = unit.includes('กก');
        const isProtein = cat.includes('เนื้อสัตว์') || cat.includes('อาหารทะเล');
        if (isKg && isProtein && checkP > 0 && checkP < 20) {
            issues.push({ severity: 'error', text: `ต่ำผิดปกติ (${checkP}.-/${unit}) — ตรวจตัวคูณหน่วย` });
        }
        if (unit.includes('แผง') && checkP > 0 && checkP < 30) {
            issues.push({ severity: 'error', text: `ต่ำผิดปกติ (${checkP}.-/${unit}) — อาจใส่ราคาต่อฟอง` });
        }
        if (bench > 0 && checkP > 0) {
            const pct = Math.abs(checkP - bench) / bench * 100;
            if (pct > 50) {
                issues.push({ severity: 'warn', text: `ต่างจากราคากลาง ${checkP > bench ? '+' : '-'}${pct.toFixed(0)}% (>±50%)` });
            }
        }
        if (checkP <= 0 && !(window.isHomemadeRm && isHomemadeRm(rm))) {
            issues.push({ severity: 'warn', text: 'ยังไม่มีราคา (0.-)' });
        }
        if (/[()]/.test(cat) && rm.from_stock) {
            issues.push({ severity: 'info', text: 'หมวดมีชื่อร้านปน' });
        }
        return issues;
    }

    function computeImpactScores(allRms, billStats) {
        const usageMap = {};
        const costWeightMap = {};
        (appData.dishes || []).forEach(d => {
            (d.items || []).forEach(it => {
                if (it.disabled) return;
                usageMap[it.rm_id] = (usageMap[it.rm_id] || 0) + 1;
                costWeightMap[it.rm_id] = (costWeightMap[it.rm_id] || 0) + (Number(it.item_cost) || 0);
            });
        });

        const hasSpend = Object.values(billStats).some(s => s.spend30 > 0);
        const ranked = allRms
            .filter(rm => !(window.isHomemadeRm && isHomemadeRm(rm)))
            .map(rm => {
                const st = billStats[rm.id] || {};
                const score = hasSpend && st.spend30 > 0 ? st.spend30 : (costWeightMap[rm.id] || 0);
                const bench = getBenchmarkPrice(rm);
                const actual = getComparisonActual(rm, st).price;
                const variance = computeVariance(actual, bench);
                const monthlyQty = st.qty30 > 0 ? st.qty30 : null;
                const overpayMonthly = (monthlyQty && variance && variance.diff > 0) ? Math.round(variance.diff * monthlyQty) : null;
                const save5PctMonthly = st.spend30 > 0 ? Math.round(st.spend30 * 0.05) : null;
                return { rm, st, usedIn: usageMap[rm.id] || 0, costWeight: r2(costWeightMap[rm.id] || 0), score, hasSpend, variance, overpayMonthly, save5PctMonthly };
            })
            .sort((a, b) => b.score - a.score);

        const topIds = new Set(ranked.slice(0, 15).filter(x => x.score > 0).map(x => x.rm.id));
        return { ranked, topIds, hasSpend, usageMap };
    }

    function formatFreshness(dateStr) {
        const d = daysAgoFromDate(dateStr);
        if (d === null) return '<span class="text-[10px] text-slate-400">ไม่ระบุวันที่</span>';
        if (d === 0) return `<span class="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.2 rounded">วันนี้ (${esc(dateStr)})</span>`;
        if (d <= 7) return `<span class="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.2 rounded">${d} วันที่แล้ว</span>`;
        if (d <= 30) return `<span class="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded">⏰ ${d} วัน</span>`;
        return `<span class="text-[10px] font-bold text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-0.2 rounded">🔴 เก่า ${d} วัน</span>`;
    }

    function confidenceBadge(conf) {
        if (conf === 'web_verified') return '<span class="text-[9px] font-bold px-1 py-0.2 rounded bg-sky-50 text-sky-700 border border-sky-200" title="อ้างอิงจากแหล่งราคาเปิด">อ้างอิงตลาดกลาง</span>';
        if (conf === 'local_quote') return '<span class="text-[9px] font-bold px-1 py-0.2 rounded bg-emerald-50 text-emerald-700 border border-emerald-200" title="นำเข้าจากใบราคาพื้นที่">ใบราคาพื้นที่</span>';
        if (conf === 'homemade') return '<span class="text-[9px] font-bold px-1 py-0.2 rounded bg-purple-50 text-purple-700 border border-purple-200">สูตรทำเอง</span>';
        return '<span class="text-[9px] font-bold px-1 py-0.2 rounded bg-slate-100 text-slate-600 border border-slate-200" title="ประมาณการค้าส่ง — แนะนำนำเข้าใบราคาแพปลาท้องถิ่น">ประมาณการ</span>';
    }

    // ---------------------------------------------------------------------
    // Main Renderer (replaces renderMarketPriceManager cleanly)
    // ---------------------------------------------------------------------
    function renderEnhancedMarketPrices(container) {
        ensureStores();
        const allRms = Object.values(appData.raw_materials);
        const billStats = computeBillStats();
        const impact = computeImpactScores(allRms, billStats);

        const q = (typeof searchQuery !== 'undefined' ? searchQuery : '') || '';
        const safeQ = esc(q);

        // Compute KPI counts
        let cntOver = 0, cntNear = 0, cntGood = 0, cntAnomaly = 0, cntStale = 0, cntEst = 0, cntPendingBench = 0;
        const categories = Array.from(new Set(allRms.map(r => r.category || 'อื่นๆ')));

        const rowMeta = allRms.map(rm => {
            const isHome = window.isHomemadeRm && isHomemadeRm(rm);
            const stat = billStats[rm.id] || {};
            const bench = getBenchmarkPrice(rm);
            const comp = getComparisonActual(rm, stat);
            const variance = !isHome ? computeVariance(comp.price, bench) : null;
            const anomalies = detectAnomalies(rm, stat);
            const age = daysAgoFromDate(rm.benchmark_updated || rm.last_updated);
            const isStale = !isHome && (age === null || age > 7);
            const isTop = impact.topIds.has(rm.id);
            const isEst = !isHome && (!bench || rm.benchmark_confidence === 'wholesale_est');
            const activeP = getActiveDisplayPrice(rm);
            const benchDiffersFromActive = !isHome && bench > 0 && !rm.use_custom && Math.abs(bench - activeP) > 0.01;

            if (variance) {
                if (variance.level === 'over') cntOver++;
                else if (variance.level === 'near') cntNear++;
                else cntGood++;
            }
            if (anomalies.some(a => a.severity === 'error' || a.severity === 'warn')) cntAnomaly++;
            if (isStale) cntStale++;
            if (isEst) cntEst++;
            if (benchDiffersFromActive) cntPendingBench++;

            return { rm, isHome, stat, bench, comp, variance, anomalies, age, isStale, isTop, isEst, benchDiffersFromActive };
        });

        const filtered = rowMeta.filter(m => {
            if (q && typeof matchesRawMaterialSearch === 'function' && !matchesRawMaterialSearch(m.rm, q)) return false;
            if (marketCategoryFilter !== 'all' && (m.rm.category || 'อื่นๆ') !== marketCategoryFilter) return false;
            if (marketFilter === 'over') return m.variance && m.variance.level === 'over';
            if (marketFilter === 'near') return m.variance && m.variance.level === 'near';
            if (marketFilter === 'good') return m.variance && m.variance.level === 'good';
            if (marketFilter === 'anomaly') return m.anomalies.some(a => a.severity === 'error' || a.severity === 'warn');
            if (marketFilter === 'stale') return m.isStale;
            if (marketFilter === 'top') return m.isTop;
            if (marketFilter === 'est') return m.isEst;
            return true;
        });

        const lastSync = appData.restaurant_info?.last_market_sync || benchmarksMeta?.last_sync || '-';
        const nextSync = appData.restaurant_info?.next_market_sync || benchmarksMeta?.next_sync || '-';
        const autoOn = window.PortionBalancer && window.PortionBalancer.getConfig().autoApplyOnPriceChange;
        const alertCount = typeof getCostAlertDishes === 'function' ? getCostAlertDishes().length : 0;

        const filterPill = (key, label, count, activeCls) => `
            <button type="button" onclick="MarketEngine.setFilter('${key}')"
                class="px-2.5 py-1 rounded-full text-[11px] font-bold border transition-all whitespace-nowrap ${
                    marketFilter === key
                        ? activeCls + ' shadow-xs'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }">
                ${label} <span class="opacity-80">(${count})</span>
            </button>`;

        // Top 80/20 Impact Panel
        const top10 = impact.ranked.slice(0, 10);
        const totalOverpay = impact.ranked.reduce((s, x) => s + (x.overpayMonthly || 0), 0);
        const topImpactHtml = showTopImpact && !q ? `
            <details class="bg-white rounded-2xl border border-slate-200 shadow-xs p-3.5 md:p-4 mb-4">
                <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2 text-xs font-black text-slate-800">
                    <span>⭐ วัตถุดิบสำคัญ Top 10 (กฎ 80/20 — ${impact.hasSpend ? 'เรียงตามยอดซื้อจริง 30 วัน' : 'เรียงตามน้ำหนักต้นทุนใน 112 เมนู'})</span>
                    <span class="flex items-center gap-2 text-[11px] font-bold">
                        ${totalOverpay > 0 ? `<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">แพงกว่าตลาดรวม ≈ ${totalOverpay.toLocaleString('th-TH')}.-/เดือน</span>` : ''}
                        <span class="text-blue-600 underline">แตะเพื่อดู/ซ่อน</span>
                    </span>
                </summary>
                <div class="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
                    ${top10.map((x, idx) => {
                        const v = x.variance;
                        const badge = !v ? '<span class="text-slate-400">รอราคากลาง</span>'
                            : v.level === 'over' ? `<span class="text-rose-600 font-black">🔴 +${v.pct}%</span>`
                            : v.level === 'near' ? `<span class="text-amber-600 font-black">🟡 +${v.pct}%</span>`
                            : `<span class="text-emerald-600 font-black">🟢 ${v.pct}%</span>`;
                        return `
                            <div onclick="MarketEngine.openVendorModal('${esc(x.rm.id)}')" class="cursor-pointer p-2.5 rounded-xl border border-slate-200 hover:border-blue-400 bg-slate-50/70 transition-all text-[11px]">
                                <div class="flex items-center justify-between gap-1">
                                    <span class="text-[10px] font-black text-slate-400">#${idx + 1}</span>
                                    ${badge}
                                </div>
                                <div class="font-bold text-slate-800 truncate mt-0.5" title="${esc(x.rm.name)}">${esc(x.rm.name)}</div>
                                <div class="text-[10px] text-slate-500 mt-0.5">ใช้ใน <strong>${x.usedIn}</strong> เมนู${x.st.spend30 > 0 ? ` • ซื้อ ${x.st.spend30.toLocaleString('th-TH')}.-` : ''}</div>
                                ${x.overpayMonthly > 0
                                    ? `<div class="text-[10px] text-rose-700 font-bold mt-0.5">เสียเปรียบ ~${x.overpayMonthly.toLocaleString('th-TH')}.-/เดือน</div>`
                                    : x.save5PctMonthly > 0
                                        ? `<div class="text-[10px] text-emerald-700 font-semibold mt-0.5">ต่อรอง -5% ประหยัด ${x.save5PctMonthly.toLocaleString('th-TH')}.-</div>`
                                        : ''}
                            </div>`;
                    }).join('')}
                </div>
            </details>` : '';

        // Pending new benchmark banner
        const pendingBenchBanner = cntPendingBench > 0 ? `
            <div class="bg-sky-50 border border-sky-300 rounded-2xl p-3 mb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div class="text-sky-900">
                    <strong class="font-black">🆕 มีราคากลางรอบล่าสุด (${esc(lastSync)}) แตกต่างจากราคาคำนวณเดิม ${cntPendingBench} รายการ</strong>
                    <div class="text-[11px] text-sky-800 mt-0.5">ระบบยังไม่แอบเปลี่ยนต้นทุนเมนูเดิมของคุณ — ตรวจสอบในตารางแล้วกดนำราคากลางใหม่ไปใช้เฉพาะตัวหรือทั้งหมดได้ครับ</div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                    <button type="button" onclick="MarketEngine.applyAllBenchmarks(false)" class="px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-bold text-xs shadow-xs">
                        ✅ ใช้ราคากลางใหม่ (เฉพาะที่อ้างอิงตลาดกลาง)
                    </button>
                    <button type="button" onclick="MarketEngine.applyAllBenchmarks(true)" class="px-3 py-1.5 rounded-xl bg-white hover:bg-sky-100 text-sky-800 border border-sky-300 font-bold text-xs">
                        ใช้ทั้งหมด (${cntPendingBench})
                    </button>
                </div>
            </div>` : '';

        // Anomaly banner
        const anomalyBanner = cntAnomaly > 0 ? `
            <div class="bg-rose-50 border border-rose-300 rounded-2xl p-3 mb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div class="text-rose-900">
                    <strong>⚠️ ตรวจพบ ${cntAnomaly} รายการที่ราคาหรือหน่วยอาจผิดปกติ</strong>
                    <span class="text-[11px] text-rose-800 ml-1">(ต่างจากราคากลางเกิน ±50% หรือราคาต่อ กก./แผง ต่ำผิดปกติ)</span>
                </div>
                <button type="button" onclick="MarketEngine.setFilter('anomaly')" class="shrink-0 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs">
                    🔍 ดูเฉพาะรายการผิดปกติ (${cntAnomaly})
                </button>
            </div>` : '';

        let html = `
            <div class="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 md:p-5 mb-4">
                <div class="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-3">
                    <div>
                        <h2 class="text-lg md:text-xl font-bold text-slate-800 flex flex-wrap items-center gap-2">
                            <span>🏷️ ฐานข้อมูลราคาตลาด 7 วัน & เทียบราคาซื้อจริง</span>
                            <span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">อัปเดตล่าสุด: ${esc(lastSync)}</span>
                            <span class="text-[10px] font-semibold text-slate-500">รอบถัดไป: ${esc(nextSync)}</span>
                        </h2>
                        <p class="text-xs text-slate-500 mt-1">
                            แยกราคากลางตลาดออกจากราคาซื้อจริงใน Smart-Stocks — เทียบส่วนต่างไฟจราจร (🟢 ถูก/เท่าตลาด • 🟡 +1–5% • 🔴 &gt;5%) และเทียบซัพพลายเออร์ได้ทันที
                        </p>
                        ${q ? `
                            <div class="mt-2 inline-flex items-center gap-2 text-xs bg-blue-50 text-blue-800 border border-blue-200 px-2.5 py-1 rounded-lg font-semibold">
                                <span>🔍 ค้นหา "${safeQ}" พบ <strong>${filtered.length}</strong> จาก ${allRms.length} รายการ</span>
                                <button type="button" onclick="clearGlobalSearch()" class="text-blue-600 hover:text-blue-900 font-bold underline">ล้าง</button>
                            </div>
                        ` : ''}
                    </div>
                    <div class="flex flex-wrap items-center gap-2 w-full lg:w-auto">
                        <button type="button" onclick="MarketEngine.openQuoteImport()" class="px-3 py-2 text-xs font-bold rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs flex items-center gap-1.5 transition-all">
                            📋 นำเข้าใบราคา LINE/CSV
                        </button>
                        <button type="button" onclick="if(window.PortionBalancer) PortionBalancer.openModal()" class="px-3 py-2 text-xs font-bold rounded-xl ${autoOn ? 'bg-violet-700 text-white' : 'bg-violet-50 text-violet-800 border border-violet-300 hover:bg-violet-100'} shadow-xs flex items-center gap-1.5 transition-all">
                            ⚖️ ปรับสัดส่วนหลักอัตโนมัติ ${autoOn ? '<span class="px-1 rounded bg-emerald-400 text-slate-900 text-[9px] font-black">AUTO</span>' : (alertCount > 0 ? `<span class="px-1.5 rounded-full bg-rose-600 text-white text-[10px]">${alertCount}</span>` : '')}
                        </button>
                        <button type="button" onclick="simulate7DayMarketSync()" class="px-3 py-2 text-xs font-bold rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs flex items-center gap-1.5 transition-all">
                            🧾 บิลซื้อจริง
                        </button>
                    </div>
                </div>

                <!-- Quick Traffic-Light Filter Bar -->
                <div class="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-center gap-1.5">
                    ${filterPill('all', 'ทั้งหมด', allRms.length, 'bg-slate-800 text-white border-slate-800')}
                    ${filterPill('over', '🔴 แพงกว่าตลาด >5%', cntOver, 'bg-rose-600 text-white border-rose-600')}
                    ${filterPill('near', '🟡 +1–5%', cntNear, 'bg-amber-500 text-white border-amber-500')}
                    ${filterPill('good', '🟢 ถูก/เท่าตลาด', cntGood, 'bg-emerald-600 text-white border-emerald-600')}
                    ${filterPill('anomaly', '⚠️ ผิดปกติ', cntAnomaly, 'bg-rose-700 text-white border-rose-700')}
                    ${filterPill('top', '⭐ Top 80/20', impact.topIds.size, 'bg-blue-600 text-white border-blue-600')}
                    ${filterPill('est', '📝 รอใบราคาท้องถิ่น', cntEst, 'bg-slate-600 text-white border-slate-600')}
                    ${filterPill('stale', '⏰ เก่า >7 วัน', cntStale, 'bg-orange-600 text-white border-orange-600')}
                    <select onchange="MarketEngine.setCategory(this.value)" class="ml-auto text-[11px] font-bold px-2.5 py-1 rounded-xl border border-slate-300 bg-slate-50 text-slate-700 outline-none focus:border-blue-500">
                        <option value="all" ${marketCategoryFilter === 'all' ? 'selected' : ''}>ทุกหมวดหมู่ (${categories.length})</option>
                        ${categories.map(c => `<option value="${esc(c)}" ${marketCategoryFilter === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
                    </select>
                </div>
            </div>

            ${pendingBenchBanner}
            ${anomalyBanner}
            ${topImpactHtml}
            ${(marketFilter === 'all' && marketCategoryFilter === 'all' && typeof buildHomemadeSection === 'function') ? buildHomemadeSection(q) : ''}

            <div class="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-x-auto">
                <table class="w-full text-left text-xs text-slate-600 border-collapse">
                    <thead class="bg-slate-100 text-slate-700 uppercase font-bold text-[10.5px] border-b border-slate-200">
                        <tr>
                            <th class="p-3">วัตถุดิบ / หมวด</th>
                            <th class="p-3 text-right">ราคากลางตลาด (Benchmark)</th>
                            <th class="p-3 text-center">แนวโน้มจริง</th>
                            <th class="p-3 text-right">ซื้อจริง (บิล/สต็อก)</th>
                            <th class="p-3 text-center">เทียบตลาด</th>
                            <th class="p-3 text-right">ราคาตั้งเอง / โหมดที่ใช้</th>
                            <th class="p-3 text-right">ราคาคำนวณเมนู</th>
                            <th class="p-3">ไซส์ตัว/ชิ้น</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">
        `;

        if (filtered.length === 0) {
            html += `
                <tr>
                    <td colspan="8" class="p-8 text-center text-slate-400">
                        <div class="text-sm font-bold text-slate-500">ไม่พบวัตถุดิบตามเงื่อนไข${q ? ` "${safeQ}"` : ''}</div>
                        <div class="mt-2 flex items-center justify-center gap-2">
                            ${marketFilter !== 'all' || marketCategoryFilter !== 'all' ? `<button type="button" onclick="MarketEngine.resetFilters()" class="px-3 py-1.5 text-xs font-bold rounded-lg bg-blue-50 text-blue-700 border border-blue-200">แสดงทุกสถานะ/หมวด</button>` : ''}
                            ${q ? `<button type="button" onclick="clearGlobalSearch()" class="px-3 py-1.5 text-xs font-bold rounded-lg bg-slate-100 text-slate-700 border border-slate-300">ล้างคำค้นหา</button>` : ''}
                        </div>
                    </td>
                </tr>`;
        }

        filtered.forEach(m => {
            const { rm, isHome, stat, bench, comp, variance, anomalies, isTop, benchDiffersFromActive } = m;
            const usedIn = impact.usageMap[rm.id] || 0;
            const quotesCount = (appData.vendor_quotes[rm.id] || []).length;
            const vendorCount = Object.keys(stat.vendors || {}).length + quotesCount;

            // Benchmark cell
            let benchHtml = '<span class="text-slate-400 text-[11px]">ยังไม่มีราคากลาง</span>';
            if (bench != null) {
                const rangeStr = (rm.benchmark_min && rm.benchmark_max && rm.benchmark_min !== rm.benchmark_max)
                    ? `<div class="text-[10px] text-slate-400">ช่วง ${rm.benchmark_min}–${rm.benchmark_max}.-</div>` : '';
                const srcLink = rm.benchmark_url
                    ? `<a href="${esc(rm.benchmark_url)}" target="_blank" rel="noopener" class="text-[10px] text-blue-600 hover:underline truncate max-w-[155px] inline-block align-bottom" title="${esc(rm.benchmark_source)}">🔗 ${esc(rm.benchmark_source || 'แหล่งอ้างอิง')}</a>`
                    : `<span class="text-[10px] text-slate-400 truncate max-w-[155px] inline-block">${esc(rm.benchmark_source || '')}</span>`;
                benchHtml = `
                    <div class="font-black text-slate-900 text-sm">${bench}.- <span class="text-[10px] font-normal text-slate-500">/ ${esc(rm.display_unit)}</span></div>
                    ${rangeStr}
                    <div class="mt-0.5 flex flex-col items-end gap-0.5">
                        <div class="flex items-center gap-1 justify-end flex-wrap">${confidenceBadge(rm.benchmark_confidence)} ${formatFreshness(rm.benchmark_updated)}</div>
                        ${srcLink}
                    </div>`;
            }

            // Real trend cell
            const chg = rm.benchmark_change_pct !== undefined ? rm.benchmark_change_pct : (rm.change_percent || 0);
            const prevTip = rm.benchmark_prev_date && rm.benchmark_prev_price != null
                ? `เทียบ ${rm.benchmark_prev_date}: ${rm.benchmark_prev_price}.-` : 'ยังไม่มีประวัติรอบก่อน';
            const changeBadge = chg > 0
                ? `<span class="inline-flex items-center text-rose-600 font-bold bg-rose-50 px-2 py-0.5 rounded text-[11px]" title="${esc(prevTip)}">🔺 +${chg}%</span>`
                : chg < 0
                    ? `<span class="inline-flex items-center text-emerald-600 font-bold bg-emerald-50 px-2 py-0.5 rounded text-[11px]" title="${esc(prevTip)}">🔻 ${chg}%</span>`
                    : `<span class="text-slate-400 font-medium text-[11px]" title="${esc(prevTip)}">➖ คงที่</span>`;
            const prevSub = (rm.benchmark_prev_date && rm.benchmark_prev_price != null && rm.benchmark_prev_date !== rm.benchmark_updated)
                ? `<div class="text-[9.5px] text-slate-400 mt-0.5">เดิม ${rm.benchmark_prev_price}.- (${esc(rm.benchmark_prev_date.slice(5))})</div>` : '';

            // Actual bill cell
            let actualHtml = '';
            if (stat.latestPrice > 0) {
                actualHtml = `
                    <div class="font-black text-indigo-800">${stat.latestPrice}.- <span class="text-[10px] font-normal text-slate-500">/ ${esc(rm.display_unit)}</span></div>
                    <div class="text-[10px] text-slate-500 truncate max-w-[140px] ml-auto" title="${esc(stat.latestVendor)}">${esc(stat.latestVendor || '-')} • ${esc(stat.latestDate || '')}</div>
                    ${stat.avg30d ? `<div class="text-[10px] text-slate-500">เฉลี่ย 30 วัน: <strong>${stat.avg30d}.-</strong></div>` : ''}`;
            } else if (stat.stockPrice > 0) {
                actualHtml = `
                    <div class="font-bold text-slate-700">${stat.stockPrice}.- <span class="text-[10px] font-normal text-slate-400">(สต็อก)</span></div>
                    <div class="text-[10px] text-slate-400">ยังไม่มีบิลรับของ</div>`;
            } else {
                actualHtml = `<div class="text-[10px] text-slate-400">ยังไม่มีบิลรับของ</div>`;
            }
            actualHtml += `
                <button type="button" onclick="MarketEngine.openVendorModal('${esc(rm.id)}')" class="mt-1 px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-700 border border-slate-200 transition-colors">
                    🏪 เทียบเจ้า${vendorCount > 0 ? ` (${vendorCount})` : ''} / Yield
                </button>`;

            // Variance traffic light cell
            let varHtml = '<span class="text-slate-300 text-[11px]">-</span>';
            if (variance) {
                const vCls = variance.level === 'over'
                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                    : variance.level === 'near'
                        ? 'bg-amber-50 text-amber-800 border-amber-200'
                        : 'bg-emerald-50 text-emerald-800 border-emerald-200';
                const icon = variance.level === 'over' ? '🔴' : variance.level === 'near' ? '🟡' : '🟢';
                const sign = variance.diff > 0 ? '+' : '';
                varHtml = `
                    <span class="inline-flex flex-col items-center px-2 py-1 rounded-xl border text-[10.5px] font-black leading-tight ${vCls}" title="เทียบจาก: ${esc(comp.label)} (${comp.price}.-) vs ตลาด (${bench}.-)">
                        <span>${icon} ${sign}${variance.pct}%</span>
                        <span class="text-[9.5px] font-semibold">${sign}${variance.diff}.-</span>
                    </span>
                    <div class="text-[9px] text-slate-400 mt-0.5">${esc(comp.label)}</div>`;
            }

            // Mode & price input
            const useCustom = rm.use_custom === true;
            const customVal = rm.custom_price_display !== undefined ? rm.custom_price_display : rm.display_price;
            const effectiveDisplay = getActiveDisplayPrice(rm);
            const yieldPct = Number(rm.yield_pct) > 0 && Number(rm.yield_pct) <= 100 ? Number(rm.yield_pct) : 100;
            const usableCost = yieldPct < 100 && effectiveDisplay > 0 ? r2(effectiveDisplay / (yieldPct / 100)) : null;

            const hasErr = anomalies.some(a => a.severity === 'error');
            const hasWarn = anomalies.some(a => a.severity === 'warn');
            const rowBg = hasErr ? 'bg-rose-50/60 hover:bg-rose-50' : hasWarn ? 'bg-amber-50/40 hover:bg-amber-50/70' : 'hover:bg-slate-50';

            const anomHtml = anomalies.map(a => {
                const c = a.severity === 'error' ? 'bg-rose-100 text-rose-800 border-rose-300'
                    : a.severity === 'warn' ? 'bg-amber-100 text-amber-800 border-amber-300'
                    : 'bg-slate-100 text-slate-600 border-slate-200';
                return `<span class="inline-block text-[9.5px] font-bold px-1.5 py-0.2 rounded border ${c}">${esc(a.text)}</span>`;
            }).join(' ');

            const modeBadge = rm.price_source === 'bill' ? '<span class="text-[9.5px] font-bold text-emerald-700">🧾 บิลจริง</span>'
                : rm.price_source === 'avg30' ? '<span class="text-[9.5px] font-bold text-indigo-700">📊 เฉลี่ย 30 วัน</span>'
                : rm.price_source === 'recipe' ? '<span class="text-[9.5px] font-bold text-purple-700">🧮 สูตรย่อย</span>'
                : rm.price_source === 'stock' ? '<span class="text-[9.5px] font-bold text-slate-600">📦 ราคาสต็อกเดิม</span>'
                : useCustom ? '<span class="text-[9.5px] font-bold text-amber-700">✏️ ตั้งเอง</span>'
                : '<span class="text-[9.5px] font-bold text-blue-700">🏷️ ตลาด</span>';

            html += `
                <tr class="${rowBg} transition-colors align-top">
                    <td class="p-3 min-w-[200px]">
                        <div class="font-bold text-slate-800 text-sm flex items-center gap-1.5 flex-wrap">
                            ${isTop ? '<span title="วัตถุดิบสำคัญ Top 80/20" class="text-xs">⭐</span>' : ''}
                            <span>${esc(rm.name)}</span>
                        </div>
                        <div class="text-[10.5px] text-slate-500 mt-0.5 flex flex-wrap items-center gap-1.5">
                            <span>${esc(rm.category || 'อื่นๆ')}</span>
                            <span>• ใช้ใน <strong>${usedIn}</strong> เมนู</span>
                            ${rm.from_stock ? '<span class="text-[9px] px-1 rounded bg-slate-200 text-slate-700 font-bold">จากสต็อก</span>' : ''}
                        </div>
                        ${anomHtml ? `<div class="mt-1 flex flex-wrap gap-1">${anomHtml}</div>` : ''}
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">${benchHtml}</td>
                    <td class="p-3 text-center whitespace-nowrap">${changeBadge}${prevSub}</td>
                    <td class="p-3 text-right whitespace-nowrap">${actualHtml}</td>
                    <td class="p-3 text-center whitespace-nowrap">${varHtml}</td>
                    <td class="p-3 text-right whitespace-nowrap">
                        <div class="flex items-center justify-end gap-1">
                            <input type="number" step="any" value="${customVal}"
                                onchange="MarketEngine.updateCustomPriceGuarded('${esc(rm.id)}', this.value)"
                                class="w-20 text-right p-1 text-xs font-bold border border-slate-300 rounded-lg focus:border-blue-500 focus:outline-none bg-white" />
                        </div>
                        <div class="inline-flex rounded-lg border border-slate-200 p-0.5 bg-slate-100 text-[9.5px] mt-1">
                            <button type="button" onclick="MarketEngine.applyPriceSource('${esc(rm.id)}','market')" class="px-1.5 py-0.5 rounded font-bold ${!useCustom ? 'bg-blue-600 text-white' : 'text-slate-600 hover:text-slate-900'}" title="ใช้ราคากลางตลาด">ตลาด</button>
                            ${stat.latestPrice > 0 ? `<button type="button" onclick="MarketEngine.applyPriceSource('${esc(rm.id)}','bill')" class="px-1.5 py-0.5 rounded font-bold ${rm.price_source === 'bill' ? 'bg-emerald-600 text-white' : 'text-slate-600 hover:text-slate-900'}" title="ใช้ราคาบิลล่าสุด (${stat.latestPrice}.-)">บิล</button>` : ''}
                            ${stat.avg30d > 0 ? `<button type="button" onclick="MarketEngine.applyPriceSource('${esc(rm.id)}','avg30')" class="px-1.5 py-0.5 rounded font-bold ${rm.price_source === 'avg30' ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:text-slate-900'}" title="ใช้เฉลี่ยบิล 30 วัน (${stat.avg30d}.-)">30d</button>` : ''}
                            <button type="button" onclick="togglePriceMode('${esc(rm.id)}', true)" class="px-1.5 py-0.5 rounded font-bold ${useCustom && rm.price_source !== 'bill' && rm.price_source !== 'avg30' ? 'bg-amber-600 text-white' : 'text-slate-600 hover:text-slate-900'}" title="ใช้ราคาตั้งเอง">ตั้งเอง</button>
                        </div>
                        <div class="mt-0.5">${modeBadge}</div>
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                        <div class="font-black text-blue-700 text-sm">${effectiveDisplay}.- <span class="text-[10px] font-normal text-slate-500">/ ${esc(rm.display_unit)}</span></div>
                        ${benchDiffersFromActive ? `<button type="button" onclick="MarketEngine.applySingleBenchmark('${esc(rm.id)}')" class="mt-1 px-1.5 py-0.5 rounded bg-sky-100 hover:bg-sky-200 text-sky-800 border border-sky-300 text-[9.5px] font-bold">อัปเป็น ${bench}.-</button>` : ''}
                        ${usableCost ? `<div class="text-[9.5px] text-slate-500 mt-1" title="ราคาเนื้อสุทธิหลังตัดแต่ง (Yield ${yieldPct}%)">สุทธิ ${yieldPct}%: <strong class="text-slate-700">${usableCost}.-</strong></div>` : ''}
                    </td>
                    <td class="p-3 whitespace-nowrap">
                        ${rm.piece_weight > 0 ? `
                            <div class="text-[11px] font-black text-slate-800">≈ ${Math.round(10000 / rm.piece_weight) / 10} ${esc(rm.piece_unit || 'ตัว')}/กก.
                                <span class="font-normal text-slate-500">(${rm.piece_weight} g/${esc(rm.piece_unit || 'ตัว')}${rm.piece_weight !== rm.default_piece_weight ? ' • ปรับแล้ว' : ''})</span></div>
                            <div class="flex items-center gap-1 mt-1 text-[10px] text-slate-600">
                                ชั่ง <input id="size-kg-${esc(rm.id)}" type="number" step="any" min="0" value="1" class="w-11 text-center p-0.5 border border-slate-300 rounded bg-slate-50" /> กก. ได้
                                <input id="size-pcs-${esc(rm.id)}" type="number" step="any" min="0" placeholder="ตัว" class="w-12 text-center p-0.5 border border-slate-300 rounded bg-slate-50" />
                                <button type="button" onclick="startSizeUpdateFromKg('${esc(rm.id)}')" class="px-1.5 py-0.5 rounded bg-blue-600 text-white font-bold">อัป</button>
                            </div>
                            <div class="flex items-center gap-1 mt-1 text-[10px] text-slate-600">
                                g/${esc(rm.piece_unit || 'ตัว')}:
                                <input type="number" step="any" min="0" value="${rm.piece_weight}" onchange="startSizeUpdate('${esc(rm.id)}', this.value)" class="w-12 text-center p-0.5 border border-slate-300 rounded bg-slate-50" />
                                ${rm.piece_weight !== rm.default_piece_weight ? `<button type="button" onclick="resetPieceWeight('${esc(rm.id)}')" class="px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 font-bold">คืนค่า</button>` : ''}
                            </div>
                        ` : '<span class="text-slate-300">-</span>'}
                    </td>
                </tr>`;
        });

        html += `
                    </tbody>
                </table>
            </div>
            <div class="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 px-1">
                <div>📌 อ้างอิง: ${esc(benchmarksMeta?.region || 'ตลาดค้าส่งกลางไทย')} • ข้อมูลอัปเดตอัตโนมัติรายสัปดาห์ผ่าน GitHub Actions หรือกด "นำเข้าใบราคา LINE/CSV"</div>
                <button type="button" onclick="MarketEngine.exportBenchmarksJSON()" class="text-blue-600 hover:underline font-bold">📥 Export market_benchmarks.json</button>
            </div>
        `;

        container.innerHTML = html;
    }

    // ---------------------------------------------------------------------
    // Price Mutations (with ±50% Sanity Guard + PortionBalancer Hook)
    // ---------------------------------------------------------------------
    function updateCustomPriceGuarded(rmId, val) {
        const rm = appData.raw_materials[rmId];
        if (!rm) return;
        const num = parseFloat(val);
        if (isNaN(num) || num <= 0) { renderCurrentTab(); return; }
        const ref = getBenchmarkPrice(rm) || getActiveDisplayPrice(rm);
        if (ref > 0) {
            const pct = Math.abs(num - ref) / ref * 100;
            if (pct > 50) {
                const ok = confirm(`⚠️ ราคาที่กรอกต่างจากราคากลาง/เดิมเกิน ±50%!\n"${rm.name}": ${ref}.- → ${num}.- / ${rm.display_unit} (${num > ref ? '+' : '-'}${pct.toFixed(1)}%)\nกรุณาตรวจสอบหน่วยก่อนยืนยันใช้ราคานี้`);
                if (!ok) { renderCurrentTab(); return; }
            }
        }
        window.updateCustomPrice(rmId, num);
    }

    function applyPriceSource(rmId, mode) {
        const rm = appData.raw_materials[rmId];
        if (!rm) return;
        const stats = computeBillStats();
        const st = stats[rmId] || {};
        const f = unitFactor(rm);

        if (mode === 'market') {
            if (rm.benchmark_price > 0) {
                rm.display_price = rm.benchmark_price;
                rm.market_price = Math.round((rm.benchmark_price / f) * 10000) / 10000;
                rm.benchmark_applied_date = rm.benchmark_updated;
            }
            rm.use_custom = false;
            rm.price_source = 'market';
        } else if (mode === 'bill' && st.latestPrice > 0) {
            rm.use_custom = true;
            rm.custom_price_display = st.latestPrice;
            rm.custom_price = Math.round((st.latestPrice / f) * 10000) / 10000;
            rm.price_source = 'bill';
        } else if (mode === 'avg30' && st.avg30d > 0) {
            rm.use_custom = true;
            rm.custom_price_display = st.avg30d;
            rm.custom_price = Math.round((st.avg30d / f) * 10000) / 10000;
            rm.price_source = 'avg30';
        } else {
            return;
        }

        recalculateAllDishes();
        saveData(true);
        publishCloudDelta();
        if (window.CatalogSync) CatalogSync.pushRm(rm.id, 'price');
        renderAll();
        showToast(`อัปเดต "${rm.name}" ใช้ราคาโหมด ${mode === 'market' ? 'ตลาดกลาง' : mode === 'bill' ? 'บิลล่าสุด' : 'เฉลี่ย 30 วัน'} (${getActiveDisplayPrice(rm)}.-) แล้ว`);
        if (window.PortionBalancer) window.PortionBalancer.onPricesChanged([rmId]);
    }

    function applySingleBenchmark(rmId) {
        applyPriceSource(rmId, 'market');
    }

    function applyAllBenchmarks(includeEstimates) {
        const changedIds = [];
        Object.values(appData.raw_materials).forEach(rm => {
            if (window.isHomemadeRm && isHomemadeRm(rm)) return;
            if (rm.use_custom) return;
            if (!(rm.benchmark_price > 0)) return;
            if (!includeEstimates && rm.benchmark_confidence === 'wholesale_est') return;
            if (Math.abs(rm.benchmark_price - Number(rm.display_price || 0)) <= 0.01) return;
            rm.display_price = rm.benchmark_price;
            rm.market_price = Math.round((rm.benchmark_price / unitFactor(rm)) * 10000) / 10000;
            rm.benchmark_applied_date = rm.benchmark_updated;
            rm.price_source = 'market';
            changedIds.push(rm.id);
        });
        if (changedIds.length === 0) {
            showToast('ไม่มีรายการที่ต้องอัปเดตเพิ่มเติม', 'info');
            return;
        }
        if (!confirm(`อัปเดตราคาคำนวณเมนูเป็นราคากลางใหม่จำนวน ${changedIds.length} รายการ?\n(รายการที่คุณตั้งราคาเอง/ใช้บิลจริงจะไม่ถูกแตะต้อง)`)) return;

        recalculateAllDishes();
        saveData(true);
        publishCloudDelta();
        if (window.CatalogSync) changedIds.forEach(id => CatalogSync.pushRm(id, 'price'));
        renderAll();
        showToast(`✅ อัปเดตราคากลางใหม่ ${changedIds.length} รายการแล้ว`);
        if (window.PortionBalancer) window.PortionBalancer.onPricesChanged(changedIds);
    }

    // ---------------------------------------------------------------------
    // Vendor Comparison + Yield % + Local Benchmark Modal
    // ---------------------------------------------------------------------
    function closeModal(id) {
        const el = document.getElementById(id);
        if (el) el.remove();
    }

    function openVendorModal(rmId) {
        ensureStores();
        const rm = appData.raw_materials[rmId];
        if (!rm) return;
        const st = computeBillStats()[rmId] || { vendors: {} };
        const quotes = appData.vendor_quotes[rmId] || [];
        const yieldPct = Number(rm.yield_pct) > 0 && Number(rm.yield_pct) <= 100 ? Number(rm.yield_pct) : 100;
        const bench = getBenchmarkPrice(rm);

        // Combine bill vendors + manual quotes sorted by usable price
        const rows = [];
        Object.values(st.vendors || {}).forEach(v => {
            rows.push({
                kind: 'bill', name: v.vendor, price: v.latest, avg: v.avg, min: v.min, max: v.max,
                date: v.latestDate, count: v.count, yieldPct, note: `ซื้อจริง ${v.count} บิล`,
                usable: r2(v.latest / (yieldPct / 100))
            });
        });
        quotes.forEach((qt, idx) => {
            const yp = Number(qt.yield_pct) > 0 ? Number(qt.yield_pct) : yieldPct;
            rows.push({
                kind: 'quote', idx, name: qt.vendor, price: Number(qt.price), avg: null, min: null, max: null,
                date: qt.date || '', count: 0, yieldPct: yp, note: qt.note || 'ราคาสำรวจ',
                usable: r2(Number(qt.price) / (yp / 100))
            });
        });
        rows.sort((a, b) => a.usable - b.usable);
        const bestUsable = rows.length ? rows[0].usable : null;

        const hist = (rm.benchmark_history || []).slice().reverse();

        closeModal('vendor-compare-modal');
        const div = document.createElement('div');
        div.id = 'vendor-compare-modal';
        div.className = 'fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3';
        div.innerHTML = `
            <div class="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
                <div class="p-4 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50">
                    <div>
                        <h3 class="font-black text-slate-900 text-base">🏪 เทียบซัพพลายเออร์ & Yield: ${esc(rm.name)}</h3>
                        <p class="text-[11px] text-slate-500">หมวด: ${esc(rm.category || '-')} • หน่วย: ${esc(rm.display_unit)} • ราคากลาง: <strong>${bench != null ? bench + '.-' : 'ยังไม่ตั้ง'}</strong></p>
                    </div>
                    <button type="button" onclick="document.getElementById('vendor-compare-modal')?.remove()" class="w-8 h-8 rounded-lg hover:bg-slate-200 font-bold text-slate-600">✕</button>
                </div>

                <div class="p-4 overflow-y-auto space-y-4 text-xs">
                    <!-- Quick KPIs -->
                    <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        <div class="p-2.5 rounded-xl bg-blue-50 border border-blue-200">
                            <div class="text-[10px] text-blue-700 font-bold">ราคากลางตลาด</div>
                            <div class="text-base font-black text-blue-900">${bench != null ? bench + '.-' : '-'}</div>
                            <div class="text-[10px] text-blue-600">${rm.benchmark_min && rm.benchmark_max ? `${rm.benchmark_min}–${rm.benchmark_max}.-` : ''}</div>
                        </div>
                        <div class="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
                            <div class="text-[10px] text-emerald-700 font-bold">บิลซื้อล่าสุด</div>
                            <div class="text-base font-black text-emerald-900">${st.latestPrice ? st.latestPrice + '.-' : '-'}</div>
                            <div class="text-[10px] text-emerald-600 truncate">${esc(st.latestVendor || 'ยังไม่มีบิล')}</div>
                        </div>
                        <div class="p-2.5 rounded-xl bg-indigo-50 border border-indigo-200">
                            <div class="text-[10px] text-indigo-700 font-bold">เฉลี่ย 7d / 30d</div>
                            <div class="text-sm font-black text-indigo-900 mt-0.5">${st.avg7d ? st.avg7d + '.-' : '-'} / ${st.avg30d ? st.avg30d + '.-' : '-'}</div>
                            <div class="text-[10px] text-indigo-600">ยอดซื้อ 30d: ${(st.spend30 || 0).toLocaleString('th-TH')}.-</div>
                        </div>
                        <div class="p-2.5 rounded-xl bg-amber-50 border border-amber-200">
                            <div class="text-[10px] text-amber-800 font-bold">Yield เนื้อสุทธิ (%)</div>
                            <div class="flex items-center gap-1 mt-0.5">
                                <input id="vc-yield" type="number" min="10" max="100" step="1" value="${yieldPct}" class="w-14 p-1 text-center font-black border border-amber-300 rounded bg-white text-xs" />
                                <button type="button" onclick="MarketEngine.saveYield('${esc(rmId)}')" class="px-2 py-1 rounded bg-amber-600 text-white font-bold text-[10px]">บันทึก</button>
                            </div>
                            <div class="text-[9.5px] text-amber-700 mt-0.5 truncate" title="${esc(rm.yield_note || '')}">${esc(rm.yield_note || 'สำหรับเทียบราคาสุทธิ')}</div>
                        </div>
                    </div>

                    <!-- Vendor Comparison Table -->
                    <div>
                        <h4 class="font-black text-slate-800 mb-1.5">📊 เปรียบเทียบทุกแหล่งซื้อ (เรียงจากราคาเนื้อสุทธิถูกที่สุด)</h4>
                        ${rows.length === 0
                            ? '<div class="p-4 rounded-xl bg-slate-50 border border-slate-200 text-center text-slate-400">ยังไม่มีประวัติบิลซื้อหรือราคาสำรวจ — เพิ่มราคาสำรวจจากเจ้าสำรองด้านล่างได้เลยครับ</div>'
                            : `<div class="overflow-x-auto rounded-xl border border-slate-200">
                                <table class="w-full text-left text-[11px] border-collapse">
                                    <thead class="bg-slate-100 text-slate-700 font-bold">
                                        <tr>
                                            <th class="p-2">ร้าน / แหล่งซื้อ</th>
                                            <th class="p-2 text-right">ราคาดิบ</th>
                                            <th class="p-2 text-center">Yield</th>
                                            <th class="p-2 text-right">ราคาเนื้อสุทธิ</th>
                                            <th class="p-2 text-center">เทียบตลาด</th>
                                            <th class="p-2">วันที่ / หมายเหตุ</th>
                                            <th class="p-2 text-center">จัดการ</th>
                                        </tr>
                                    </thead>
                                    <tbody class="divide-y divide-slate-100">
                                        ${rows.map(rw => {
                                            const v = computeVariance(rw.price, bench);
                                            const isBest = bestUsable != null && Math.abs(rw.usable - bestUsable) < 0.01 && rows.length > 1;
                                            return `
                                                <tr class="${isBest ? 'bg-emerald-50/60' : 'bg-white'}">
                                                    <td class="p-2 font-bold text-slate-800">
                                                        ${isBest ? '🏆 ' : ''}${esc(rw.name)}
                                                        <span class="ml-1 text-[9px] px-1 rounded ${rw.kind === 'bill' ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-800'}">${rw.kind === 'bill' ? 'บิลจริง' : 'สำรวจ'}</span>
                                                    </td>
                                                    <td class="p-2 text-right font-black">${rw.price}.-${rw.min != null && rw.min !== rw.max ? `<div class="text-[9px] text-slate-400 font-normal">${rw.min}–${rw.max}.-</div>` : ''}</td>
                                                    <td class="p-2 text-center">${rw.yieldPct}%</td>
                                                    <td class="p-2 text-right font-black text-indigo-800">${rw.usable}.-</td>
                                                    <td class="p-2 text-center">${v ? `<span class="font-bold ${v.level === 'over' ? 'text-rose-600' : v.level === 'near' ? 'text-amber-600' : 'text-emerald-700'}">${v.diff > 0 ? '+' : ''}${v.pct}%</span>` : '-'}</td>
                                                    <td class="p-2 text-slate-500 text-[10px]">${esc(rw.date)} ${rw.note ? `• ${esc(rw.note)}` : ''}</td>
                                                    <td class="p-2 text-center whitespace-nowrap">
                                                        <button type="button" onclick="MarketEngine.useQuotedPrice('${esc(rmId)}', ${rw.price})" class="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 font-bold text-[10px]">ใช้คำนวณ</button>
                                                        ${rw.kind === 'quote' ? `<button type="button" onclick="MarketEngine.deleteVendorQuote('${esc(rmId)}', ${rw.idx})" class="ml-1 px-1.5 py-0.5 rounded bg-rose-50 text-rose-600 border border-rose-200 font-bold text-[10px]">ลบ</button>` : ''}
                                                    </td>
                                                </tr>`;
                                        }).join('')}
                                    </tbody>
                                </table>
                            </div>`}
                    </div>

                    <!-- Add Vendor Quote Form -->
                    <div class="p-3 rounded-xl bg-emerald-50/60 border border-emerald-200 space-y-2">
                        <div class="font-black text-emerald-900">➕ เพิ่มราคาสำรวจจากเจ้าสำรอง (Quotation) เพื่อเทียบต่อรอง</div>
                        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
                            <input id="vq-vendor" type="text" placeholder="ชื่อร้าน/แพปลา (เช่น แพปลา B)" class="p-1.5 rounded-lg border border-emerald-300 bg-white text-xs col-span-2 sm:col-span-1" />
                            <input id="vq-price" type="number" step="any" placeholder="ราคา/${esc(rm.display_unit)}" class="p-1.5 rounded-lg border border-emerald-300 bg-white text-xs" />
                            <input id="vq-yield" type="number" min="10" max="100" value="${yieldPct}" placeholder="Yield %" class="p-1.5 rounded-lg border border-emerald-300 bg-white text-xs" />
                            <input id="vq-note" type="text" placeholder="เกรด/ไซส์/ค่าส่ง" class="p-1.5 rounded-lg border border-emerald-300 bg-white text-xs" />
                        </div>
                        <button type="button" onclick="MarketEngine.addVendorQuote('${esc(rmId)}')" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs">💾 บันทึกราคาสำรวจ</button>
                    </div>

                    <!-- Update Local Market Benchmark directly -->
                    <div class="p-3 rounded-xl bg-sky-50/70 border border-sky-200 space-y-2">
                        <div class="font-black text-sky-900">🏷️ อัปเดตราคากลางตลาดอ้างอิงของรายการนี้ (Local Benchmark)</div>
                        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
                            <input id="bm-price" type="number" step="any" value="${bench || ''}" placeholder="ราคากลาง" class="p-1.5 rounded-lg border border-sky-300 bg-white text-xs" />
                            <input id="bm-min" type="number" step="any" value="${rm.benchmark_min || ''}" placeholder="ต่ำสุด" class="p-1.5 rounded-lg border border-sky-300 bg-white text-xs" />
                            <input id="bm-max" type="number" step="any" value="${rm.benchmark_max || ''}" placeholder="สูงสุด" class="p-1.5 rounded-lg border border-sky-300 bg-white text-xs" />
                            <input id="bm-source" type="text" value="${esc(rm.benchmark_source || '')}" placeholder="แหล่งอ้างอิง" class="p-1.5 rounded-lg border border-sky-300 bg-white text-xs" />
                        </div>
                        <div class="flex flex-wrap items-center gap-2">
                            <input id="bm-url" type="url" value="${esc(rm.benchmark_url || '')}" placeholder="ลิงก์ต้นทาง (ถ้ามี)" class="flex-1 min-w-[200px] p-1.5 rounded-lg border border-sky-300 bg-white text-xs" />
                            <button type="button" onclick="MarketEngine.saveBenchmarkOverride('${esc(rmId)}')" class="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white font-bold text-xs">✅ อัปเดตราคากลาง (${todayISO()})</button>
                        </div>
                    </div>

                    <!-- History -->
                    ${hist.length > 0 ? `
                        <div>
                            <h4 class="font-black text-slate-700 mb-1">📈 ประวัติราคากลาง (${hist.length} รอบ)</h4>
                            <div class="flex flex-wrap gap-1.5">
                                ${hist.map(h => `<span class="px-2 py-1 rounded-lg bg-slate-100 border border-slate-200 text-[10.5px]"><strong>${esc(h.date)}</strong>: ${h.price}.-</span>`).join('')}
                            </div>
                        </div>` : ''}
                </div>
            </div>`;
        document.body.appendChild(div);
    }

    function saveYield(rmId) {
        const rm = appData.raw_materials[rmId];
        const v = parseFloat(document.getElementById('vc-yield')?.value);
        if (!rm || isNaN(v) || v < 10 || v > 100) return showToast('กรอก Yield ระหว่าง 10–100%', 'error');
        rm.yield_pct = Math.round(v);
        saveData(true);
        publishCloudDelta();
        renderAll();
        openVendorModal(rmId);
        showToast(`บันทึก Yield "${rm.name}" = ${rm.yield_pct}% แล้ว`);
    }

    function addVendorQuote(rmId) {
        ensureStores();
        const vendor = String(document.getElementById('vq-vendor')?.value || '').trim();
        const price = parseFloat(document.getElementById('vq-price')?.value);
        const yp = parseFloat(document.getElementById('vq-yield')?.value) || 100;
        const note = String(document.getElementById('vq-note')?.value || '').trim();
        if (!vendor || isNaN(price) || price <= 0) return showToast('กรอกชื่อร้านและราคาให้ครบ', 'error');
        if (!appData.vendor_quotes[rmId]) appData.vendor_quotes[rmId] = [];
        appData.vendor_quotes[rmId].push({ vendor, price: r2(price), yield_pct: Math.min(100, Math.max(10, Math.round(yp))), note, date: todayISO() });
        saveData(true);
        publishCloudDelta();
        renderCurrentTab();
        openVendorModal(rmId);
        showToast(`เพิ่มราคาสำรวจจาก "${vendor}" (${r2(price)}.-) แล้ว`);
    }

    function deleteVendorQuote(rmId, idx) {
        ensureStores();
        if (!appData.vendor_quotes[rmId]) return;
        appData.vendor_quotes[rmId].splice(idx, 1);
        saveData(true);
        publishCloudDelta();
        renderCurrentTab();
        openVendorModal(rmId);
    }

    function useQuotedPrice(rmId, price) {
        closeModal('vendor-compare-modal');
        updateCustomPriceGuarded(rmId, price);
    }

    function saveBenchmarkOverride(rmId) {
        ensureStores();
        const rm = appData.raw_materials[rmId];
        const price = parseFloat(document.getElementById('bm-price')?.value);
        const minP = parseFloat(document.getElementById('bm-min')?.value);
        const maxP = parseFloat(document.getElementById('bm-max')?.value);
        const source = String(document.getElementById('bm-source')?.value || 'ใบราคาพื้นที่').trim();
        const url = String(document.getElementById('bm-url')?.value || '').trim();
        if (!rm || isNaN(price) || price <= 0) return showToast('กรอกราคากลางให้ถูกต้อง', 'error');

        const d = todayISO();
        const st = recomputeHistory(rm.benchmark_history || [], r2(price), d);
        appData.market_overrides[rmId] = {
            price: r2(price),
            min: minP > 0 ? r2(minP) : r2(price),
            max: maxP > 0 ? r2(maxP) : r2(price),
            source, source_url: url, updated_at: d, confidence: 'local_quote',
            history: st.history
        };
        rm.benchmark_price = r2(price);
        rm.benchmark_min = appData.market_overrides[rmId].min;
        rm.benchmark_max = appData.market_overrides[rmId].max;
        rm.benchmark_source = source;
        rm.benchmark_url = url;
        rm.benchmark_updated = d;
        rm.benchmark_confidence = 'local_quote';
        rm.benchmark_history = st.history;
        rm.benchmark_prev_price = st.prevPrice;
        rm.benchmark_prev_date = st.prevDate;
        rm.benchmark_change_pct = st.changePct;
        rm.change_percent = st.changePct;
        rm.last_updated = d;
        if (appData.restaurant_info) appData.restaurant_info.last_market_sync = d;

        saveData(true);
        publishCloudDelta();
        renderAll();
        openVendorModal(rmId);
        showToast(`✅ อัปเดตราคากลาง "${rm.name}" เป็น ${r2(price)}.- (${d}) แล้ว`);
    }

    // ---------------------------------------------------------------------
    // LINE / CSV Quote Importer Modal
    // ---------------------------------------------------------------------
    let parsedImportRows = [];

    function fuzzyMatchRm(text) {
        const rms = Object.values(appData.raw_materials);
        const needle = normName(text);
        if (!needle) return '';
        let bestId = '';
        let bestScore = 0;
        const tokens = String(text || '').toLowerCase().split(/[\s,:/\-=()]+/).filter(t => t.length >= 2);

        rms.forEach(rm => {
            const rn = normName(rm.name);
            let score = 0;
            if (rn === needle) score = 100;
            else if (rn.includes(needle)) score = 70 + Math.min(20, needle.length);
            else if (needle.includes(rn)) score = 60;
            else {
                tokens.forEach(tk => {
                    if (rm.name.toLowerCase().includes(tk)) score += 15 + tk.length;
                });
            }
            if (score > bestScore) { bestScore = score; bestId = rm.id; }
        });
        return bestScore >= 18 ? bestId : '';
    }

    function parseQuoteLines(rawText) {
        const lines = String(rawText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const out = [];
        lines.forEach(line => {
            // CSV format: name, price[, min, max]
            if (line.includes(',')) {
                const parts = line.split(',').map(p => p.trim());
                const p = parseFloat(parts[1]);
                if (parts[0] && !isNaN(p) && p > 0) {
                    const mn = parseFloat(parts[2]);
                    const mx = parseFloat(parts[3]);
                    out.push({ raw: line, label: parts[0], price: r2(p), min: mn > 0 ? r2(mn) : null, max: mx > 0 ? r2(mx) : null, rmId: fuzzyMatchRm(parts[0]), checked: true });
                    return;
                }
            }
            // Freeform LINE format: "กุ้งขาว 45-50 215 บาท" or "หมึกไข่ 5/7 = 280" or "ปูม้า 180-220"
            const rangeM = line.match(/^(.*?)\s*[:=@-]?\s*(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*(?:บ\.?|บาท|\/.*)?$/);
            const singleM = line.match(/^(.*?)\s*[:=@]?\s+(\d+(?:\.\d+)?)\s*(?:บ\.?|บาท|\/.*)?$/);
            const eqM = line.match(/^(.*?)\s*[:=@]\s*(\d+(?:\.\d+)?)\s*(?:บ\.?|บาท|\/.*)?$/);

            let label = '', price = 0, min = null, max = null;
            if (eqM) {
                label = eqM[1].trim();
                price = parseFloat(eqM[2]);
            } else if (singleM) {
                label = singleM[1].trim();
                price = parseFloat(singleM[2]);
            } else if (rangeM && !/\d+\/\d+$/.test(rangeM[1])) {
                label = rangeM[1].trim();
                min = parseFloat(rangeM[2]);
                max = parseFloat(rangeM[3]);
                price = (min + max) / 2;
            }
            if (label && price > 0) {
                const rmId = fuzzyMatchRm(label);
                out.push({ raw: line, label, price: r2(price), min: min ? r2(min) : null, max: max ? r2(max) : null, rmId, checked: !!rmId });
            }
        });
        return out;
    }

    function openQuoteImport() {
        parsedImportRows = [];
        closeModal('quote-import-modal');
        const div = document.createElement('div');
        div.id = 'quote-import-modal';
        div.className = 'fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3';
        div.innerHTML = `
            <div class="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden">
                <div class="p-4 border-b border-slate-200 flex items-center justify-between bg-emerald-50">
                    <div>
                        <h3 class="font-black text-emerald-950 text-base">📋 นำเข้าใบราคาส่ง (วางข้อความ LINE / CSV)</h3>
                        <p class="text-[11px] text-emerald-800">เหมาะสำหรับอัปเดตราคาอาหารทะเลแพปลา/ตลาดท้องถิ่นทุกสัปดาห์ (1 รายการต่อ 1 บรรทัด)</p>
                    </div>
                    <button type="button" onclick="document.getElementById('quote-import-modal')?.remove()" class="w-8 h-8 rounded-lg hover:bg-emerald-200 font-bold text-emerald-900">✕</button>
                </div>
                <div class="p-4 overflow-y-auto space-y-3 text-xs">
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div>
                            <label class="block font-bold text-slate-700 mb-1">ชื่อแหล่งราคา / ซัพพลายเออร์</label>
                            <input id="qi-source" type="text" value="แพปลาท้องถิ่น (LINE)" class="w-full p-2 rounded-xl border border-slate-300 bg-slate-50 text-xs font-bold" />
                        </div>
                        <div>
                            <label class="block font-bold text-slate-700 mb-1">บันทึกเป็น</label>
                            <select id="qi-target" class="w-full p-2 rounded-xl border border-slate-300 bg-slate-50 text-xs font-bold">
                                <option value="benchmark">🏷️ ราคากลางตลาดท้องถิ่น (อัปเดตคอลัมน์ Benchmark + แนวโน้ม)</option>
                                <option value="quote">🏪 ราคาสำรวจเจ้าสำรอง (Vendor Quote เพื่อเทียบต่อรอง)</option>
                            </select>
                        </div>
                    </div>
                    <div>
                        <label class="block font-bold text-slate-700 mb-1">วางรายการราคา (เช่น <code>กุ้งขาว 45-50 215</code> หรือ <code>ปลาหมึกไข่,280,260,290</code>)</label>
                        <textarea id="qi-text" rows="5" placeholder="กุ้งขาว 45-50 215&#10;ปลาหมึกไข่ 5/7 = 275&#10;ปูม้าสด 290&#10;หอยแครง 145 บาท&#10;หมูสามชั้น,175,170,180" class="w-full p-2.5 rounded-xl border border-slate-300 bg-white font-mono text-xs focus:border-emerald-500 outline-none"></textarea>
                        <div class="mt-2 flex flex-wrap items-center gap-2">
                            <button type="button" onclick="MarketEngine.previewQuoteImport()" class="px-4 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold">🔍 แยกและจับคู่วัตถุดิบ</button>
                            <label class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 cursor-pointer ml-auto">
                                <input id="qi-apply-active" type="checkbox" class="w-4 h-4 rounded accent-emerald-600" />
                                <span>นำไปใช้คำนวณต้นทุนเมนูทันที (และเช็กการปรับสัดส่วนหลัก)</span>
                            </label>
                        </div>
                    </div>
                    <div id="qi-preview"></div>
                </div>
                <div class="p-3 border-t border-slate-200 bg-slate-50 flex justify-end gap-2">
                    <button type="button" onclick="document.getElementById('quote-import-modal')?.remove()" class="px-4 py-2 rounded-xl bg-white border border-slate-300 font-bold text-xs text-slate-700">ปิด</button>
                    <button id="qi-save-btn" type="button" disabled onclick="MarketEngine.commitQuoteImport()" class="px-4 py-2 rounded-xl bg-emerald-600 disabled:bg-slate-300 text-white font-black text-xs">✅ บันทึกรายการที่เลือก</button>
                </div>
            </div>`;
        document.body.appendChild(div);
    }

    function previewQuoteImport() {
        const txt = document.getElementById('qi-text')?.value || '';
        parsedImportRows = parseQuoteLines(txt);
        const box = document.getElementById('qi-preview');
        const btn = document.getElementById('qi-save-btn');
        if (!box) return;
        if (parsedImportRows.length === 0) {
            box.innerHTML = '<div class="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800">ไม่พบบรรทัดที่มีชื่อและตัวเลขราคา — ลองรูปแบบ <code>กุ้งขาว 215</code> หรือ <code>กุ้งขาว,215</code></div>';
            if (btn) btn.disabled = true;
            return;
        }
        const rmList = Object.values(appData.raw_materials).sort((a, b) => a.name.localeCompare(b.name, 'th'));
        box.innerHTML = `
            <div class="text-[11px] font-bold text-slate-700 mb-1">พบ ${parsedImportRows.length} บรรทัด — ตรวจสอบการจับคู่ก่อนกดบันทึก:</div>
            <div class="overflow-x-auto rounded-xl border border-slate-200 max-h-64">
                <table class="w-full text-left text-[11px] border-collapse">
                    <thead class="bg-slate-100 sticky top-0 font-bold">
                        <tr>
                            <th class="p-1.5 text-center w-8">✓</th>
                            <th class="p-1.5">ข้อความต้นฉบับ</th>
                            <th class="p-1.5">จับคู่กับวัตถุดิบในร้าน</th>
                            <th class="p-1.5 text-right">ราคาเดิม</th>
                            <th class="p-1.5 text-right">ราคาใหม่</th>
                            <th class="p-1.5 text-center">ต่างจากเดิม</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">
                        ${parsedImportRows.map((row, idx) => {
                            const rm = row.rmId ? appData.raw_materials[row.rmId] : null;
                            const oldP = rm ? (getBenchmarkPrice(rm) || getActiveDisplayPrice(rm)) : null;
                            const pct = oldP > 0 ? Math.round(((row.price - oldP) / oldP) * 1000) / 10 : null;
                            const wild = pct != null && Math.abs(pct) > 50;
                            return `
                                <tr class="${wild ? 'bg-rose-50' : ''}">
                                    <td class="p-1.5 text-center"><input type="checkbox" ${row.checked ? 'checked' : ''} onchange="MarketEngine.setImportRow(${idx},'checked',this.checked)" /></td>
                                    <td class="p-1.5 text-slate-600">${esc(row.label)}</td>
                                    <td class="p-1.5">
                                        <select onchange="MarketEngine.setImportRow(${idx},'rmId',this.value)" class="w-full p-1 rounded border border-slate-300 bg-white text-[11px]">
                                            <option value="">-- ไม่จับคู่ (ข้าม) --</option>
                                            ${rmList.map(r => `<option value="${esc(r.id)}" ${r.id === row.rmId ? 'selected' : ''}>${esc(r.name)} (/${esc(r.display_unit)})</option>`).join('')}
                                        </select>
                                    </td>
                                    <td class="p-1.5 text-right text-slate-500">${oldP != null ? oldP + '.-' : '-'}</td>
                                    <td class="p-1.5 text-right"><input type="number" step="any" value="${row.price}" onchange="MarketEngine.setImportRow(${idx},'price',this.value)" class="w-16 text-right p-0.5 rounded border border-slate-300 font-black" /></td>
                                    <td class="p-1.5 text-center font-bold ${wild ? 'text-rose-700' : pct > 0 ? 'text-rose-600' : pct < 0 ? 'text-emerald-600' : 'text-slate-400'}">
                                        ${pct != null ? `${wild ? '⚠️ ' : ''}${pct > 0 ? '+' : ''}${pct}%` : '-'}
                                    </td>
                                </tr>`;
                        }).join('')}
                    </tbody>
                </table>
            </div>`;
        if (btn) btn.disabled = false;
    }

    function setImportRow(idx, key, val) {
        if (!parsedImportRows[idx]) return;
        if (key === 'price') parsedImportRows[idx].price = r2(parseFloat(val) || 0);
        else if (key === 'rmId') {
            parsedImportRows[idx].rmId = val;
            parsedImportRows[idx].checked = !!val;
        } else parsedImportRows[idx][key] = val;
    }

    function commitQuoteImport() {
        ensureStores();
        const source = String(document.getElementById('qi-source')?.value || 'ใบราคาพื้นที่').trim();
        const target = document.getElementById('qi-target')?.value || 'benchmark';
        const applyActive = !!document.getElementById('qi-apply-active')?.checked;
        const selected = parsedImportRows.filter(r => r.checked && r.rmId && r.price > 0 && appData.raw_materials[r.rmId]);
        if (selected.length === 0) return showToast('ยังไม่ได้เลือกรายการที่จับคู่แล้ว', 'error');

        const d = todayISO();
        const changedIds = [];

        selected.forEach(row => {
            const rm = appData.raw_materials[row.rmId];
            if (target === 'benchmark') {
                const st = recomputeHistory(rm.benchmark_history || [], row.price, d);
                appData.market_overrides[rm.id] = {
                    price: row.price,
                    min: row.min || row.price,
                    max: row.max || row.price,
                    source, source_url: '', updated_at: d, confidence: 'local_quote',
                    history: st.history
                };
                rm.benchmark_price = row.price;
                rm.benchmark_min = row.min || row.price;
                rm.benchmark_max = row.max || row.price;
                rm.benchmark_source = source;
                rm.benchmark_url = '';
                rm.benchmark_updated = d;
                rm.benchmark_confidence = 'local_quote';
                rm.benchmark_history = st.history;
                rm.benchmark_prev_price = st.prevPrice;
                rm.benchmark_prev_date = st.prevDate;
                rm.benchmark_change_pct = st.changePct;
                rm.change_percent = st.changePct;
                rm.last_updated = d;
            } else {
                if (!appData.vendor_quotes[rm.id]) appData.vendor_quotes[rm.id] = [];
                appData.vendor_quotes[rm.id].push({
                    vendor: source, price: row.price, yield_pct: Number(rm.yield_pct) || 100,
                    note: row.raw !== row.label ? row.label : 'นำเข้าจากใบราคา', date: d
                });
            }

            if (applyActive) {
                const f = unitFactor(rm);
                if (target === 'benchmark') {
                    rm.display_price = row.price;
                    rm.market_price = Math.round((row.price / f) * 10000) / 10000;
                    rm.benchmark_applied_date = d;
                    rm.use_custom = false;
                    rm.price_source = 'market';
                } else {
                    rm.use_custom = true;
                    rm.custom_price_display = row.price;
                    rm.custom_price = Math.round((row.price / f) * 10000) / 10000;
                    rm.price_source = 'custom';
                }
                changedIds.push(rm.id);
            }
        });

        if (target === 'benchmark' && appData.restaurant_info) {
            appData.restaurant_info.last_market_sync = d;
        }
        recalculateAllDishes();
        saveData(true);
        publishCloudDelta();
        if (applyActive && window.CatalogSync) changedIds.forEach(id => CatalogSync.pushRm(id, 'price'));
        closeModal('quote-import-modal');
        renderAll();
        showToast(`✅ นำเข้า ${selected.length} รายการจาก "${source}" เรียบร้อยแล้ว`);
        if (applyActive && changedIds.length > 0 && window.PortionBalancer) {
            window.PortionBalancer.onPricesChanged(changedIds);
        }
    }

    function exportBenchmarksJSON() {
        const items = {};
        Object.values(appData.raw_materials).forEach(rm => {
            if (!(rm.benchmark_price > 0)) return;
            items[rm.id] = {
                price: rm.benchmark_price,
                min: rm.benchmark_min || rm.benchmark_price,
                max: rm.benchmark_max || rm.benchmark_price,
                unit: rm.display_unit || rm.unit,
                source: rm.benchmark_source || '',
                source_url: rm.benchmark_url || '',
                updated_at: rm.benchmark_updated || todayISO(),
                confidence: rm.benchmark_confidence || 'local_quote',
                default_yield_pct: Number(rm.yield_pct) || Number(rm.default_yield_pct) || 100,
                history: rm.benchmark_history || [{ date: todayISO(), price: rm.benchmark_price }]
            };
        });
        const out = {
            meta: Object.assign({}, benchmarksMeta || {}, {
                last_sync: appData.restaurant_info?.last_market_sync || todayISO(),
                exported_at: new Date().toISOString(),
                total_items: Object.keys(items).length
            }),
            items
        };
        const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `market_benchmarks_${todayISO()}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
    }

    window.MarketEngine = {
        loadMarketBenchmarks,
        render: renderEnhancedMarketPrices,
        computeBillStats,
        detectAnomalies,
        computeVariance,
        setFilter(f) { marketFilter = f; renderCurrentTab(); },
        setCategory(c) { marketCategoryFilter = c; renderCurrentTab(); },
        resetFilters() { marketFilter = 'all'; marketCategoryFilter = 'all'; renderCurrentTab(); },
        updateCustomPriceGuarded,
        applyPriceSource,
        applySingleBenchmark,
        applyAllBenchmarks,
        openVendorModal,
        saveYield,
        addVendorQuote,
        deleteVendorQuote,
        useQuotedPrice,
        saveBenchmarkOverride,
        openQuoteImport,
        previewQuoteImport,
        setImportRow,
        commitQuoteImport,
        exportBenchmarksJSON,
        isLoaded: () => benchmarksLoaded
    };
})();
