// =========================================================================
// portion_balancer.js — Auto-Portion Primary Ingredient Cost Balancer
// Adjusts primary ingredient portions (with quality guardrails, piece snap,
// indivisible-unit lock, baseline tracking & selling-price fallback) when
// market or purchase prices change so dishes stay at target profit margin.
// =========================================================================
(function () {
    'use strict';

    const INDIVISIBLE_UNITS = new Set(['ตัว', 'ฟอง', 'หลอด', 'ซอง', 'ชิ้น', 'ถ้วย', 'ลูก', 'แผ่น']);
    const DEFAULT_CFG = {
        autoApplyOnPriceChange: false, // Safe default: preview & confirm before changing kitchen specs
        targetMode: 'dish',            // 'dish' (use dish.target_cost_pct) | 'global'
        globalTargetPct: 35,           // 35% Food Cost = 65% GP
        deadbandLow: 27,               // Skip dishes already inside [27%, 36%]
        deadbandHigh: 36,
        direction: 'recover_to_base',  // 'reduce_only' | 'recover_to_base' | 'both'
        strategy: 'proportional',      // 'proportional' | 'changed_first' | 'highest_cost'
        maxReducePct: 20,              // Never cut below -20% of chef baseline
        maxIncreasePct: 15,            // Never add above +15% of chef baseline (in 'both' mode)
        stepGrams: 5,                  // Round g/ml to nearest 5g (or 10g / 1g)
        snapWholePieces: true,         // Snap countable weighed items (shrimp/wings) to whole pieces
        lockIndivisibleUnits: true,    // Lock whole units (ตัว/ฟอง/หลอด/ซอง)
        minPortionGrams: 15            // Absolute safety floor for g/ml primary items
    };

    const MAX_UNDO = 5;
    let modalState = null;

    const r1 = (n) => Math.round(Number(n || 0) * 10) / 10;
    const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
    const ceil5 = (n) => Math.ceil(Number(n || 0) / 5) * 5;
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

    function undoStorageKey() {
        const room = (typeof syncRoomCode !== 'undefined' && syncRoomCode) ? syncRoomCode : 'saensuk-main';
        return `saensuk_balancer_undo_${room}`;
    }

    function loadUndoStack() {
        try {
            const raw = localStorage.getItem(undoStorageKey());
            return raw ? JSON.parse(raw) : [];
        } catch (e) { return []; }
    }

    function saveUndoStack(stack) {
        try {
            localStorage.setItem(undoStorageKey(), JSON.stringify((stack || []).slice(0, MAX_UNDO)));
        } catch (e) { /* quota ignore */ }
    }

    function getConfig() {
        if (!appData) return Object.assign({}, DEFAULT_CFG);
        if (!appData.balancer_config || typeof appData.balancer_config !== 'object') {
            appData.balancer_config = Object.assign({}, DEFAULT_CFG);
        }
        return Object.assign({}, DEFAULT_CFG, appData.balancer_config);
    }

    function setConfig(patch) {
        if (!appData) return;
        appData.balancer_config = Object.assign(getConfig(), patch || {});
    }

    function ensureBaselines() {
        if (!appData || !Array.isArray(appData.dishes)) return;
        appData.dishes.forEach(dish => {
            if (!(Number(dish.baseline_price) > 0)) dish.baseline_price = Number(dish.price) || 0;
            (dish.items || []).forEach(it => {
                if (!(Number(it.baseline_portion) > 0) && Number(it.portion) > 0) {
                    it.baseline_portion = Number(it.portion);
                }
            });
        });
    }

    function syncDishBaselineFromCurrent(dish) {
        if (!dish) return;
        dish.baseline_price = Number(dish.price) || dish.baseline_price;
        (dish.items || []).forEach(it => {
            if (Number(it.portion) > 0) it.baseline_portion = Number(it.portion);
        });
    }

    function getItemUnitPrice(item) {
        const rm = appData && appData.raw_materials ? appData.raw_materials[item.rm_id] : null;
        if (!rm) return Number(item.unit_cost) || 0;
        return (rm.use_custom && rm.custom_price !== undefined) ? Number(rm.custom_price) : Number(rm.market_price || 0);
    }

    function isIndivisible(item) {
        return INDIVISIBLE_UNITS.has(String(item.unit || '').trim());
    }

    function roundPortion(rawVal, item, cfg, minAllowed, maxAllowed, preferDown) {
        const rm = appData && appData.raw_materials ? appData.raw_materials[item.rm_id] : null;
        const clamped = Math.max(minAllowed, Math.min(maxAllowed, rawVal));

        if (isIndivisible(item)) {
            const snapped = Math.max(1, Math.round(clamped));
            return Math.max(Math.ceil(minAllowed), Math.min(Math.floor(maxAllowed) || snapped, snapped));
        }

        // Weighed countable ingredient with piece_weight (e.g. shrimp 22g/ตัว)
        if (cfg.snapWholePieces && item.unit === 'g' && rm && Number(rm.piece_weight) > 0) {
            const pw = Number(rm.piece_weight);
            const loPcs = Math.max(1, Math.floor(clamped / pw));
            const hiPcs = Math.max(1, Math.ceil(clamped / pw));
            const loG = Math.round(loPcs * pw);
            const hiG = Math.round(hiPcs * pw);
            const cands = [loG, hiG].filter(g => g >= minAllowed - pw * 0.15 && g <= maxAllowed + pw * 0.15);
            if (cands.length === 1) return Math.max(cfg.minPortionGrams, cands[0]);
            if (cands.length === 2) {
                const dLo = Math.abs(loG - clamped);
                const dHi = Math.abs(hiG - clamped);
                if (preferDown && dLo <= dHi + pw * 0.2) return Math.max(cfg.minPortionGrams, loG);
                return Math.max(cfg.minPortionGrams, dLo <= dHi ? loG : hiG);
            }
        }

        const step = Math.max(1, Number(cfg.stepGrams) || 5);
        let rounded = preferDown ? Math.floor(clamped / step + 0.35) * step : Math.round(clamped / step) * step;
        if (rounded < minAllowed) rounded = Math.ceil(minAllowed / step) * step;
        if (rounded > maxAllowed) rounded = Math.floor(maxAllowed / step) * step;
        if (rounded < cfg.minPortionGrams) rounded = Math.min(Number(item.baseline_portion || item.portion), cfg.minPortionGrams);
        return Math.max(1, Math.round(rounded));
    }

    function dishTargetPct(dish, cfg) {
        if (cfg.targetMode === 'dish' && Number(dish.target_cost_pct) > 5 && Number(dish.target_cost_pct) < 85) {
            return Number(dish.target_cost_pct);
        }
        return Math.max(10, Math.min(80, Number(cfg.globalTargetPct) || 35));
    }

    // ---------------------------------------------------------------------
    // Pure Simulation: Plan Adjustment for 1 Dish (does NOT mutate appData)
    // ---------------------------------------------------------------------
    function planDishAdjustment(dish, cfg, changedRmIds = null, forceTarget = false) {
        const price = Number(dish.price) || 0;
        const targetPct = dishTargetPct(dish, cfg);
        const targetGpPct = r1(100 - targetPct);
        const minorCost = r2(price * 0.025);
        const psBudget = Math.max(0, price * ((targetPct - 2.5) / 100));

        const active = (dish.items || []).map((it, idx) => ({
            it, idx,
            unitCost: getItemUnitPrice(it),
            curPortion: Number(it.portion) || 0,
            basePortion: Number(it.baseline_portion || it.portion) || 0
        })).filter(x => !x.it.disabled);

        const oldPsCost = r2(active.reduce((s, x) => s + x.curPortion * x.unitCost, 0));
        const oldTotalCost = r2(oldPsCost + minorCost);
        const oldPct = price > 0 ? r1((oldTotalCost / price) * 100) : 0;
        const oldGp = r2(price - oldTotalCost);
        const oldGpPct = r1(100 - oldPct);

        const psRatio = Math.max(0.05, (targetPct - 2.5) / 100);
        const suggestedPriceKeepSpec = price > 0 ? Math.max(price, ceil5(oldPsCost / psRatio)) : price;

        const baseResult = {
            dish, targetPct, targetGpPct,
            oldCost: oldTotalCost, oldPct, oldGp, oldGpPct,
            newCost: oldTotalCost, newPct: oldPct, newGp: oldGp, newGpPct: oldGpPct,
            suggestedPriceAfterPortion: suggestedPriceKeepSpec,
            suggestedPriceKeepSpec,
            itemChanges: [],
            canApplyPortion: false,
            canApplyPrice: suggestedPriceKeepSpec > price,
            status: 'ok_in_band',
            reason: ''
        };

        if (price <= 0) return baseResult;

        if (dish.balancer_locked && !forceTarget) {
            baseResult.status = 'locked';
            baseResult.reason = 'ล็อกเมนูไว้ (ห้ามปรับสัดส่วน)';
            return baseResult;
        }

        const tooHigh = oldPct > Number(cfg.deadbandHigh);
        const tooLow = oldPct < Number(cfg.deadbandLow);
        const belowBaseline = active.some(x => x.it.type === 'primary' && x.curPortion < x.basePortion - 0.01);

        // Decide whether dish needs balancing
        let needAdjust = forceTarget && Math.abs(oldPct - targetPct) > 0.4;
        if (!forceTarget) {
            if (tooHigh) needAdjust = true;
            else if (cfg.direction === 'both' && tooLow) needAdjust = true;
            else if (cfg.direction === 'recover_to_base' && oldPct < targetPct - 1.0 && belowBaseline) needAdjust = true;
        }
        if (!needAdjust) {
            baseResult.status = 'ok_in_band';
            return baseResult;
        }

        // If direction is reduce_only and dish is not over target, skip
        if (cfg.direction === 'reduce_only' && oldTotalCost <= price * (targetPct / 100) + 0.01) {
            baseResult.status = 'ok_in_band';
            return baseResult;
        }

        // Partition into adjustable primary vs fixed
        const adj = [];
        let fixedCost = 0;
        active.forEach(x => {
            const isPrim = x.it.type === 'primary';
            const lockedItem = !!x.it.balancer_locked;
            const indivBlocked = cfg.lockIndivisibleUnits && isIndivisible(x.it);
            if (isPrim && !lockedItem && !indivBlocked && x.unitCost > 0 && x.curPortion > 0) {
                adj.push(x);
            } else {
                fixedCost += x.curPortion * x.unitCost;
            }
        });

        if (adj.length === 0) {
            baseResult.status = 'price_only';
            baseResult.reason = 'วัตถุดิบหลักเป็นหน่วยนับตัว/ชิ้น หรือถูกล็อกทั้งหมด — แนะนำปรับราคาขาย';
            return baseResult;
        }

        const curAdjCost = adj.reduce((s, x) => s + x.curPortion * x.unitCost, 0);
        const availAdjBudget = psBudget - fixedCost;
        const preferDown = availAdjBudget < curAdjCost;

        // Compute guardrail bounds relative to chef baseline_portion
        const maxRed = Math.max(0, Math.min(60, Number(cfg.maxReducePct) || 0)) / 100;
        const maxInc = cfg.direction === 'both'
            ? Math.max(0, Math.min(60, Number(cfg.maxIncreasePct) || 0)) / 100
            : 0; // recover_to_base & reduce_only never exceed 100% of baseline

        const bounds = adj.map(x => {
            const minP = isIndivisible(x.it)
                ? Math.max(1, Math.round(x.basePortion * (1 - maxRed)))
                : Math.max(Math.min(x.basePortion, cfg.minPortionGrams), x.basePortion * (1 - maxRed));
            const maxP = cfg.direction === 'reduce_only'
                ? x.curPortion
                : (isIndivisible(x.it) ? Math.max(1, Math.round(x.basePortion * (1 + maxInc))) : x.basePortion * (1 + maxInc));
            return { x, minP, maxP: Math.max(minP, maxP), proposed: x.curPortion, clamped: false };
        });

        const changedSet = changedRmIds && changedRmIds.length ? new Set(changedRmIds) : null;

        // Helper: distribute cost delta (targetBudget - currentSum) across a subset proportionally
        const distributeProportional = (subset, targetSubBudget) => {
            let remaining = subset.slice();
            let remBudget = targetSubBudget;
            for (let pass = 0; pass < 4 && remaining.length > 0; pass++) {
                const subCost = remaining.reduce((s, b) => s + b.proposed * b.x.unitCost, 0);
                if (subCost <= 0) break;
                const factor = Math.max(0, remBudget / subCost);
                const nextRem = [];
                let lockedCost = 0;
                remaining.forEach(b => {
                    const raw = b.proposed * factor;
                    if (raw <= b.minP + 1e-6) {
                        b.proposed = b.minP;
                        b.clamped = true;
                        lockedCost += b.proposed * b.x.unitCost;
                    } else if (raw >= b.maxP - 1e-6) {
                        b.proposed = b.maxP;
                        b.clamped = true;
                        lockedCost += b.proposed * b.x.unitCost;
                    } else {
                        b.proposed = raw;
                        nextRem.push(b);
                    }
                });
                if (nextRem.length === remaining.length) break;
                remBudget -= lockedCost;
                remaining = nextRem;
            }
        };

        if (cfg.strategy === 'changed_first' && changedSet && bounds.some(b => changedSet.has(b.x.it.rm_id))) {
            const pri = bounds.filter(b => changedSet.has(b.x.it.rm_id));
            const oth = bounds.filter(b => !changedSet.has(b.x.it.rm_id));
            const othCost = oth.reduce((s, b) => s + b.proposed * b.x.unitCost, 0);
            distributeProportional(pri, availAdjBudget - othCost);
            const afterPriCost = pri.reduce((s, b) => s + b.proposed * b.x.unitCost, 0);
            if (Math.abs((afterPriCost + othCost) - availAdjBudget) > 0.5 && oth.length > 0) {
                distributeProportional(oth, availAdjBudget - afterPriCost);
            }
        } else if (cfg.strategy === 'highest_cost' || (cfg.strategy === 'changed_first' && !changedSet)) {
            const ordered = bounds.slice().sort((a, b) => (b.x.curPortion * b.x.unitCost) - (a.x.curPortion * a.x.unitCost));
            let needDelta = availAdjBudget - curAdjCost; // negative means cut cost
            ordered.forEach(b => {
                if (Math.abs(needDelta) < 0.25) return;
                const curC = b.proposed * b.x.unitCost;
                const desiredC = curC + needDelta;
                const desiredP = desiredC / b.x.unitCost;
                if (desiredP <= b.minP) {
                    b.proposed = b.minP; b.clamped = true;
                } else if (desiredP >= b.maxP) {
                    b.proposed = b.maxP; b.clamped = true;
                } else {
                    b.proposed = desiredP;
                }
                needDelta -= (b.proposed * b.x.unitCost - curC);
            });
        } else {
            // proportional (default): preserves original protein ratios on the plate
            distributeProportional(bounds, availAdjBudget);
        }

        // Round every adjusted portion to practical kitchen step / whole pieces
        const itemChanges = [];
        let newAdjCost = 0;
        let anyClamped = false;

        bounds.forEach(b => {
            const finalP = roundPortion(b.proposed, b.x.it, cfg, b.minP, b.maxP, preferDown);
            const rm = appData.raw_materials[b.x.it.rm_id];
            const isPiece = b.x.it.unit === 'g' && rm && Number(rm.piece_weight) > 0;
            const pieceInfo = isPiece && typeof formatPieces === 'function'
                ? `${formatPieces(b.x.curPortion, rm)} → ${formatPieces(finalP, rm)} ${rm.piece_unit || 'ตัว'}` : '';
            newAdjCost += finalP * b.x.unitCost;
            if (b.clamped) anyClamped = true;

            if (Math.abs(finalP - b.x.curPortion) >= 0.01) {
                const deltaVsBasePct = b.x.basePortion > 0 ? r1(((finalP - b.x.basePortion) / b.x.basePortion) * 100) : 0;
                itemChanges.push({
                    idx: b.x.idx,
                    rm_id: b.x.it.rm_id,
                    rm_name: b.x.it.rm_name || (rm ? rm.name : b.x.it.rm_id),
                    unit: b.x.it.unit,
                    oldPortion: b.x.curPortion,
                    newPortion: finalP,
                    baselinePortion: b.x.basePortion,
                    deltaPortion: r1(finalP - b.x.curPortion),
                    deltaVsBasePct,
                    clamped: b.clamped,
                    pieceInfo
                });
            }
        });

        const newPsCost = r2(fixedCost + newAdjCost);
        const newTotalCost = r2(newPsCost + minorCost);
        const newPct = r1((newTotalCost / price) * 100);
        const newGp = r2(price - newTotalCost);
        const newGpPct = r1(100 - newPct);
        const suggestedPriceAfterPortion = Math.max(price, ceil5(newPsCost / psRatio));

        const stillOver = newPct > Math.max(targetPct + 0.8, Number(cfg.deadbandHigh));
        let status = 'adjusted_hit';
        let reason = '';
        if (itemChanges.length === 0) {
            status = stillOver ? 'price_only' : 'no_change';
            reason = stillOver ? `ชนเพดานลดสูงสุด (-${cfg.maxReducePct}%) แล้ว แนะนำปรับราคาขาย` : 'ใกล้เคียงเป้าที่สุดแล้วหลังปัดเศษครัว';
        } else if (stillOver || anyClamped) {
            status = stillOver ? 'adjusted_clamped' : 'adjusted_hit';
            if (stillOver) reason = `ลดถึงขอบเขต -${cfg.maxReducePct}% แล้วยังเกินเป้า (${newPct}%) — แนะนำปรับราคาขายร่วมด้วย`;
        }

        return {
            dish, targetPct, targetGpPct,
            oldCost: oldTotalCost, oldPct, oldGp, oldGpPct,
            newCost: newTotalCost, newPct, newGp, newGpPct,
            suggestedPriceAfterPortion,
            suggestedPriceKeepSpec,
            itemChanges,
            canApplyPortion: itemChanges.length > 0,
            canApplyPrice: suggestedPriceKeepSpec > price,
            status,
            reason
        };
    }

    function applyPlans(actions, label = 'ปรับสัดส่วนหลักอัตโนมัติ') {
        if (!actions || actions.length === 0) return 0;
        ensureBaselines();
        const backup = {
            at: Date.now(),
            label,
            dishes: []
        };
        let count = 0;

        actions.forEach(act => {
            const { plan, mode } = act; // mode: 'portion' | 'price_keep_spec' | 'both'
            const dish = plan.dish;
            if (!dish) return;
            const willChangePortion = (mode === 'portion' || mode === 'both') && plan.itemChanges.length > 0;
            const targetPrice = mode === 'both' ? plan.suggestedPriceAfterPortion : (mode === 'price_keep_spec' ? plan.suggestedPriceKeepSpec : dish.price);
            const willChangePrice = (mode === 'price_keep_spec' || mode === 'both') && targetPrice > dish.price;
            if (!willChangePortion && !willChangePrice) return;

            backup.dishes.push({
                id: dish.id,
                price: dish.price,
                items: JSON.parse(JSON.stringify(dish.items)),
                updated_at: dish.updated_at || null,
                is_customized: !!dish.is_customized
            });

            if (willChangePortion) {
                plan.itemChanges.forEach(ch => {
                    if (dish.items[ch.idx]) dish.items[ch.idx].portion = ch.newPortion;
                });
            }
            if (willChangePrice) {
                dish.price = targetPrice;
            }
            dish.is_customized = true;
            if (typeof markDishUpdated === 'function') markDishUpdated(dish);
            count++;
        });

        if (count === 0) return 0;

        const stack = loadUndoStack();
        stack.unshift(backup);
        saveUndoStack(stack);

        recalculateAllDishes();
        saveData(true);
        publishCloudDelta();
        renderAll();
        return count;
    }

    function undoLast() {
        const stack = loadUndoStack();
        if (stack.length === 0) {
            showToast('ไม่มีรายการปรับสัดส่วนให้เลิกทำ', 'info');
            return false;
        }
        const snap = stack.shift();
        let restored = 0;
        (snap.dishes || []).forEach(prev => {
            const dish = (appData.dishes || []).find(d => d.id === prev.id);
            if (!dish) return;
            dish.price = prev.price;
            dish.items = prev.items;
            dish.updated_at = prev.updated_at;
            dish.is_customized = prev.is_customized;
            restored++;
        });
        saveUndoStack(stack);
        recalculateAllDishes();
        saveData(true);
        publishCloudDelta();
        renderAll();
        if (document.getElementById('balancer-modal')) renderModal();
        showToast(`↩️ ย้อนกลับการปรับสัดส่วน ${restored} เมนูเรียบร้อยแล้ว`);
        return true;
    }

    function restoreDishBaseline(dishId) {
        const dish = (appData.dishes || []).find(d => d.id === dishId);
        if (!dish) return;
        const backup = {
            at: Date.now(), label: `คืนสเปกฐาน: ${dish.name}`,
            dishes: [{ id: dish.id, price: dish.price, items: JSON.parse(JSON.stringify(dish.items)), updated_at: dish.updated_at || null, is_customized: !!dish.is_customized }]
        };
        let changed = false;
        (dish.items || []).forEach(it => {
            if (Number(it.baseline_portion) > 0 && Number(it.portion) !== Number(it.baseline_portion)) {
                it.portion = Number(it.baseline_portion);
                changed = true;
            }
        });
        if (!changed) return showToast('เมนูนี้อยู่ที่สเปกฐานเดิมแล้ว', 'info');
        const stack = loadUndoStack();
        stack.unshift(backup);
        saveUndoStack(stack);
        if (typeof markDishUpdated === 'function') markDishUpdated(dish);
        recalculateAllDishes();
        saveData(true);
        publishCloudDelta();
        renderAll();
        if (document.getElementById('balancer-modal')) renderModal();
        showToast(`⏪ คืนสเปกฐาน "${dish.name}" แล้ว`);
    }

    function restoreAllBaselines() {
        ensureBaselines();
        const dirty = (appData.dishes || []).filter(d => (d.items || []).some(it => Number(it.baseline_portion) > 0 && Math.abs(Number(it.portion) - Number(it.baseline_portion)) > 0.01));
        if (dirty.length === 0) return showToast('ทุกเมนูอยู่ที่สเปกฐานเดิมอยู่แล้ว', 'info');
        if (!confirm(`คืนปริมาณวัตถุดิบกลับไปเป็น "สเปกฐานเดิม" ทั้งหมด ${dirty.length} เมนู? (สามารถกด Undo ได้)`)) return;
        const backup = {
            at: Date.now(), label: 'คืนสเปกฐานทั้งหมด',
            dishes: dirty.map(d => ({ id: d.id, price: d.price, items: JSON.parse(JSON.stringify(d.items)), updated_at: d.updated_at || null, is_customized: !!d.is_customized }))
        };
        dirty.forEach(d => {
            (d.items || []).forEach(it => {
                if (Number(it.baseline_portion) > 0) it.portion = Number(it.baseline_portion);
            });
            if (typeof markDishUpdated === 'function') markDishUpdated(d);
        });
        const stack = loadUndoStack();
        stack.unshift(backup);
        saveUndoStack(stack);
        recalculateAllDishes();
        saveData(true);
        publishCloudDelta();
        renderAll();
        if (document.getElementById('balancer-modal')) renderModal();
        showToast(`⏪ คืนสเปกฐาน ${dirty.length} เมนูเรียบร้อยแล้ว`);
    }

    // ---------------------------------------------------------------------
    // Reactive Hook when any ingredient price changes
    // ---------------------------------------------------------------------
    function showFloatingNotice(html) {
        let bar = document.getElementById('balancer-floating-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'balancer-floating-bar';
            bar.className = 'fixed bottom-16 md:bottom-4 left-4 right-4 md:left-auto md:right-4 md:max-w-lg z-40 print:hidden';
            document.body.appendChild(bar);
        }
        bar.innerHTML = html;
        clearTimeout(bar._timer);
        bar._timer = setTimeout(() => { if (bar) bar.remove(); }, 14000);
    }

    function onPricesChanged(changedRmIds = []) {
        if (!appData || !Array.isArray(appData.dishes)) return;
        ensureBaselines();
        const cfg = getConfig();
        const idSet = new Set(changedRmIds);
        const affectedDishes = changedRmIds.length > 0
            ? appData.dishes.filter(d => (d.items || []).some(it => !it.disabled && idSet.has(it.rm_id)))
            : appData.dishes;

        if (affectedDishes.length === 0) return;
        const plans = affectedDishes.map(d => planDishAdjustment(d, cfg, changedRmIds, false));
        const actionable = plans.filter(p => p.canApplyPortion);
        const needPriceOnly = plans.filter(p => p.status === 'price_only' || p.status === 'adjusted_clamped');

        if (actionable.length === 0 && needPriceOnly.length === 0) return;

        if (cfg.autoApplyOnPriceChange && actionable.length > 0) {
            const applied = applyPlans(actionable.map(p => ({ plan: p, mode: 'portion' })), 'ปรับอัตโนมัติตามราคาเปลี่ยน');
            showFloatingNotice(`
                <div class="bg-violet-900 text-white rounded-2xl shadow-2xl p-3.5 border border-violet-500 text-xs flex flex-col gap-2">
                    <div class="flex items-start justify-between gap-2">
                        <div>
                            <div class="font-black">⚡ ปรับสัดส่วนหลักอัตโนมัติแล้ว ${applied} เมนู</div>
                            <div class="text-[11px] text-violet-200 mt-0.5">
                                รักษาเป้าหมายกำไรตามกฎ (ลดไม่เกิน -${cfg.maxReducePct}%, ปัด ${cfg.snapWholePieces ? 'ตัวเต็ม/' : ''}${cfg.stepGrams}g)
                                ${needPriceOnly.length > 0 ? `• อีก ${needPriceOnly.length} เมนูแนะนำปรับราคาขาย` : ''}
                            </div>
                        </div>
                        <button type="button" onclick="this.closest('#balancer-floating-bar')?.remove()" class="text-violet-300 hover:text-white font-bold">✕</button>
                    </div>
                    <div class="flex flex-wrap gap-2">
                        <button type="button" onclick="PortionBalancer.undoLast(); this.closest('#balancer-floating-bar')?.remove();" class="px-2.5 py-1 rounded-lg bg-amber-400 text-slate-950 font-black">↩️ เลิกทำ (Undo)</button>
                        <button type="button" onclick="PortionBalancer.openModal({ changedRmIds: ${esc(JSON.stringify(changedRmIds))} }); this.closest('#balancer-floating-bar')?.remove();" class="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white font-bold">👁️ ดูรายละเอียด</button>
                        <button type="button" onclick="if(typeof selectRecentUpdatedDishes==='function'){ document.querySelector('.nav-tab[data-tab=prep-board]')?.click(); selectRecentUpdatedDishes(); } this.closest('#balancer-floating-bar')?.remove();" class="px-2.5 py-1 rounded-lg bg-emerald-500 text-white font-bold">🖨️ เลือกพิมพ์ใบครัว</button>
                    </div>
                </div>`);
        } else {
            const totalFlagged = new Set(actionable.concat(needPriceOnly).map(p => p.dish.id)).size;
            showFloatingNotice(`
                <div class="bg-slate-900 text-white rounded-2xl shadow-2xl p-3.5 border border-amber-400 text-xs flex flex-col gap-2">
                    <div class="flex items-start justify-between gap-2">
                        <div>
                            <div class="font-black text-amber-300">⚖️ ราคาเปลี่ยน — มี ${totalFlagged} เมนูหลุดกรอบต้นทุน (${cfg.deadbandLow}–${cfg.deadbandHigh}%)</div>
                            <div class="text-[11px] text-slate-300 mt-0.5">ปรับสัดส่วนหลักได้ ${actionable.length} เมนู • แนะนำปรับราคาขาย ${needPriceOnly.length} เมนู</div>
                        </div>
                        <button type="button" onclick="this.closest('#balancer-floating-bar')?.remove()" class="text-slate-400 hover:text-white font-bold">✕</button>
                    </div>
                    <div class="flex gap-2">
                        <button type="button" onclick="PortionBalancer.openModal({ changedRmIds: ${esc(JSON.stringify(changedRmIds))} }); this.closest('#balancer-floating-bar')?.remove();" class="px-3 py-1.5 rounded-lg bg-violet-500 hover:bg-violet-400 text-white font-black">⚖️ ดูแผนปรับสัดส่วนทันที</button>
                        <button type="button" onclick="this.closest('#balancer-floating-bar')?.remove()" class="px-2.5 py-1.5 rounded-lg bg-white/10 text-slate-200 font-semibold">ไว้ทีหลัง</button>
                    </div>
                </div>`);
        }
    }

    // ---------------------------------------------------------------------
    // Single-dish quick balance inside Dish Editor
    // ---------------------------------------------------------------------
    function quickBalanceDish(dishId) {
        openModal({ onlyDishId: dishId, forceTarget: true });
    }

    // ---------------------------------------------------------------------
    // Interactive Preview & Configuration Modal
    // ---------------------------------------------------------------------
    function openModal(opts = {}) {
        ensureBaselines();
        modalState = {
            onlyDishId: opts.onlyDishId || null,
            changedRmIds: opts.changedRmIds || [],
            forceTarget: !!opts.forceTarget,
            filter: opts.onlyDishId ? 'all' : 'actionable', // actionable | all | price | clamped | locked
            selectedModes: {}, // dishId -> 'portion' | 'price_keep_spec' | 'both' | 'skip'
            selectForPrint: false
        };
        renderModal();
    }

    function computeModalPlans() {
        const cfg = getConfig();
        const dishes = modalState.onlyDishId
            ? (appData.dishes || []).filter(d => d.id === modalState.onlyDishId)
            : (appData.dishes || []);
        const plans = dishes.map(d => planDishAdjustment(d, cfg, modalState.changedRmIds, modalState.forceTarget));
        plans.forEach(p => {
            if (!modalState.selectedModes[p.dish.id]) {
                if (p.canApplyPortion) modalState.selectedModes[p.dish.id] = 'portion';
                else modalState.selectedModes[p.dish.id] = 'skip';
            }
        });
        return plans;
    }

    function renderModal() {
        if (!modalState || !appData) return;
        const cfg = getConfig();
        const plans = computeModalPlans();
        const undoCount = loadUndoStack().length;

        const cntHit = plans.filter(p => p.status === 'adjusted_hit').length;
        const cntClamped = plans.filter(p => p.status === 'adjusted_clamped').length;
        const cntPriceOnly = plans.filter(p => p.status === 'price_only').length;
        const cntLocked = plans.filter(p => p.status === 'locked').length;
        const cntActionable = plans.filter(p => p.status !== 'ok_in_band' && p.status !== 'no_change').length;

        const shown = plans.filter(p => {
            if (modalState.filter === 'actionable') return p.status !== 'ok_in_band' && p.status !== 'no_change';
            if (modalState.filter === 'price') return p.status === 'price_only' || p.status === 'adjusted_clamped';
            if (modalState.filter === 'clamped') return p.status === 'adjusted_clamped';
            if (modalState.filter === 'locked') return p.status === 'locked';
            return true;
        });

        // Compute average Food Cost before vs after selected actions
        const allDishes = appData.dishes || [];
        const planById = {};
        plans.forEach(p => { planById[p.dish.id] = p; });
        let sumOldPct = 0, sumNewPct = 0, selectedCount = 0;
        allDishes.forEach(d => {
            const p = planById[d.id];
            const mode = p ? (modalState.selectedModes[d.id] || 'skip') : 'skip';
            sumOldPct += Number(d.total_cost_pct || 0);
            if (!p || mode === 'skip') {
                sumNewPct += Number(d.total_cost_pct || 0);
            } else if (mode === 'portion' && p.canApplyPortion) {
                sumNewPct += p.newPct; selectedCount++;
            } else if (mode === 'price_keep_spec' && p.canApplyPrice) {
                const np = p.suggestedPriceKeepSpec;
                const nc = (d.primary_secondary_cost || 0) + np * 0.025;
                sumNewPct += (nc / np) * 100; selectedCount++;
            } else if (mode === 'both' && (p.canApplyPortion || p.suggestedPriceAfterPortion > d.price)) {
                const np = p.suggestedPriceAfterPortion;
                const psNew = p.newCost - (d.price * 0.025);
                sumNewPct += ((psNew + np * 0.025) / np) * 100; selectedCount++;
            } else {
                sumNewPct += Number(d.total_cost_pct || 0);
            }
        });
        const avgOld = allDishes.length ? r1(sumOldPct / allDishes.length) : 0;
        const avgNew = allDishes.length ? r1(sumNewPct / allDishes.length) : 0;

        const existing = document.getElementById('balancer-modal');
        const el = existing || document.createElement('div');
        el.id = 'balancer-modal';
        el.className = 'fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4';

        el.innerHTML = `
            <div class="bg-white rounded-2xl shadow-2xl w-full max-w-6xl max-h-[93vh] flex flex-col overflow-hidden">
                <!-- Header -->
                <div class="p-4 border-b border-slate-200 bg-gradient-to-r from-violet-50 to-indigo-50 flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h3 class="font-black text-violet-950 text-base sm:text-lg flex items-center gap-2">
                            ⚖️ ระบบปรับสัดส่วนวัตถุดิบหลักอัตโนมัติ (Auto-Portion Cost Balancer)
                            ${modalState.onlyDishId ? `<span class="text-xs px-2 py-0.5 rounded-full bg-violet-200 text-violet-900">โหมดรายเมนู</span>` : ''}
                        </h3>
                        <p class="text-[11px] text-violet-800 mt-0.5">
                            ปรับเฉพาะ <strong>วัตถุดิบหลัก (Primary)</strong> ภายใต้กรอบคุณภาพ (ไม่ลดจนจานโหรงเหรง) เทียบกับสเปกฐานเดิมเสมอ — ป้องกันการปรับซ้ำจนปริมาณหาย
                        </p>
                    </div>
                    <div class="flex items-center gap-2">
                        <label class="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs font-bold cursor-pointer ${cfg.autoApplyOnPriceChange ? 'bg-violet-700 text-white border-violet-700' : 'bg-white text-slate-700 border-slate-300'}">
                            <input type="checkbox" ${cfg.autoApplyOnPriceChange ? 'checked' : ''} onchange="PortionBalancer.updateCfg({ autoApplyOnPriceChange: this.checked })" class="w-4 h-4 accent-emerald-400" />
                            <span>⚡ ปรับอัตโนมัติเมื่อราคาเปลี่ยน</span>
                        </label>
                        <button type="button" onclick="document.getElementById('balancer-modal')?.remove()" class="w-8 h-8 rounded-lg hover:bg-violet-200 font-bold text-slate-700">✕</button>
                    </div>
                </div>

                <!-- Settings Panel -->
                <div class="p-3 sm:p-4 bg-slate-50 border-b border-slate-200 text-xs space-y-3">
                    <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                        <div class="bg-white p-2 rounded-xl border border-slate-200">
                            <label class="block text-[10px] font-bold text-slate-500">เป้าหมาย Food Cost %</label>
                            <select onchange="PortionBalancer.updateCfg({ targetMode: this.value })" class="w-full text-xs font-bold text-slate-800 mt-0.5 outline-none">
                                <option value="dish" ${cfg.targetMode === 'dish' ? 'selected' : ''}>ตามเป้ารายเมนู</option>
                                <option value="global" ${cfg.targetMode === 'global' ? 'selected' : ''}>ใช้เป้ากลางทุกเมนู</option>
                            </select>
                            ${cfg.targetMode === 'global' ? `
                                <div class="flex items-center gap-1 mt-1">
                                    <input type="number" min="15" max="70" step="0.5" value="${cfg.globalTargetPct}" onchange="PortionBalancer.updateCfg({ globalTargetPct: parseFloat(this.value) || 35 })" class="w-14 p-0.5 text-center font-black border border-violet-300 rounded text-violet-800" />
                                    <span class="text-[10px] text-emerald-700 font-bold">GP ${r1(100 - cfg.globalTargetPct)}%</span>
                                </div>` : `<div class="text-[9.5px] text-slate-400 mt-1">แก้เป้าในตารางด้านล่างได้</div>`}
                        </div>

                        <div class="bg-white p-2 rounded-xl border border-slate-200">
                            <label class="block text-[10px] font-bold text-slate-500">ช่วงยอมรับ (Deadband)</label>
                            <div class="flex items-center gap-1 mt-1">
                                <input type="number" min="5" max="60" value="${cfg.deadbandLow}" onchange="PortionBalancer.updateCfg({ deadbandLow: parseFloat(this.value) || 27 })" class="w-12 p-0.5 text-center font-bold border border-slate-300 rounded" />
                                <span>–</span>
                                <input type="number" min="10" max="80" value="${cfg.deadbandHigh}" onchange="PortionBalancer.updateCfg({ deadbandHigh: parseFloat(this.value) || 36 })" class="w-12 p-0.5 text-center font-bold border border-slate-300 rounded" />
                                <span class="text-[10px]">%</span>
                            </div>
                            <div class="text-[9.5px] text-slate-400 mt-0.5">อยู่ในช่วงนี้ไม่ต้องปรับ</div>
                        </div>

                        <div class="bg-white p-2 rounded-xl border border-slate-200">
                            <label class="block text-[10px] font-bold text-slate-500">กลยุทธ์ปรับวัตถุดิบหลัก</label>
                            <select onchange="PortionBalancer.updateCfg({ strategy: this.value })" class="w-full text-[11px] font-bold text-slate-800 mt-1 outline-none">
                                <option value="proportional" ${cfg.strategy === 'proportional' ? 'selected' : ''}>ตามสัดส่วนเดิม (แนะนำ)</option>
                                <option value="changed_first" ${cfg.strategy === 'changed_first' ? 'selected' : ''}>ตัวที่ราคาเปลี่ยนก่อน</option>
                                <option value="highest_cost" ${cfg.strategy === 'highest_cost' ? 'selected' : ''}>ตัวที่แพงสุดในจานก่อน</option>
                            </select>
                            <div class="text-[9.5px] text-slate-400 mt-0.5">วัตถุดิบรอง/ซอสคงเดิม</div>
                        </div>

                        <div class="bg-white p-2 rounded-xl border border-slate-200">
                            <label class="block text-[10px] font-bold text-slate-500">ทิศทางการปรับ</label>
                            <select onchange="PortionBalancer.updateCfg({ direction: this.value })" class="w-full text-[11px] font-bold text-slate-800 mt-1 outline-none">
                                <option value="recover_to_base" ${cfg.direction === 'recover_to_base' ? 'selected' : ''}>ลดเมื่อแพง / คืนถึงสเปกฐาน</option>
                                <option value="reduce_only" ${cfg.direction === 'reduce_only' ? 'selected' : ''}>ลดเมื่อเกินเป้าเท่านั้น</option>
                                <option value="both" ${cfg.direction === 'both' ? 'selected' : ''}>ปรับทั้งลดและเพิ่ม</option>
                            </select>
                        </div>

                        <div class="bg-white p-2 rounded-xl border border-slate-200">
                            <label class="block text-[10px] font-bold text-slate-500">กรอบคุณภาพเทียบสเปกฐาน</label>
                            <div class="flex items-center gap-1 mt-1 text-[10.5px]">
                                <span class="text-rose-600 font-bold">-</span>
                                <input type="number" min="0" max="50" value="${cfg.maxReducePct}" onchange="PortionBalancer.updateCfg({ maxReducePct: parseFloat(this.value) || 0 })" class="w-11 p-0.5 text-center font-bold border border-rose-200 rounded" />%
                                <span class="text-emerald-600 font-bold ml-1">+</span>
                                <input type="number" min="0" max="50" value="${cfg.maxIncreasePct}" ${cfg.direction !== 'both' ? 'disabled' : ''} onchange="PortionBalancer.updateCfg({ maxIncreasePct: parseFloat(this.value) || 0 })" class="w-11 p-0.5 text-center font-bold border border-emerald-200 rounded disabled:bg-slate-100" />%
                            </div>
                            <div class="text-[9.5px] text-slate-400 mt-0.5">กันจานเล็กเกินมาตรฐาน</div>
                        </div>

                        <div class="bg-white p-2 rounded-xl border border-slate-200 space-y-1">
                            <label class="block text-[10px] font-bold text-slate-500">การปัดเศษหน้างานครัว</label>
                            <div class="flex items-center gap-1 text-[10.5px]">
                                <span>ทีละ</span>
                                <select onchange="PortionBalancer.updateCfg({ stepGrams: parseInt(this.value,10) })" class="font-bold border border-slate-300 rounded px-1">
                                    <option value="1" ${cfg.stepGrams === 1 ? 'selected' : ''}>1g</option>
                                    <option value="5" ${cfg.stepGrams === 5 ? 'selected' : ''}>5g</option>
                                    <option value="10" ${cfg.stepGrams === 10 ? 'selected' : ''}>10g</option>
                                </select>
                            </div>
                            <label class="flex items-center gap-1 text-[10px] cursor-pointer">
                                <input type="checkbox" ${cfg.snapWholePieces ? 'checked' : ''} onchange="PortionBalancer.updateCfg({ snapWholePieces: this.checked })" class="accent-violet-600" />
                                <span>ปัดจำนวนตัวเต็ม</span>
                            </label>
                            <label class="flex items-center gap-1 text-[10px] cursor-pointer">
                                <input type="checkbox" ${cfg.lockIndivisibleUnits ? 'checked' : ''} onchange="PortionBalancer.updateCfg({ lockIndivisibleUnits: this.checked })" class="accent-violet-600" />
                                <span>ล็อกหน่วยตัว/ฟอง</span>
                            </label>
                        </div>
                    </div>

                    <!-- KPI Summary & Filter Pills -->
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex flex-wrap items-center gap-1.5">
                            ${!modalState.onlyDishId ? `
                                <button type="button" onclick="PortionBalancer.setFilter('actionable')" class="px-2.5 py-1 rounded-full text-[11px] font-bold border ${modalState.filter === 'actionable' ? 'bg-violet-700 text-white border-violet-700' : 'bg-white text-slate-600 border-slate-200'}">ต้องพิจารณา (${cntActionable})</button>
                                <button type="button" onclick="PortionBalancer.setFilter('price')" class="px-2.5 py-1 rounded-full text-[11px] font-bold border ${modalState.filter === 'price' ? 'bg-rose-600 text-white border-rose-600' : 'bg-white text-slate-600 border-slate-200'}">แนะนำปรับราคา (${cntPriceOnly + cntClamped})</button>
                                <button type="button" onclick="PortionBalancer.setFilter('locked')" class="px-2.5 py-1 rounded-full text-[11px] font-bold border ${modalState.filter === 'locked' ? 'bg-slate-700 text-white border-slate-700' : 'bg-white text-slate-600 border-slate-200'}">🔒 ล็อกไว้ (${cntLocked})</button>
                                <button type="button" onclick="PortionBalancer.setFilter('all')" class="px-2.5 py-1 rounded-full text-[11px] font-bold border ${modalState.filter === 'all' ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-slate-600 border-slate-200'}">ทุกเมนู (${plans.length})</button>
                            ` : ''}
                            <span class="text-[11px] text-slate-500 ml-1">✅ ตรงเป้าได้ ${cntHit} • ⚠️ ชนเพดาน ${cntClamped} • 🏷️ ปรับราคาอย่างเดียว ${cntPriceOnly}</span>
                        </div>
                        <div class="text-xs font-bold bg-white px-3 py-1 rounded-xl border border-slate-200">
                            Food Cost เฉลี่ยร้าน: <span class="text-slate-600">${avgOld}%</span> → <strong class="${avgNew <= avgOld ? 'text-emerald-700' : 'text-blue-700'}">${avgNew}%</strong>
                            <span class="text-[10px] text-emerald-600">(GP ${r1(100 - avgNew)}%)</span>
                        </div>
                    </div>

                    <details class="text-[11px] text-slate-600 bg-white rounded-xl border border-slate-200 px-3 py-1.5">
                        <summary class="cursor-pointer font-bold text-slate-700">📖 แนวทางแนะนำในการตั้งค่าให้เหมาะกับร้านอาหารทะเล</summary>
                        <ul class="mt-1.5 list-disc list-inside space-y-0.5 text-[10.5px]">
                            <li><strong>เมนูซิกเนเจอร์ / ขายดี</strong>: กด <strong>🔒 ล็อกเมนู</strong> เพื่อห้ามลดปริมาณ แล้วใช้การปรับราคาขายหรือจัดโปรโมชันแทน</li>
                            <li><strong>โหมด "ลดเมื่อแพง / คืนถึงสเปกฐาน"</strong>: เมื่อของทะเลแพงช่วงมรสุมจะลดสัดส่วนไม่เกิน -20% และเมื่อราคาลงจะคืนให้ครบ 100% ของสูตรเดิมอัตโนมัติ</li>
                            <li><strong>เมนูขายยกตัว (ปลากะพง 1 ตัว / ปูไข่ดอง)</strong>: ระบบล็อกหน่วย "ตัว/ฟอง" ไม่ให้หั่นทศนิยม และคำนวณราคาขายใหม่ (ปัดลงท้าย 5/0 บาท) ให้แทน</li>
                            <li><strong>ใช้ควบคู่การพิมพ์ใบครัว</strong>: ติ๊กเลือกพิมพ์ใบครัวหลังกดยืนยัน เพื่อให้เชฟหน้าเตาได้สเปกชั่ง/ตวงล่าสุดตรงกับระบบ</li>
                        </ul>
                    </details>
                </div>

                <!-- Preview Table -->
                <div class="flex-1 overflow-y-auto p-3 sm:p-4">
                    ${shown.length === 0
                        ? '<div class="p-10 text-center text-slate-400 font-bold">✅ ไม่มีเมนูที่ต้องปรับในหมวดนี้ ทุกเมนูอยู่ในกรอบต้นทุนแล้วครับ!</div>'
                        : `<div class="overflow-x-auto rounded-xl border border-slate-200">
                            <table class="w-full text-left text-[11px] border-collapse">
                                <thead class="bg-slate-100 text-slate-700 font-bold sticky top-0">
                                    <tr>
                                        <th class="p-2 w-8 text-center" title="ล็อกไม่ให้ปรับอัตโนมัติ">🔒</th>
                                        <th class="p-2">เมนู / ราคาขาย</th>
                                        <th class="p-2 text-center">เป้า FC%</th>
                                        <th class="p-2 text-center">เดิม → ใหม่</th>
                                        <th class="p-2">รายการปรับสัดส่วนวัตถุดิบหลัก</th>
                                        <th class="p-2 text-center">ราคาขายแนะนำ</th>
                                        <th class="p-2 text-center">การดำเนินการ</th>
                                    </tr>
                                </thead>
                                <tbody class="divide-y divide-slate-100">
                                    ${shown.map(p => {
                                        const d = p.dish;
                                        const mode = modalState.selectedModes[d.id] || 'skip';
                                        const hasBaseDiff = (d.items || []).some(it => Number(it.baseline_portion) > 0 && Math.abs(Number(it.portion) - Number(it.baseline_portion)) > 0.01);
                                        const statusTag = p.status === 'adjusted_hit' ? '<span class="px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800 text-[9.5px] font-bold">✅ ถึงเป้า</span>'
                                            : p.status === 'adjusted_clamped' ? '<span class="px-1.5 py-0.2 rounded bg-amber-100 text-amber-800 text-[9.5px] font-bold">⚠️ ชนเพดาน</span>'
                                            : p.status === 'price_only' ? '<span class="px-1.5 py-0.2 rounded bg-rose-100 text-rose-800 text-[9.5px] font-bold">🏷️ ควรปรับราคา</span>'
                                            : p.status === 'locked' ? '<span class="px-1.5 py-0.2 rounded bg-slate-200 text-slate-700 text-[9.5px] font-bold">🔒 ล็อก</span>'
                                            : '<span class="px-1.5 py-0.2 rounded bg-slate-100 text-slate-500 text-[9.5px]">อยู่ในเกณฑ์</span>';

                                        const chHtml = p.itemChanges.length > 0
                                            ? p.itemChanges.map(ch => `
                                                <div class="flex flex-wrap items-center gap-1 leading-snug">
                                                    <span class="font-bold text-slate-800">${esc(ch.rm_name)}:</span>
                                                    <span class="text-slate-400 line-through">${ch.oldPortion}</span>
                                                    <span>→</span>
                                                    <strong class="${ch.deltaPortion < 0 ? 'text-rose-700' : 'text-emerald-700'}">${ch.newPortion} ${esc(ch.unit)}</strong>
                                                    <span class="text-[9.5px] text-slate-500">(${ch.deltaPortion > 0 ? '+' : ''}${ch.deltaPortion}, เทียบฐาน ${ch.deltaVsBasePct > 0 ? '+' : ''}${ch.deltaVsBasePct}%)</span>
                                                    ${ch.pieceInfo ? `<span class="text-[9.5px] px-1 rounded bg-blue-50 text-blue-700">${esc(ch.pieceInfo)}</span>` : ''}
                                                    ${ch.clamped ? '<span class="text-[9px] px-1 rounded bg-amber-100 text-amber-800 font-bold">เพดาน</span>' : ''}
                                                </div>`).join('')
                                            : `<span class="text-[10px] text-slate-400">${esc(p.reason || 'ไม่ต้องปรับปริมาณ')}</span>`;

                                        return `
                                            <tr class="${mode !== 'skip' ? 'bg-violet-50/40' : 'bg-white'} hover:bg-slate-50 align-top">
                                                <td class="p-2 text-center">
                                                    <button type="button" onclick="PortionBalancer.toggleLock('${esc(d.id)}')" title="${d.balancer_locked ? 'คลิกเพื่อปลดล็อก' : 'คลิกเพื่อล็อกเมนูห้ามปรับอัตโนมัติ'}" class="text-sm">${d.balancer_locked ? '🔒' : '🔓'}</button>
                                                </td>
                                                <td class="p-2 min-w-[160px]">
                                                    <div class="font-bold text-slate-900">${esc(d.name)}</div>
                                                    <div class="text-[10px] text-slate-500 mt-0.5 flex items-center gap-1.5 flex-wrap">
                                                        <span>ขาย <strong>${d.price}.-</strong></span>
                                                        ${statusTag}
                                                        ${hasBaseDiff ? `<button type="button" onclick="PortionBalancer.restoreDishBaseline('${esc(d.id)}')" class="text-blue-600 hover:underline font-bold">⏪ คืนฐาน</button>` : ''}
                                                    </div>
                                                </td>
                                                <td class="p-2 text-center whitespace-nowrap">
                                                    <input type="number" min="15" max="75" step="0.5" value="${p.targetPct}" ${cfg.targetMode === 'global' ? 'disabled' : ''}
                                                        onchange="PortionBalancer.setDishTarget('${esc(d.id)}', this.value)"
                                                        class="w-14 p-0.5 text-center font-bold border border-slate-300 rounded disabled:bg-slate-100" />
                                                    <div class="text-[9.5px] text-emerald-700">GP ${p.targetGpPct}%</div>
                                                </td>
                                                <td class="p-2 text-center whitespace-nowrap">
                                                    <div>
                                                        <span class="${p.oldPct > cfg.deadbandHigh ? 'text-rose-600 font-black' : 'text-slate-600 font-bold'}">${p.oldPct}%</span>
                                                        ${p.canApplyPortion ? ` → <strong class="${p.newPct <= Math.max(p.targetPct + 0.8, cfg.deadbandHigh) ? 'text-emerald-700' : 'text-amber-700'}">${p.newPct}%</strong>` : ''}
                                                    </div>
                                                    <div class="text-[9.5px] text-slate-400">ทุน ${p.oldCost}.-${p.canApplyPortion ? ` → ${p.newCost}.-` : ''}</div>
                                                </td>
                                                <td class="p-2 min-w-[230px] space-y-0.5">${chHtml}</td>
                                                <td class="p-2 text-center whitespace-nowrap text-[10px]">
                                                    ${p.suggestedPriceKeepSpec > d.price
                                                        ? `<div>คงสเปก: <strong class="text-indigo-700">${p.suggestedPriceKeepSpec}.-</strong> (+${p.suggestedPriceKeepSpec - d.price})</div>`
                                                        : '<span class="text-slate-300">-</span>'}
                                                    ${p.status === 'adjusted_clamped' && p.suggestedPriceAfterPortion > d.price
                                                        ? `<div class="text-amber-700">ลด+ขึ้นราคา: <strong>${p.suggestedPriceAfterPortion}.-</strong></div>` : ''}
                                                </td>
                                                <td class="p-2 text-center whitespace-nowrap">
                                                    <select onchange="PortionBalancer.setDishMode('${esc(d.id)}', this.value)" class="p-1 rounded-lg border text-[10.5px] font-bold ${mode !== 'skip' ? 'border-violet-400 bg-violet-100 text-violet-900' : 'border-slate-300 bg-white text-slate-600'}">
                                                        <option value="skip" ${mode === 'skip' ? 'selected' : ''}>ข้าม (ไม่แก้)</option>
                                                        ${p.canApplyPortion ? `<option value="portion" ${mode === 'portion' ? 'selected' : ''}>⚖️ ปรับสัดส่วนหลัก</option>` : ''}
                                                        ${p.canApplyPrice ? `<option value="price_keep_spec" ${mode === 'price_keep_spec' ? 'selected' : ''}>🏷️ คงสเปก ปรับขาย ${p.suggestedPriceKeepSpec}.-</option>` : ''}
                                                        ${p.canApplyPortion && p.status === 'adjusted_clamped' && p.suggestedPriceAfterPortion > d.price ? `<option value="both" ${mode === 'both' ? 'selected' : ''}>🔀 ปรับสัดส่วน + ขาย ${p.suggestedPriceAfterPortion}.-</option>` : ''}
                                                    </select>
                                                </td>
                                            </tr>`;
                                    }).join('')}
                                </tbody>
                            </table>
                        </div>`}
                </div>

                <!-- Footer Actions -->
                <div class="p-3 sm:p-4 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div class="flex flex-wrap items-center gap-2">
                        <button type="button" ${undoCount === 0 ? 'disabled' : ''} onclick="PortionBalancer.undoLast()" class="px-3 py-2 rounded-xl bg-amber-100 hover:bg-amber-200 disabled:opacity-40 text-amber-900 border border-amber-300 font-bold">
                            ↩️ เลิกทำล่าสุด${undoCount > 0 ? ` (${undoCount})` : ''}
                        </button>
                        <button type="button" onclick="PortionBalancer.restoreAllBaselines()" class="px-3 py-2 rounded-xl bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 font-bold">
                            ⏪ คืนสเปกฐานทั้งหมด
                        </button>
                        <label class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 cursor-pointer ml-1">
                            <input type="checkbox" ${modalState.selectForPrint ? 'checked' : ''} onchange="PortionBalancer.setSelectForPrint(this.checked)" class="w-4 h-4 accent-emerald-600" />
                            <span>เลือกเมนูที่ปรับเพื่อพิมพ์ใบครัวต่อ</span>
                        </label>
                    </div>
                    <div class="flex items-center gap-2">
                        <button type="button" onclick="PortionBalancer.selectAllPortion()" class="px-3 py-2 rounded-xl bg-white border border-violet-300 text-violet-700 font-bold hover:bg-violet-50">เลือกปรับทั้งหมด</button>
                        <button type="button" onclick="PortionBalancer.clearSelection()" class="px-2.5 py-2 rounded-xl bg-white border border-slate-300 text-slate-600 font-bold">ล้างเลือก</button>
                        <button type="button" ${selectedCount === 0 ? 'disabled' : ''} onclick="PortionBalancer.commitModal()" class="px-4 py-2 rounded-xl bg-violet-700 hover:bg-violet-800 disabled:bg-slate-300 text-white font-black shadow-sm">
                            ✅ ยืนยันปรับ ${selectedCount} เมนู
                        </button>
                    </div>
                </div>
            </div>`;

        if (!existing) document.body.appendChild(el);
    }

    function commitModal() {
        if (!modalState) return;
        const plans = computeModalPlans();
        const actions = plans
            .map(p => ({ plan: p, mode: modalState.selectedModes[p.dish.id] || 'skip' }))
            .filter(a => a.mode !== 'skip');
        const goPrint = !!modalState.selectForPrint;
        const n = applyPlans(actions, 'ปรับสัดส่วนหลักตามแผน');
        if (n === 0) return showToast('ไม่มีรายการเปลี่ยนแปลง', 'info');

        document.getElementById('balancer-modal')?.remove();
        modalState = null;

        if (goPrint && typeof selectedDishIds !== 'undefined') {
            selectedDishIds.clear();
            actions.forEach(a => selectedDishIds.add(a.plan.dish.id));
            if (typeof showOnlySelected !== 'undefined') showOnlySelected = true;
            document.querySelector('.nav-tab[data-tab="prep-board"]')?.click();
            renderAll();
            showToast(`✅ ปรับ ${n} เมนูแล้ว และเลือกไว้พร้อมพิมพ์ใบครัวใหม่!`);
        } else {
            showToast(`✅ ปรับสัดส่วน/ราคา ${n} เมนูเรียบร้อยแล้ว (กด Undo ได้ในหน้าต่างปรับสัดส่วน)`);
        }
    }

    window.PortionBalancer = {
        DEFAULT_CFG,
        getConfig,
        ensureBaselines,
        syncDishBaselineFromCurrent,
        planDishAdjustment,
        onPricesChanged,
        openModal,
        quickBalanceDish,
        undoLast,
        restoreDishBaseline,
        restoreAllBaselines,
        updateCfg(patch) {
            setConfig(patch);
            saveData(true);
            publishCloudDelta();
            if (modalState) {
                modalState.selectedModes = {};
                renderModal();
            } else {
                renderCurrentTab();
            }
        },
        setFilter(f) { if (modalState) { modalState.filter = f; renderModal(); } },
        setDishMode(id, m) { if (modalState) { modalState.selectedModes[id] = m; renderModal(); } },
        setSelectForPrint(v) { if (modalState) modalState.selectForPrint = !!v; },
        toggleLock(id) {
            const d = (appData.dishes || []).find(x => x.id === id);
            if (!d) return;
            d.balancer_locked = !d.balancer_locked;
            if (d.balancer_locked && modalState) modalState.selectedModes[id] = 'skip';
            saveData(true);
            publishCloudDelta();
            renderModal();
        },
        setDishTarget(id, val) {
            const d = (appData.dishes || []).find(x => x.id === id);
            const num = parseFloat(val);
            if (!d || isNaN(num) || num < 15 || num > 75) return;
            d.target_cost_pct = r1(num);
            if (modalState) delete modalState.selectedModes[id];
            saveData(true);
            publishCloudDelta();
            renderModal();
        },
        selectAllPortion() {
            if (!modalState) return;
            computeModalPlans().forEach(p => {
                if (p.canApplyPortion) modalState.selectedModes[p.dish.id] = 'portion';
            });
            renderModal();
        },
        clearSelection() {
            if (!modalState) return;
            Object.keys(modalState.selectedModes).forEach(k => { modalState.selectedModes[k] = 'skip'; });
            renderModal();
        },
        commitModal
    };
})();
