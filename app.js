// =========================================================================
// ครัวแสนสุข - Food Cost Analysis & Kitchen Prep Board System
// With Real-Time Multi-Device Live Sync via WebSockets (MQTT over WSS)
// =========================================================================

let appData = null;
let currentTab = 'prep-board';
let currentCategory = 'all';
let searchQuery = '';
let viewMode = 'wall-sheet'; // 'wall-sheet' | 'cards' | 'table'
let selectedDishIds = new Set();
let deliveryMarkupPct = 30; // default +30% for Grab / Lineman
let showDeliveryPrices = false; // toggle delivery price view
let currentEditingDish = null; // active in-memory dish being edited
let currentEditingRawMaterials = {}; // map of { rmId: newDisplayPrice } for global sync
let isPrintingSelectedOnly = false;
let showOnlySelected = false; // toggle viewing only selected dishes on screen

window.toggleShowOnlySelected = function(val) {
    showOnlySelected = typeof val === 'boolean' ? val : !showOnlySelected;
    const content = document.getElementById('main-content');
    if (content && currentTab === 'prep-board') {
        renderKitchenPrepBoard(content);
    }
};

// Helper to count how many dishes use a specific raw material
function getRawMaterialUsageCount(rmId) {
    if (!appData || !appData.dishes) return 0;
    return appData.dishes.filter(d => d.items && d.items.some(i => i.rm_id === rmId)).length;
}

// Delivery Pricing Handlers
window.toggleDeliveryMode = function(enabled) {
    showDeliveryPrices = enabled;
    localStorage.setItem('saensuk_show_delivery_prices', enabled);
    const delToggle = document.getElementById('delivery-mode-toggle');
    if (delToggle) delToggle.checked = enabled;
    renderAll();
};

window.updateDeliveryMarkup = function(val) {
    const num = parseFloat(val);
    if (!isNaN(num) && num >= 0) {
        deliveryMarkupPct = num;
        localStorage.setItem('saensuk_delivery_markup_pct', num);
        const delMarkup = document.getElementById('delivery-markup-input');
        if (delMarkup) delMarkup.value = num;
        recalculateAllDishes();
        renderAll();
        showToast(`ปรับอัตราเปอร์เซ็นต์บวกเพิ่ม Grab/Lineman เป็น +${num}% แล้ว`);
    }
};

// Station classification helper
function getDishStation(dish) {
    const cat = dish.category || '';
    if (cat === 'cat_stir_fry' || cat === 'cat_fried_rice' || cat === 'cat_alacarte') {
        return { id: 'wok', name: 'เตาผัด', icon: '🔥', color: 'text-amber-800 bg-amber-50 border-amber-300' };
    }
    if (cat === 'cat_soup') {
        return { id: 'soup', name: 'เตาต้ม/แกง', icon: '🍲', color: 'text-sky-800 bg-sky-50 border-sky-300' };
    }
    if (cat === 'cat_bbq' || cat === 'cat_fried' || cat === 'cat_seabass') {
        return { id: 'grill', name: 'เตาย่าง/ทอด', icon: '🦐', color: 'text-rose-800 bg-rose-50 border-rose-300' };
    }
    if (cat === 'cat_fresh_yum' || cat === 'cat_thai_yum') {
        return { id: 'salad', name: 'สเตชันยำ', icon: '🥗', color: 'text-emerald-800 bg-emerald-50 border-emerald-300' };
    }
    if (cat === 'cat_omelet') {
        return { id: 'omelet', name: 'เตาไข่', icon: '🍳', color: 'text-yellow-800 bg-yellow-50 border-yellow-300' };
    }
    return { id: 'general', name: 'ครัวหลัก', icon: '🍽️', color: 'text-slate-800 bg-slate-100 border-slate-300' };
}

// Protein color indicator helper for visual glance
function getProteinColorInfo(itemName) {
    const n = (itemName || '').toLowerCase();
    if (n.includes('กุ้ง') || n.includes('ปู')) {
        return { border: 'border-l-rose-500', badge: 'bg-rose-50 text-rose-800 border-rose-200', dot: '🔴' };
    }
    if (n.includes('ปลา') || n.includes('หมึก') || n.includes('หอย') || n.includes('กะพง') || n.includes('คัง') || n.includes('ทะเล')) {
        return { border: 'border-l-blue-500', badge: 'bg-blue-50 text-blue-800 border-blue-200', dot: '🔵' };
    }
    if (n.includes('หมู') || n.includes('ไก่') || n.includes('เนื้อ')) {
        return { border: 'border-l-emerald-600', badge: 'bg-emerald-50 text-emerald-800 border-emerald-200', dot: '🟢' };
    }
    if (n.includes('ไข่') || n.includes('เต้าหู้')) {
        return { border: 'border-l-amber-500', badge: 'bg-amber-50 text-amber-800 border-amber-200', dot: '🟡' };
    }
    return { border: 'border-l-slate-400', badge: 'bg-slate-50 text-slate-700 border-slate-200', dot: '⚪' };
}

// Real-Time Multi-Device Sync Configuration
let mqttClient = null;
let syncRoomCode = 'saensuk-main';
const deviceId = 'chef-' + Math.random().toString(36).substring(2, 9);
let isRemoteUpdate = false;
let connectedPeersCount = 1;

// Initialize Application
document.addEventListener('DOMContentLoaded', async () => {
    // Check URL query parameters for custom room
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.has('room')) {
        syncRoomCode = urlParams.get('room');
    }

    await loadData();
    if (window.MarketEngine) await MarketEngine.loadMarketBenchmarks();
    if (window.PortionBalancer) PortionBalancer.ensureBaselines();
    recalculateAllDishes();
    setupEventListeners();
    initRealtimeSync();
    renderAll();
});

// Load data from LocalStorage or data.json
async function loadData() {
    const savedMarkup = localStorage.getItem('saensuk_delivery_markup_pct');
    if (savedMarkup) deliveryMarkupPct = parseFloat(savedMarkup) || 30;
    const savedShowDel = localStorage.getItem('saensuk_show_delivery_prices');
    if (savedShowDel !== null) showDeliveryPrices = (savedShowDel === 'true');

    const saved = localStorage.getItem(`saensuk_food_cost_data_${syncRoomCode}`);
    if (saved) {
        try {
            appData = JSON.parse(saved);
            console.log('Loaded data from localStorage for room:', syncRoomCode);
            recalculateAllDishes();
            return;
        } catch (e) {
            console.error('Error parsing saved data:', e);
        }
    }

    try {
        const response = await fetch('./data.json');
        if (response.ok) {
            appData = await response.json();
            console.log('Loaded data from data.json');
            recalculateAllDishes();
            return;
        }
    } catch (e) {
        console.warn('Fetch data.json failed (possibly file:// protocol), using window.DEFAULT_DATA', e);
    }

    // Fallback if data.json fetch fails
    if (window.DEFAULT_DATA) {
        appData = JSON.parse(JSON.stringify(window.DEFAULT_DATA));
        recalculateAllDishes();
    }
}

// Save data to LocalStorage
function saveData(silent = false) {
    if (!appData) return;
    localStorage.setItem(`saensuk_food_cost_data_${syncRoomCode}`, JSON.stringify(appData));
    if (!silent) {
        showToast('💾 บันทึกข้อมูลในเครื่องเรียบร้อยแล้ว');
    }
}

// -------------------------------------------------------------------------
// REAL-TIME MULTI-DEVICE WEBSOCKET SYNC ENGINE (MQTT over WSS)
// -------------------------------------------------------------------------
function initRealtimeSync() {
    updateSyncStatus('connecting');

    // Use HiveMQ or EMQX public secure WebSockets broker
    const brokers = [
        'wss://broker.hivemq.com:8884/mqtt',
        'wss://broker.emqx.io:8084/mqtt'
    ];

    try {
        if (typeof mqtt === 'undefined') {
            console.warn('MQTT library not loaded, real-time sync disabled');
            updateSyncStatus('offline');
            return;
        }

        const brokerUrl = brokers[0];
        mqttClient = mqtt.connect(brokerUrl, {
            clientId: deviceId,
            clean: true,
            connectTimeout: 7000,
            reconnectPeriod: 3000
        });

        const topic = `saensuk/kitchen/v2/${syncRoomCode}`;
        const deltaTopic = `saensuk/kitchen/v2/${syncRoomCode}/retained_delta`;

        mqttClient.on('connect', () => {
            console.log('Connected to Cloud Realtime Live Sync:', brokerUrl);
            updateSyncStatus('online');

            // Subscribe to live broadcast events
            mqttClient.subscribe(topic, (err) => {
                if (!err) {
                    broadcastMessage({
                        type: 'PEER_PING',
                        senderId: deviceId,
                        timestamp: Date.now()
                    });
                }
            });

            // Subscribe to 24/7 cloud retained state (saved in cloud even when all PCs/phones were off)
            mqttClient.subscribe(deltaTopic, (err) => {
                if (!err) {
                    console.log('Subscribed to Cloud 24/7 Retained State');
                }
            });
        });

        mqttClient.on('message', (receivedTopic, message) => {
            try {
                const payload = JSON.parse(message.toString());
                if (receivedTopic.endsWith('/retained_delta')) {
                    applyCloudDelta(payload);
                    return;
                }
                handleIncomingSyncMessage(payload);
            } catch (err) {
                console.error('Error handling sync message:', err);
            }
        });

        mqttClient.on('error', (err) => {
            console.warn('MQTT Connection Error:', err);
            updateSyncStatus('offline');
        });

        mqttClient.on('close', () => {
            updateSyncStatus('connecting');
        });

    } catch (e) {
        console.error('Failed to initialize real-time sync:', e);
        updateSyncStatus('offline');
    }
}

// Broadcast an event to other phones / devices
function broadcastMessage(payload) {
    if (!mqttClient || !mqttClient.connected) return;
    payload.room = syncRoomCode;
    payload.senderId = deviceId;
    payload.timestamp = Date.now();
    const topic = `saensuk/kitchen/v2/${syncRoomCode}`;
    mqttClient.publish(topic, JSON.stringify(payload), { qos: 0 });
}

// Compile customized data into a compact cloud delta
function getCloudDelta() {
    if (!appData) return null;
    const customPrices = {};
    Object.values(appData.raw_materials || {}).forEach(rm => {
        if (rm.use_custom && rm.custom_price !== undefined) {
            customPrices[rm.id] = {
                use_custom: true,
                custom_price: rm.custom_price,
                custom_price_display: rm.custom_price_display
            };
        }
    });

    const subRecipes = {};
    Object.values(appData.raw_materials || {}).forEach(rm => {
        if (rm.sub_recipe) subRecipes[rm.id] = rm.sub_recipe;
    });

    const modifiedDishes = {};
    (appData.dishes || []).forEach(dish => {
        if (dish.is_customized || dish.balancer_locked || dish.target_cost_pct !== undefined) {
            modifiedDishes[dish.id] = {
                items: dish.items,
                price: dish.price,
                updated_at: dish.updated_at,
                balancer_locked: !!dish.balancer_locked,
                target_cost_pct: dish.target_cost_pct,
                is_customized: !!dish.is_customized
            };
        }
    });

    const pieceWeights = {};
    const rmYields = {};
    Object.values(appData.raw_materials || {}).forEach(rm => {
        if (rm.piece_weight > 0 && rm.default_piece_weight) {
            pieceWeights[rm.id] = rm.piece_weight;
        }
        if (rm.yield_pct > 0 && rm.default_yield_pct && rm.yield_pct !== rm.default_yield_pct) {
            rmYields[rm.id] = rm.yield_pct;
        }
    });

    return {
        type: 'RETAINED_DELTA_STATE',
        room: syncRoomCode,
        senderId: deviceId,
        updatedAt: Date.now(),
        last_sync: appData.restaurant_info.last_market_sync,
        customPrices,
        pieceWeights,
        rmYields,
        subRecipes,
        vendorQuotes: appData.vendor_quotes || {},
        marketOverrides: appData.market_overrides || {},
        balancerConfig: appData.balancer_config || null,
        modifiedDishes
    };
}

// Publish retained delta to cloud broker (retained in cloud 24/7)
function publishCloudDelta() {
    if (!mqttClient || !mqttClient.connected) return;
    const delta = getCloudDelta();
    if (!delta) return;
    const deltaTopic = `saensuk/kitchen/v2/${syncRoomCode}/retained_delta`;
    mqttClient.publish(deltaTopic, JSON.stringify(delta), { qos: 1, retain: true });
    console.log('Saved state to 24/7 Cloud Broker');
}

// Apply retained delta from cloud broker
function applyCloudDelta(delta) {
    if (!delta || !appData || delta.senderId === deviceId) return;
    let changed = false;

    if (delta.customPrices) {
        Object.entries(delta.customPrices).forEach(([rmId, cData]) => {
            const rm = appData.raw_materials[rmId];
            if (rm) {
                rm.use_custom = true;
                rm.custom_price = cData.custom_price;
                rm.custom_price_display = cData.custom_price_display;
                changed = true;
            }
        });
    }

    if (delta.subRecipes) {
        Object.entries(delta.subRecipes).forEach(([rmId, sr]) => {
            const rm = appData.raw_materials[rmId];
            if (rm && JSON.stringify(rm.sub_recipe || null) !== JSON.stringify(sr)) {
                rm.sub_recipe = sr;
                changed = true;
            }
        });
    }

    if (delta.pieceWeights) {
        Object.entries(delta.pieceWeights).forEach(([rmId, w]) => {
            const rm = appData.raw_materials[rmId];
            if (rm && w > 0 && rm.piece_weight !== w) {
                rm.piece_weight = w;
                changed = true;
            }
        });
    }

    if (delta.rmYields) {
        Object.entries(delta.rmYields).forEach(([rmId, yp]) => {
            const rm = appData.raw_materials[rmId];
            if (rm && yp >= 10 && yp <= 100 && rm.yield_pct !== yp) {
                rm.yield_pct = yp;
                changed = true;
            }
        });
    }

    if (delta.vendorQuotes && typeof delta.vendorQuotes === 'object') {
        appData.vendor_quotes = Object.assign({}, appData.vendor_quotes || {}, delta.vendorQuotes);
        changed = true;
    }

    if (delta.marketOverrides && typeof delta.marketOverrides === 'object') {
        appData.market_overrides = Object.assign({}, appData.market_overrides || {}, delta.marketOverrides);
        if (window.MarketEngine) {
            MarketEngine.loadMarketBenchmarks().then(() => {
                recalculateAllDishes();
                saveData(true);
                renderAll();
            });
        }
        changed = true;
    }

    if (delta.balancerConfig && typeof delta.balancerConfig === 'object') {
        appData.balancer_config = Object.assign({}, appData.balancer_config || {}, delta.balancerConfig);
        changed = true;
    }

    if (delta.modifiedDishes) {
        Object.entries(delta.modifiedDishes).forEach(([dishId, dData]) => {
            const dish = appData.dishes.find(d => d.id === dishId);
            if (dish) {
                if (dData.items && dData.is_customized !== false) dish.items = dData.items;
                if (dData.price && dData.is_customized !== false) dish.price = dData.price;
                if (dData.updated_at) dish.updated_at = dData.updated_at;
                if (dData.balancer_locked !== undefined) dish.balancer_locked = !!dData.balancer_locked;
                if (dData.target_cost_pct !== undefined) dish.target_cost_pct = dData.target_cost_pct;
                if (dData.is_customized !== false) dish.is_customized = true;
                changed = true;
            }
        });
    }

    if (delta.last_sync && delta.last_sync > (appData.restaurant_info.last_market_sync || '')) {
        appData.restaurant_info.last_market_sync = delta.last_sync;
        changed = true;
    }

    if (changed) {
        recalculateAllDishes();
        saveData(true);
        renderAll();
        showToast('☁️ ซิงค์ข้อมูลล่าสุดจาก Cloud Server สำเร็จแล้ว (24 ชม.)', 'info');
    }
}

// Update Sync Status Badge on UI
function updateSyncStatus(status) {
    const el = document.getElementById('live-sync-indicator');
    const textEl = document.getElementById('live-sync-text');
    if (!el || !textEl) return;

    if (status === 'online') {
        el.className = 'w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse';
        textEl.textContent = '🟢 คลาวด์ออนไลน์ 24 ชม. (Live Sync)';
        textEl.className = 'text-[11px] font-bold text-emerald-700';
    } else if (status === 'connecting') {
        el.className = 'w-2.5 h-2.5 rounded-full bg-amber-500 animate-ping';
        textEl.textContent = '🟡 กำลังเชื่อมต่อคลาวด์ 24 ชม...';
        textEl.className = 'text-[11px] font-medium text-amber-700';
    } else {
        el.className = 'w-2.5 h-2.5 rounded-full bg-slate-400';
        textEl.textContent = '⚪ ออฟไลน์ (แคชในเครื่องพร้อมใช้)';
        textEl.className = 'text-[11px] font-medium text-slate-500';
    }
}

// Handle messages from other devices
function handleIncomingSyncMessage(data) {
    if (!data || data.senderId === deviceId) return; // Ignore own messages

    console.log('Incoming real-time message:', data.type);

    if (data.type === 'PEER_PING') {
        // A new device joined! Send them our current active data state so they sync immediately
        broadcastMessage({
            type: 'STATE_RESPONSE',
            targetId: data.senderId,
            fullState: appData
        });
        showToast('📱 มีทีมงานเชื่อมต่อเข้ามาใหม่ในห้อง', 'info');
        return;
    }

    if (data.type === 'STATE_RESPONSE' && data.targetId === deviceId) {
        // Received latest state from a peer
        if (data.fullState && data.fullState.dishes) {
            appData = data.fullState;
            saveData(true);
            renderAll();
            showToast('🔄 ซิงค์ข้อมูลล่าสุดจากเครื่องทีมงานเรียบร้อยแล้ว', 'info');
        }
        return;
    }

    if (data.type === 'UPDATE_RM_PRICE') {
        const { rmId, customVal, useCustom, effectivePrice } = data;
        const rm = appData.raw_materials[rmId];
        if (rm) {
            rm.use_custom = useCustom;
            rm.custom_price_display = customVal;
            rm.custom_price = effectivePrice;
            recalculateAllDishes();
            saveData(true);
            renderAll();
            showToast(`⚡ ${rm.name} ถูกปรับราคาจากเครื่องทีมงาน (${customVal}.-)`, 'info');
        }
        return;
    }

    if (data.type === 'UPDATE_DISH_SPEC') {
        const { dishId, updatedDish } = data;
        const idx = appData.dishes.findIndex(d => d.id === dishId);
        if (idx !== -1) {
            appData.dishes[idx] = updatedDish;
            recalculateAllDishes();
            saveData(true);
            renderAll();
            showToast(`⚡ เมนู "${updatedDish.name}" ถูกปรับสเปกจากเครื่องทีมงาน`, 'info');
        }
        return;
    }

    if (data.type === 'SYNC_7DAY_MARKET') {
        appData.raw_materials = data.raw_materials;
        appData.restaurant_info.last_market_sync = data.last_sync;
        recalculateAllDishes();
        saveData(true);
        renderAll();
        showToast('⚡ อัปเดตราคาตลาดรอบ 7 วันจากเครื่องทีมงาน', 'info');
        return;
    }

    if (data.type === 'RESET_ALL_DATA') {
        appData = data.fullState;
        recalculateAllDishes();
        saveData(true);
        renderAll();
        showToast('⚠️ ข้อมูลถูกรีเซ็ตกลับสู่ค่าเริ่มต้นโดยเครื่องทีมงาน', 'warning');
        return;
    }
}

// Reset to Default Data
async function resetDefaults() {
    if (!confirm('คุณต้องการรีเซ็ตข้อมูลและราคาทั้งหมดกลับเป็นค่าเริ่มต้นใช่หรือไม่? (จะส่งผลต่อทุกเครื่องในห้อง)')) return;
    localStorage.removeItem(`saensuk_food_cost_data_${syncRoomCode}`);
    try {
        const response = await fetch('./data.json');
        appData = await response.json();
    } catch(e) {
        if (window.DEFAULT_DATA) appData = JSON.parse(JSON.stringify(window.DEFAULT_DATA));
    }
    recalculateAllDishes();
    saveData();
    renderAll();

    // Broadcast reset to peers
    broadcastMessage({
        type: 'RESET_ALL_DATA',
        fullState: appData
    });

    showToast('รีเซ็ตข้อมูลกลับสู่ค่ามาตรฐานแล้ว');
}

// Event Listeners Setup
function setupEventListeners() {
    // Navigation Tabs (Desktop & Mobile)
    document.querySelectorAll('.nav-tab').forEach(btn => {
        btn.addEventListener('click', (e) => {
            document.querySelectorAll('.nav-tab').forEach(b => {
                b.classList.remove('active', 'border-blue-600', 'text-blue-600', 'bg-blue-50', 'text-blue-700');
                b.classList.add('text-slate-600', 'border-transparent');
            });
            btn.classList.add('active', 'border-blue-600', 'text-blue-600', 'bg-blue-50');
            currentTab = btn.dataset.tab;

            // Also highlight mobile bottom nav
            document.querySelectorAll('.mobile-nav-btn').forEach(mb => {
                mb.classList.toggle('text-blue-600', mb.dataset.tab === currentTab);
                mb.classList.toggle('text-slate-400', mb.dataset.tab !== currentTab);
            });

            renderAll();
        });
    });

    // Mobile Navigation Bottom Buttons
    document.querySelectorAll('.mobile-nav-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            currentTab = btn.dataset.tab;
            document.querySelectorAll('.mobile-nav-btn').forEach(b => {
                b.classList.remove('text-blue-600', 'font-bold');
                b.classList.add('text-slate-400');
            });
            btn.classList.add('text-blue-600', 'font-bold');
            btn.classList.remove('text-slate-400');

            document.querySelectorAll('.nav-tab').forEach(tb => {
                tb.classList.toggle('active', tb.dataset.tab === currentTab);
                tb.classList.toggle('border-blue-600', tb.dataset.tab === currentTab);
                tb.classList.toggle('text-blue-600', tb.dataset.tab === currentTab);
                tb.classList.toggle('bg-blue-50', tb.dataset.tab === currentTab);
            });

            renderAll();
            window.scrollTo({ top: 0, behavior: 'smooth' });
        });
    });

    // Search Input
    const searchInput = document.getElementById('search-input');
    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            searchQuery = e.target.value.trim().toLowerCase();
            renderCurrentTab();
        });
    }

    // 7-Day Market Sync Simulator Button
    const syncBtn = document.getElementById('sync-market-btn');
    if (syncBtn) {
        syncBtn.addEventListener('click', simulate7DayMarketSync);
    }

    // Save Button
    const saveBtn = document.getElementById('save-btn');
    if (saveBtn) {
        saveBtn.addEventListener('click', () => saveData(false));
    }

    // Reset Button
    const resetBtn = document.getElementById('reset-btn');
    if (resetBtn) {
        resetBtn.addEventListener('click', resetDefaults);
    }

    // Print Button
    const printBtn = document.getElementById('print-btn');
    if (printBtn) {
        printBtn.addEventListener('click', () => {
            if (selectedDishIds && selectedDishIds.size > 0) {
                printSelectedBatch();
            } else {
                printAllDishes();
            }
        });
    }

    // Export JSON Button
    const exportBtn = document.getElementById('export-btn');
    if (exportBtn) {
        exportBtn.addEventListener('click', exportJSON);
    }

    // Share / QR Code Modal Button
    const shareBtn = document.getElementById('share-btn');
    if (shareBtn) {
        shareBtn.addEventListener('click', openShareModal);
    }

    // Delivery Controls Initial State
    const delToggle = document.getElementById('delivery-mode-toggle');
    if (delToggle) delToggle.checked = showDeliveryPrices;
    const delMarkup = document.getElementById('delivery-markup-input');
    if (delMarkup) delMarkup.value = deliveryMarkupPct;
}

// Recalculate costs for all dishes based on current raw material effective prices
function recalculateAllDishes() {
    if (!appData || !appData.dishes) return;
    ensurePieceProfiles();
    computeSubRecipes();
    
    appData.dishes.forEach(dish => {
        let psCost = 0;
        dish.items.forEach(item => {
            // If item is toggled off (disabled), exclude from cost calculation
            if (item.disabled) {
                item.item_cost = 0;
                item.cost_pct_of_sales = 0;
                return;
            }
            const rm = appData.raw_materials[item.rm_id];
            if (rm) {
                const effectivePrice = (rm.use_custom && rm.custom_price !== undefined) 
                    ? rm.custom_price 
                    : rm.market_price;
                
                const itemCost = Math.round(effectivePrice * item.portion * 100) / 100;
                item.unit_cost = effectivePrice;
                item.item_cost = itemCost;
                item.cost_pct_of_sales = Math.round((itemCost / (dish.price || 1)) * 1000) / 10;
                psCost += itemCost;
            }
        });

        dish.primary_secondary_cost = Math.round(psCost * 100) / 100;
        dish.minor_seasoning_cost = Math.round(dish.price * 0.025 * 100) / 100; // 2.5% minor allowance
        dish.total_cost = Math.round((dish.primary_secondary_cost + dish.minor_seasoning_cost) * 100) / 100;
        
        dish.ps_cost_pct = Math.round((dish.primary_secondary_cost / dish.price) * 1000) / 10;
        dish.total_cost_pct = Math.round((dish.total_cost / dish.price) * 1000) / 10;
        dish.gross_profit = Math.round((dish.price - dish.total_cost) * 100) / 100;
        dish.gross_margin_pct = Math.round((dish.gross_profit / dish.price) * 1000) / 10;
        dish.is_target_compliant = (dish.total_cost_pct <= 40.0 && dish.gross_margin_pct >= 60.0);

        // Delivery (Grab / Lineman) Pricing & Economics
        const markup = dish.delivery_markup_pct || deliveryMarkupPct || 30;
        dish.delivery_price = Math.round(dish.price * (1 + markup / 100));
        // Delivery Platform Fee is typically 30% GP
        const deliveryPlatformGP = 0.30;
        dish.delivery_net_revenue = Math.round(dish.delivery_price * (1 - deliveryPlatformGP) * 100) / 100;
        dish.delivery_gross_profit = Math.round((dish.delivery_net_revenue - dish.total_cost) * 100) / 100;
        dish.delivery_gross_margin_pct = Math.round((dish.delivery_gross_profit / (dish.delivery_net_revenue || 1)) * 1000) / 10;
    });
}

// 7-Day Market Sync Simulator (Simulates weekly price changes & broadcasts to all devices)
function simulate7DayMarketSync() {
    if (!appData || !appData.raw_materials) return;

    // Retired: random price simulation produced made-up prices which would now be shared with the
    // stock app. Real prices come from purchase bills (🧾 รายการซื้อ).
    const tabBtn = document.querySelector('.nav-tab[data-tab="purchases"]');
    if (tabBtn) tabBtn.click();
    showToast('ราคาจริงมาจากบิลซื้อในระบบสต็อก — ดูและยืนยันได้ที่หน้า 🧾 รายการซื้อ', 'info');
    return;

    const rms = Object.values(appData.raw_materials);
    let changedCount = 0;

    const shuffled = [...rms].sort(() => 0.5 - Math.random());
    const toChange = shuffled.slice(0, 8);
    const today = new Date().toISOString().split('T')[0];

    toChange.forEach(rm => {
        const pctChange = (Math.floor(Math.random() * 25) - 12);
        if (pctChange !== 0) {
            rm.previous_price = rm.display_price;
            const newDisplay = Math.round(rm.display_price * (1 + pctChange / 100));
            rm.display_price = Math.max(1, newDisplay);
            rm.change_percent = pctChange;
            rm.last_updated = today;

            if (rm.unit === 'g') {
                rm.market_price = Math.round((rm.display_price / 1000) * 10000) / 10000;
                rm.market_price_per_kg = rm.display_price;
            } else if (rm.unit === 'ml') {
                rm.market_price = Math.round((rm.display_price / 1000) * 10000) / 10000;
            } else {
                rm.market_price = rm.display_price;
            }
            changedCount++;
        }
    });

    appData.restaurant_info.last_market_sync = today;
    recalculateAllDishes();
    saveData(true);
    renderAll();

    // Broadcast to all team devices
    broadcastMessage({
        type: 'SYNC_7DAY_MARKET',
        raw_materials: appData.raw_materials,
        last_sync: today
    });

    showToast(`🔄 อัปเดตราคาตลาด 7 วันแล้ว! ปรับราคา ${changedCount} รายการ และกระจายสู่เครื่องทีมงานแบบเรียลไทม์`, 'info');
}

// Toast notification
function showToast(msg, type = 'success') {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.className = `fixed bottom-20 md:bottom-5 right-4 md:right-5 z-50 px-4 py-3 rounded-xl shadow-2xl text-white text-xs md:text-sm font-semibold transition-all duration-300 ${
        type === 'info' ? 'bg-indigo-600' : type === 'warning' ? 'bg-rose-600' : 'bg-emerald-600'
    }`;
    toast.classList.remove('opacity-0', 'pointer-events-none');
    setTimeout(() => {
        toast.classList.add('opacity-0', 'pointer-events-none');
    }, 3800);
}

// Render Summary KPIs
function renderKPIs() {
    if (!appData || !appData.dishes) return;

    const dishes = appData.dishes;
    const totalDishes = dishes.length;
    const compliantCount = dishes.filter(d => d.is_target_compliant).length;
    const avgCostPct = (dishes.reduce((acc, d) => acc + d.total_cost_pct, 0) / totalDishes).toFixed(1);
    const avgMarginPct = (dishes.reduce((acc, d) => acc + d.gross_margin_pct, 0) / totalDishes).toFixed(1);

    const totalEl = document.getElementById('kpi-total-dishes');
    if (totalEl) totalEl.textContent = totalDishes;
    const compEl = document.getElementById('kpi-compliant-pct');
    if (compEl) compEl.textContent = `${((compliantCount / totalDishes) * 100).toFixed(0)}% (${compliantCount}/${totalDishes})`;
    const costEl = document.getElementById('kpi-avg-cost');
    if (costEl) costEl.textContent = `${avgCostPct}%`;
    const marginEl = document.getElementById('kpi-avg-margin');
    if (marginEl) marginEl.textContent = `${avgMarginPct}%`;
    const syncDateEl = document.getElementById('last-sync-date');
    if (syncDateEl) syncDateEl.textContent = appData.restaurant_info.last_market_sync || 'ล่าสุด';
}

// Render Category Filter Pills
function renderCategoryPills() {
    const container = document.getElementById('category-pills');
    if (!container || !appData) return;

    let html = `
        <button onclick="setCategory('all')" class="cat-pill px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all ${
            currentCategory === 'all' 
                ? 'bg-blue-600 text-white shadow-sm' 
                : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
        }">
            🍽️ ทั้งหมด (${appData.dishes.length})
        </button>
    `;

    appData.categories.forEach(cat => {
        const count = appData.dishes.filter(d => d.category === cat.id).length;
        const isActive = currentCategory === cat.id;
        html += `
            <button onclick="setCategory('${cat.id}')" class="cat-pill px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all ${
                isActive 
                    ? 'bg-blue-600 text-white shadow-sm' 
                    : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
            }">
                ${cat.name.split('(')[0]} (${count})
            </button>
        `;
    });

    container.innerHTML = html;
}

window.setCategory = function(catId) {
    currentCategory = catId;
    renderCategoryPills();
    renderCurrentTab();
};

window.setViewMode = function(mode) {
    viewMode = mode;
    renderCurrentTab();
};

// Filter Dishes based on search and category
function getFilteredDishes() {
    if (!appData || !appData.dishes) return [];
    return appData.dishes.filter(dish => {
        const matchCat = currentCategory === 'all' || dish.category === currentCategory;
        const matchSearch = !searchQuery || 
            dish.name.toLowerCase().includes(searchQuery) ||
            dish.items.some(i => i.rm_name && i.rm_name.toLowerCase().includes(searchQuery));
        return matchCat && matchSearch;
    });
}

// Render Content according to current tab
function renderCurrentTab() {
    const content = document.getElementById('main-content');
    if (!content) return;

    if (currentTab === 'prep-board') {
        renderKitchenPrepBoard(content);
    } else if (currentTab === 'cost-analysis') {
        renderCostAnalysis(content);
    } else if (currentTab === 'market-prices') {
        renderMarketPriceManager(content);
    } else if (currentTab === 'ref-gallery') {
        renderReferenceGallery(content);
    } else if (currentTab === 'count-items') {
        renderCountItemsManager(content);
    } else if (currentTab === 'purchases') {
        if (window.renderPurchasesTab) renderPurchasesTab(content);
    }
}

function renderAll() {
    renderKPIs();
    renderCategoryPills();
    renderCurrentTab();
    if (window.CatalogSync) CatalogSync.updatePendingBadge();
}

// -------------------------------------------------------------------------
// TAB 1: Kitchen Prep Board (กระดานสเปกวัตถุดิบสำหรับครัว)
// -------------------------------------------------------------------------
// Selection & Batch Printing Handlers
window.toggleDishSelection = function(dishId, event) {
    if (event) event.stopPropagation();
    if (selectedDishIds.has(dishId)) {
        selectedDishIds.delete(dishId);
    } else {
        selectedDishIds.add(dishId);
    }
    updateSelectionUI();
};

window.selectAllDishes = function() {
    const dishes = getFilteredDishes();
    dishes.forEach(d => selectedDishIds.add(d.id));
    updateSelectionUI();
    showToast(`เลือกทั้งหมด ${selectedDishIds.size} เมนูสำหรับการพิมพ์แล้ว`);
};

window.deselectAllDishes = function() {
    selectedDishIds.clear();
    showOnlySelected = false;
    updateSelectionUI();
    const content = document.getElementById('main-content');
    if (content && currentTab === 'prep-board') {
        renderKitchenPrepBoard(content);
    }
    showToast('ล้างการเลือกเมนูทั้งหมดแล้ว', 'info');
};

window.selectStationDishes = function(stationId, stationName) {
    selectedDishIds.clear();
    if (!appData || !appData.dishes) return;
    appData.dishes.forEach(dish => {
        const station = getDishStation(dish);
        if (station.id === stationId) {
            selectedDishIds.add(dish.id);
        }
    });
    updateSelectionUI();
    showToast(`เลือกเมนู "${stationName}" (${selectedDishIds.size} เมนู) พร้อมสั่งพิมพ์แล้ว!`);
};

function updateSelectionUI() {
    const count = selectedDishIds.size;
    document.querySelectorAll('.selected-count-badge').forEach(el => {
        el.textContent = count;
    });

    document.querySelectorAll('.print-selected-btn').forEach(btn => {
        if (count > 0) {
            btn.innerHTML = `🖨️ พิมพ์เฉพาะที่เลือก (${count} เมนู)`;
            btn.classList.remove('opacity-60', 'pointer-events-none');
        } else {
            btn.innerHTML = `🖨️ พิมพ์เฉพาะที่เลือก (0)`;
            btn.classList.add('opacity-60');
        }
    });

    document.querySelectorAll('.dish-checkbox').forEach(cb => {
        const dishId = cb.dataset.dishId;
        const isChecked = selectedDishIds.has(dishId);
        cb.checked = isChecked;
        const card = cb.closest('.dish-item');
        if (card) {
            card.classList.toggle('is-selected-for-print', isChecked);
            card.classList.toggle('ring-2', isChecked);
            card.classList.toggle('ring-blue-500', isChecked);
            card.classList.toggle('bg-blue-50/20', isChecked);
        }
    });
}

window.printSelectedBatch = function() {
    if (selectedDishIds.size === 0) {
        if (confirm('คุณยังไม่ได้เลือกเมนูใดๆ ต้องการเลือกเมนูทั้งหมดที่แสดงอยู่ตอนนี้เพื่อพิมพ์ใช่หรือไม่?')) {
            selectAllDishes();
        } else {
            return;
        }
    }

    const badge = document.getElementById('print-batch-badge');
    if (badge) {
        badge.textContent = `ชุดพิมพ์เฉพาะที่เลือก (${selectedDishIds.size} เมนู)`;
    }
    const dateEl = document.getElementById('print-current-date');
    if (dateEl) {
        dateEl.textContent = new Date().toLocaleDateString('th-TH', { 
            year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' 
        });
    }

    isPrintingSelectedOnly = true;
    const content = document.getElementById('main-content');
    if (content && currentTab === 'prep-board') {
        renderKitchenPrepBoard(content);
    }

    window.print();

    setTimeout(() => {
        isPrintingSelectedOnly = false;
        if (content && currentTab === 'prep-board') {
            renderKitchenPrepBoard(content);
        }
    }, 1200);
};

window.printAllDishes = function() {
    isPrintingSelectedOnly = false;
    const badge = document.getElementById('print-batch-badge');
    if (badge) {
        badge.textContent = `ชุดพิมพ์: ทั้งหมด (${appData ? appData.dishes.length : 0} เมนู)`;
    }
    const dateEl = document.getElementById('print-current-date');
    if (dateEl) {
        dateEl.textContent = new Date().toLocaleDateString('th-TH', { 
            year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' 
        });
    }
    const content = document.getElementById('main-content');
    if (content && currentTab === 'prep-board') {
        renderKitchenPrepBoard(content);
    }
    window.print();
};

// -------------------------------------------------------------------------
// PIECE SIZE ENGINE: countable raw materials (shrimp, crab, wings...) ↔ grams
// -------------------------------------------------------------------------
const PIECE_DEFAULTS = {
    RM_SHRIMP_WHITE:  { w: 22,  u: 'ตัว' },
    RM_SHRIMP_RIVER:  { w: 75,  u: 'ตัว' },
    RM_CRAB_BLUE:     { w: 220, u: 'ตัว' },
    RM_SQUID_ROE:     { w: 190, u: 'ตัว' },
    RM_GOURAMI:       { w: 155, u: 'ตัว' },
    RM_CHICKEN_WINGS: { w: 35,  u: 'ชิ้น' },
    RM_CHICKEN_FEET:  { w: 38,  u: 'ตีน' }
};

// Attach piece profile (grams per piece) to raw materials; keeps user-edited values
function ensurePieceProfiles() {
    if (!appData || !appData.raw_materials) return;
    Object.entries(PIECE_DEFAULTS).forEach(([id, def]) => {
        const rm = appData.raw_materials[id];
        if (!rm) return;
        rm.default_piece_weight = def.w;
        rm.piece_unit = def.u;
        if (!(rm.piece_weight > 0)) rm.piece_weight = def.w;
    });
}

// Returns raw material if this dish item is a weighed (g) countable ingredient
function getPieceRm(item) {
    if (!item || item.unit !== 'g' || !appData) return null;
    const rm = appData.raw_materials[item.rm_id];
    return (rm && rm.piece_weight > 0) ? rm : null;
}

// 100g of 22g/piece -> "4-5"; 110g -> "5"
function formatPieces(grams, rm) {
    const x = grams / rm.piece_weight;
    let lo = Math.floor(x + 0.05);
    let hi = Math.ceil(x - 0.05);
    if (lo < 1) lo = 1;
    if (hi < lo) hi = lo;
    return lo === hi ? `${lo}` : `${lo}-${hi}`;
}

function getEffectivePricePerUnit(rm) {
    return (rm.use_custom && rm.custom_price !== undefined) ? rm.custom_price : rm.market_price;
}

let pendingSizeUpdate = null;

// Entry: user typed a new grams-per-piece (or kg + pieces count)
window.startSizeUpdate = function(rmId, newPW) {
    const rm = appData.raw_materials[rmId];
    const w = parseFloat(newPW);
    if (!rm || isNaN(w) || w < 3 || w > 2000) {
        showToast('⚠️ ค่าน้ำหนักต่อตัวไม่ถูกต้อง (ต้องอยู่ระหว่าง 3-2000 กรัม)', 'error');
        renderAll();
        return;
    }
    const nw = Math.round(w * 10) / 10;
    if (Math.abs(nw - rm.piece_weight) < 0.05) {
        showToast('ค่าไซส์เท่าเดิม ไม่มีการเปลี่ยนแปลง', 'info');
        renderAll();
        return;
    }
    pendingSizeUpdate = { rmId, oldPW: rm.piece_weight, newPW: nw, mode: 'keepWeight', selected: new Set() };
    getSizeAffectedItems(rmId).forEach(x => pendingSizeUpdate.selected.add(x.dish.id));
    renderSizeUpdateModal();
};

window.startSizeUpdateFromKg = function(rmId) {
    const kg = parseFloat((document.getElementById('size-kg-' + rmId) || {}).value);
    const pcs = parseFloat((document.getElementById('size-pcs-' + rmId) || {}).value);
    if (isNaN(kg) || isNaN(pcs) || kg <= 0 || pcs <= 0) {
        showToast('⚠️ กรอกน้ำหนัก (กก.) และจำนวนตัวที่ได้ให้ครบ', 'error');
        return;
    }
    startSizeUpdate(rmId, (kg * 1000) / pcs);
};

window.resetPieceWeight = function(rmId) {
    const rm = appData.raw_materials[rmId];
    if (rm && rm.default_piece_weight) startSizeUpdate(rmId, rm.default_piece_weight);
};

function getSizeAffectedItems(rmId) {
    const out = [];
    (appData.dishes || []).forEach(dish => {
        (dish.items || []).forEach(item => {
            if (item.rm_id === rmId && !item.disabled && item.unit === 'g') out.push({ dish, item });
        });
    });
    return out;
}

function computeNewPortion(item, p) {
    return p.mode === 'keepPieces' ? Math.max(1, Math.round(item.portion * p.newPW / p.oldPW)) : item.portion;
}

function renderSizeUpdateModal() {
    const p = pendingSizeUpdate;
    if (!p) return;
    const rm = appData.raw_materials[p.rmId];
    const unit = rm.piece_unit || 'ตัว';
    const price = getEffectivePricePerUnit(rm);
    const affected = getSizeAffectedItems(p.rmId);
    const fmt = (g, pw) => `${formatPieces(g, { piece_weight: pw })}`;

    const rows = affected.map(({ dish, item }) => {
        const newG = computeNewPortion(item, p);
        const checked = p.selected.has(dish.id);
        const effectiveG = (p.mode === 'keepPieces' && !checked) ? item.portion : newG;
        const diffCost = Math.round((effectiveG - item.portion) * price * 100) / 100;
        const diffTxt = diffCost === 0 ? '<span class="text-slate-400">ต้นทุนเท่าเดิม</span>'
            : `<span class="${diffCost > 0 ? 'text-rose-600' : 'text-emerald-600'} font-bold">${diffCost > 0 ? '+' : ''}${diffCost.toFixed(2)} บ.</span>`;
        return `
            <label class="flex items-center gap-2 p-2 rounded-lg border border-slate-200 bg-white text-[11px] cursor-pointer hover:bg-slate-50">
                <input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleSizeDish('${dish.id}', this.checked)" class="w-4 h-4 rounded text-blue-600" ${p.mode === 'keepWeight' ? 'disabled' : ''} />
                <span class="font-bold text-slate-800 flex-1 min-w-0 truncate">${dish.name}</span>
                <span class="text-slate-500 shrink-0">${item.portion}g (${fmt(item.portion, p.oldPW)} ${unit})</span>
                <span class="text-slate-400 shrink-0">→</span>
                <span class="font-black text-blue-800 shrink-0">${effectiveG}g (${fmt(effectiveG, p.newPW)} ${unit})</span>
                <span class="shrink-0 w-16 text-right">${diffTxt}</span>
            </label>`;
    }).join('') || '<div class="text-xs text-slate-400 p-3 text-center">ยังไม่มีเมนูที่ใช้วัตถุดิบนี้</div>';

    let overlay = document.getElementById('size-update-modal');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'size-update-modal';
        overlay.className = 'fixed inset-0 z-[60] bg-slate-900/60 flex items-end sm:items-center justify-center p-0 sm:p-4 print:hidden';
        document.body.appendChild(overlay);
    }
    overlay.innerHTML = `
        <div class="bg-white w-full sm:max-w-2xl rounded-t-2xl sm:rounded-2xl shadow-2xl max-h-[92vh] flex flex-col">
            <div class="p-4 border-b border-slate-200">
                <h3 class="text-base font-black text-slate-900">📏 อัปเดตไซส์ ${rm.name}</h3>
                <p class="text-xs text-slate-600 mt-1">
                    เดิม <strong>${p.oldPW} g/${unit}</strong> (≈${Math.round(10000 / p.oldPW) / 10} ${unit}/กก.)
                    → ใหม่ <strong class="text-blue-700">${p.newPW} g/${unit}</strong> (≈${Math.round(10000 / p.newPW) / 10} ${unit}/กก.)
                </p>
            </div>
            <div class="p-4 overflow-y-auto space-y-3">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    <label class="p-2.5 rounded-xl border-2 cursor-pointer ${p.mode === 'keepWeight' ? 'border-blue-500 bg-blue-50' : 'border-slate-200'}">
                        <input type="radio" name="size-mode" ${p.mode === 'keepWeight' ? 'checked' : ''} onchange="setSizeMode('keepWeight')" />
                        <strong class="ml-1">คงน้ำหนักเดิม (แนะนำ)</strong>
                        <div class="text-slate-600 mt-0.5">จานได้เนื้อเท่าเดิม ต้นทุนเท่าเดิม จำนวน${unit}ที่ต้องหยิบจะเปลี่ยนตามไซส์</div>
                    </label>
                    <label class="p-2.5 rounded-xl border-2 cursor-pointer ${p.mode === 'keepPieces' ? 'border-amber-500 bg-amber-50' : 'border-slate-200'}">
                        <input type="radio" name="size-mode" ${p.mode === 'keepPieces' ? 'checked' : ''} onchange="setSizeMode('keepPieces')" />
                        <strong class="ml-1">คงจำนวน${unit}เดิม</strong>
                        <div class="text-slate-600 mt-0.5">หยิบ${unit}เท่าเดิม น้ำหนักและต้นทุนต่อจานเปลี่ยนตามไซส์ (เลือกเมนูได้)</div>
                    </label>
                </div>
                <div class="text-[11px] font-bold text-slate-700">เมนูที่ใช้วัตถุดิบนี้ (${affected.length} เมนู)</div>
                <div class="space-y-1.5">${rows}</div>
            </div>
            <div class="p-3 border-t border-slate-200 flex flex-col sm:flex-row gap-2 sm:justify-end bg-slate-50 rounded-b-2xl">
                <button onclick="closeSizeModal()" class="px-3 py-2 text-xs font-bold rounded-xl bg-white border border-slate-300 text-slate-600">ยกเลิก</button>
                <button onclick="applySizeUpdate('none')" class="px-3 py-2 text-xs font-bold rounded-xl bg-slate-200 text-slate-800">เปลี่ยนไซส์อย่างเดียว (ปรับสเปกเองภายหลัง)</button>
                <button onclick="applySizeUpdate('selected')" class="px-3 py-2 text-xs font-bold rounded-xl bg-amber-500 text-white">ปรับเฉพาะที่เลือก</button>
                <button onclick="applySizeUpdate('all')" class="px-3 py-2 text-xs font-bold rounded-xl bg-blue-600 text-white">ปรับอัตโนมัติทุกเมนู</button>
            </div>
        </div>`;
}

window.setSizeMode = function(mode) {
    if (!pendingSizeUpdate) return;
    pendingSizeUpdate.mode = mode;
    renderSizeUpdateModal();
};

window.toggleSizeDish = function(dishId, checked) {
    if (!pendingSizeUpdate) return;
    if (checked) pendingSizeUpdate.selected.add(dishId); else pendingSizeUpdate.selected.delete(dishId);
    renderSizeUpdateModal();
};

window.closeSizeModal = function() {
    pendingSizeUpdate = null;
    const el = document.getElementById('size-update-modal');
    if (el) el.remove();
    renderAll();
};

window.applySizeUpdate = function(scope) {
    const p = pendingSizeUpdate;
    if (!p) return;
    const rm = appData.raw_materials[p.rmId];
    let changedDishes = 0;
    if (p.mode === 'keepPieces' && scope !== 'none') {
        getSizeAffectedItems(p.rmId).forEach(({ dish, item }) => {
            if (scope === 'all' || p.selected.has(dish.id)) {
                item.portion = computeNewPortion(item, p);
                dish.is_customized = true;
                markDishUpdated(dish);
                changedDishes++;
            }
        });
    }
    rm.piece_weight = p.newPW;
    pendingSizeUpdate = null;
    const el = document.getElementById('size-update-modal');
    if (el) el.remove();
    recalculateAllDishes();
    saveData(true);
    renderAll();
    publishCloudDelta();
    showToast(changedDishes > 0
        ? `📏 อัปเดตไซส์ ${rm.name} และปรับสเปก ${changedDishes} เมนูแล้ว`
        : `📏 อัปเดตไซส์ ${rm.name} เป็น ${p.newPW} g/${rm.piece_unit || 'ตัว'} แล้ว (จำนวนตัวบนป้ายครัวปรับให้อัตโนมัติ)`);
};

// -------------------------------------------------------------------------
// COST BAND ALERTS (target 30%-36% of normal price) & RECENT UPDATES
// -------------------------------------------------------------------------
const COST_PCT_LOW = 27;
const COST_PCT_HIGH = 36;
const RECENT_DAYS = 7;

function getCostAlertDishes() {
    return (appData.dishes || []).filter(d => d.total_cost_pct < COST_PCT_LOW || d.total_cost_pct > COST_PCT_HIGH);
}

function getRecentUpdatedDishes() {
    const since = Date.now() - RECENT_DAYS * 86400000;
    return (appData.dishes || []).filter(d => d.updated_at && d.updated_at >= since);
}

function markDishUpdated(dish) {
    dish.updated_at = Date.now();
}

function buildCostAlertBanner() {
    const alerts = getCostAlertDishes();
    if (alerts.length === 0) {
        return `<div class="print:hidden mb-4 px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800">✅ ทุกเมนูมีต้นทุนอยู่ในเกณฑ์ ${COST_PCT_LOW}-${COST_PCT_HIGH}% ของราคาขาย</div>`;
    }
    const high = alerts.filter(d => d.total_cost_pct > COST_PCT_HIGH);
    const low = alerts.filter(d => d.total_cost_pct < COST_PCT_LOW);
    const row = d => {
        const isHigh = d.total_cost_pct > COST_PCT_HIGH;
        return `
            <div class="flex items-center gap-2 p-1.5 rounded-lg bg-white border border-slate-200 text-[11px]">
                <span class="shrink-0 font-black px-1.5 py-0.5 rounded ${isHigh ? 'bg-rose-100 text-rose-700' : 'bg-sky-100 text-sky-700'}">${isHigh ? '🔺 สูง' : '🔻 ต่ำ'} ${d.total_cost_pct}%</span>
                <span class="font-bold text-slate-800 flex-1 min-w-0 truncate">${d.name}</span>
                <span class="text-slate-500 shrink-0">ขาย ${d.price}.- / ต้นทุน ${d.total_cost}.-</span>
                <button onclick="openDishEditor('${d.id}')" class="shrink-0 px-2 py-1 rounded-lg bg-blue-600 text-white font-bold">✏️ ปรับสเปก</button>
            </div>`;
    };
    return `
        <details class="print:hidden mb-4 bg-amber-50 border border-amber-300 rounded-2xl p-3">
            <summary class="cursor-pointer text-xs font-bold text-amber-900 flex flex-wrap items-center justify-between gap-2">
                <span>⚠️ ${alerts.length} เมนูมีต้นทุนนอกเกณฑ์ ${COST_PCT_LOW}-${COST_PCT_HIGH}% (สูงเกิน ${high.length} • ต่ำกว่า ${low.length}) — แตะเพื่อดูรายการและปรับสเปก</span>
                <button type="button" onclick="event.preventDefault(); event.stopPropagation(); if(window.PortionBalancer) PortionBalancer.openModal();" class="px-2.5 py-1 rounded-lg bg-violet-700 hover:bg-violet-800 text-white font-bold text-[11px] shadow-xs">
                    ⚖️ ปรับสัดส่วนหลักอัตโนมัติ
                </button>
            </summary>
            <div class="mt-2 space-y-1.5 max-h-80 overflow-y-auto">
                ${high.concat(low).map(row).join('')}
            </div>
        </details>`;
}

window.selectRecentUpdatedDishes = function() {
    const list = getRecentUpdatedDishes();
    if (list.length === 0) {
        showToast(`ยังไม่มีเมนูที่แก้ไข/อัปเดตในรอบ ${RECENT_DAYS} วันล่าสุด`, 'info');
        return;
    }
    selectedDishIds.clear();
    list.forEach(d => selectedDishIds.add(d.id));
    showOnlySelected = true;
    renderAll();
    showToast(`🕒 เลือก ${list.length} เมนูที่อัปเดตล่าสุดแล้ว กด "พิมพ์เฉพาะที่เลือก" ได้เลย`);
};

window.selectCostAlertDishes = function() {
    const list = getCostAlertDishes();
    if (list.length === 0) {
        showToast('ไม่มีเมนูที่ต้นทุนนอกเกณฑ์', 'info');
        return;
    }
    selectedDishIds.clear();
    list.forEach(d => selectedDishIds.add(d.id));
    showOnlySelected = true;
    renderAll();
    showToast(`⚠️ เลือก ${list.length} เมนูที่ต้นทุนนอกเกณฑ์แล้ว`);
};

// -------------------------------------------------------------------------
// TAB 5: Countable / indivisible ingredients (ตัว / ชิ้น / ฟอง / หลอด / ซอง)
// -------------------------------------------------------------------------
const UNIT_SOLD_RM_UNITS = ['ตัว', 'ฟอง', 'หลอด', 'ซอง'];

function renderCountItemsManager(container) {
    const rms = Object.values(appData.raw_materials);
    const weighed = rms.filter(rm => rm.piece_weight > 0);
    const unitSold = rms.filter(rm => UNIT_SOLD_RM_UNITS.includes(rm.unit));

    const menusUsing = (rmId) => {
        const out = [];
        (appData.dishes || []).forEach(d => {
            (d.items || []).forEach(it => {
                if (it.rm_id === rmId && !it.disabled) out.push({ dish: d, item: it });
            });
        });
        return out;
    };

    const menuList = (rm, list) => list.length === 0 ? '' : `
        <details class="mt-2">
            <summary class="cursor-pointer text-[11px] font-bold text-blue-700">ใช้ใน ${list.length} เมนู (ดูรายการ)</summary>
            <div class="mt-1.5 space-y-1 max-h-56 overflow-y-auto">
                ${list.map(({ dish, item }) => {
                    const pr = getPieceRm(item);
                    const qty = pr ? `${formatPieces(item.portion, pr)} ${pr.piece_unit || 'ตัว'} (~${item.portion}g)` : `${item.portion} ${item.unit}`;
                    const out = dish.total_cost_pct > COST_PCT_HIGH || dish.total_cost_pct < COST_PCT_LOW;
                    return `
                    <div class="flex items-center gap-2 text-[11px] p-1 rounded bg-slate-50 border border-slate-100">
                        <span class="font-semibold text-slate-800 flex-1 min-w-0 truncate">${dish.name}</span>
                        <span class="text-slate-600 shrink-0">${qty}</span>
                        <span class="shrink-0 font-bold ${out ? 'text-rose-600' : 'text-emerald-700'}">${dish.total_cost_pct}%</span>
                        <button onclick="openDishEditor('${dish.id}')" class="shrink-0 text-blue-600 font-bold">✏️</button>
                    </div>`;
                }).join('')}
            </div>
        </details>`;

    let html = `
        <div class="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 md:p-5 mb-4">
            <h2 class="text-lg md:text-xl font-bold text-slate-800">🔢 วัตถุดิบนับชิ้น / ตัว / แบ่งไม่ได้</h2>
            <p class="text-xs text-slate-500 mt-1">
                ตรวจสอบกับของจริงที่รับเข้าและอัปเดตได้ตลอด — เมื่อเปลี่ยนไซส์หรือราคา ระบบจะคำนวณต้นทุนทุกเมนูที่เกี่ยวข้องใหม่ทันที
                และเสนอให้ปรับสเปกตามสัดส่วนต้นทุนเดิม
            </p>
        </div>
        <h3 class="text-sm font-black text-slate-800 mb-2">🦐 ซื้อเป็นกิโล แต่ครัวนับเป็นตัว/ชิ้น (${weighed.length} รายการ)</h3>
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-3 mb-6">`;

    weighed.forEach(rm => {
        const unit = rm.piece_unit || 'ตัว';
        const price = getEffectivePricePerUnit(rm);
        const costPerPiece = Math.round(price * rm.piece_weight * 100) / 100;
        const list = menusUsing(rm.id).filter(x => x.item.unit === 'g');
        const changed = rm.piece_weight !== rm.default_piece_weight;
        html += `
            <div class="bg-white rounded-2xl border border-slate-200 p-3 shadow-xs">
                <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                        <div class="font-black text-slate-900 text-sm">${rm.name}</div>
                        <div class="text-[11px] text-slate-500 mt-0.5">ราคาที่ใช้ ${Math.round(price * 1000 * 100) / 100}.-/กก. • ต้นทุน ${costPerPiece.toFixed(2)} บ./${unit}</div>
                    </div>
                    <div class="text-right shrink-0">
                        <div class="text-base font-black text-blue-800">${rm.piece_weight} g/${unit}</div>
                        <div class="text-[11px] text-slate-500">≈ ${Math.round(10000 / rm.piece_weight) / 10} ${unit}/กก.${changed ? ' • ปรับแล้ว' : ''}</div>
                    </div>
                </div>
                <div class="mt-2 p-2 rounded-xl bg-slate-50 border border-slate-100 space-y-1.5 text-[11px] text-slate-600">
                    <div class="flex items-center gap-1 flex-wrap">
                        ชั่ง <input id="size-kg-${rm.id}" type="number" step="any" min="0" value="1" class="w-14 text-center p-1 border border-slate-300 rounded bg-white" /> กก. ได้
                        <input id="size-pcs-${rm.id}" type="number" step="any" min="0" placeholder="จำนวน" class="w-16 text-center p-1 border border-slate-300 rounded bg-white" /> ${unit}
                        <button onclick="startSizeUpdateFromKg('${rm.id}')" class="px-2 py-1 rounded bg-blue-600 text-white font-bold">อัปเดตไซส์</button>
                    </div>
                    <div class="flex items-center gap-1 flex-wrap">
                        หรือกรอก g/${unit}:
                        <input type="number" step="any" min="0" value="${rm.piece_weight}" onchange="startSizeUpdate('${rm.id}', this.value)" class="w-16 text-center p-1 border border-slate-300 rounded bg-white" />
                        ${changed ? `<button onclick="resetPieceWeight('${rm.id}')" class="px-2 py-1 rounded bg-slate-200 text-slate-700 font-bold">คืนค่ามาตรฐาน ${rm.default_piece_weight}g</button>` : ''}
                    </div>
                </div>
                ${menuList(rm, list)}
            </div>`;
    });

    html += `</div>
        <h3 class="text-sm font-black text-slate-800 mb-2">🥚 ขายเป็นหน่วย แบ่งไม่ได้ (${unitSold.length} รายการ)</h3>
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">`;

    unitSold.forEach(rm => {
        const useCustom = rm.use_custom === true;
        const val = useCustom && rm.custom_price_display !== undefined ? rm.custom_price_display : rm.display_price;
        const list = menusUsing(rm.id);
        const outCount = list.filter(x => x.dish.total_cost_pct > COST_PCT_HIGH || x.dish.total_cost_pct < COST_PCT_LOW).length;
        html += `
            <div class="bg-white rounded-2xl border border-slate-200 p-3 shadow-xs">
                <div class="flex items-center justify-between gap-2">
                    <div class="min-w-0">
                        <div class="font-black text-slate-900 text-sm">${rm.name}</div>
                        <div class="text-[11px] text-slate-500 mt-0.5">หน่วยนับ: ${rm.unit} • ใช้ใน ${list.length} เมนู${outCount ? ` • <span class="text-rose-600 font-bold">นอกเกณฑ์ ${outCount} เมนู</span>` : ''}</div>
                    </div>
                    <div class="flex items-center gap-1 shrink-0 text-[11px] text-slate-600">
                        <input type="number" step="any" min="0" value="${val}" onchange="updateCustomPrice('${rm.id}', this.value)" class="w-20 text-right p-1.5 text-xs font-bold border border-slate-300 rounded-lg bg-slate-50" />
                        บ./${rm.unit}
                    </div>
                </div>
                ${menuList(rm, list)}
            </div>`;
    });
    html += '</div>';
    container.innerHTML = html;
}

// Helper to generate a single Wall Card HTML for print/screen
function generateWallCardHtml(dish, idx, isSel) {
    const station = getDishStation(dish);
    const activeItems = (dish.items || []).filter(item => !item.disabled);
    return `
        <div class="dish-item wall-card bg-white rounded-xl border border-slate-200 p-2.5 shadow-xs flex flex-col justify-between transition-all hover:border-blue-400 break-inside-avoid ${isSel ? 'is-selected-for-print ring-2 ring-blue-500 bg-blue-50/20' : ''}" data-dish-id="${dish.id}">
            <div>
                <!-- Header of Wall Card -->
                <div class="flex items-center justify-between gap-1.5 border-b border-slate-100 pb-1 mb-1">
                    <div class="flex items-center gap-1.5 min-w-0">
                        <label class="cursor-pointer inline-flex items-center no-print" onclick="event.stopPropagation()">
                            <input type="checkbox" data-dish-id="${dish.id}" onchange="toggleDishSelection('${dish.id}', event)" class="dish-checkbox w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer" ${isSel ? 'checked' : ''}>
                        </label>
                        <span class="text-[10px] font-black text-slate-700 bg-slate-100 px-1.5 py-0.2 rounded border border-slate-200 shrink-0">#${idx + 1}</span>
                        <h4 class="font-black text-slate-900 text-xs md:text-sm truncate">
                            ${dish.name}
                        </h4>
                    </div>
                    <div class="flex items-center gap-1 shrink-0">
                        <span class="text-[10px] font-bold px-1.5 py-0.5 rounded border ${station.color}">
                            ${station.icon} ${station.name}
                        </span>
                        <span class="text-xs font-black text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200" title="ราคาขายหน้าร้าน">
                            ${dish.price}.-
                        </span>
                        ${(dish.total_cost_pct > COST_PCT_HIGH || dish.total_cost_pct < COST_PCT_LOW) ? `<span class="no-print text-[10px] font-black px-1.5 py-0.5 rounded border ${dish.total_cost_pct > COST_PCT_HIGH ? 'bg-rose-50 text-rose-700 border-rose-300' : 'bg-sky-50 text-sky-700 border-sky-300'}" title="ต้นทุนนอกเกณฑ์ ${COST_PCT_LOW}-${COST_PCT_HIGH}%">⚠️ ${dish.total_cost_pct}%</span>` : ''}
                        ${(dish.updated_at && dish.updated_at >= Date.now() - RECENT_DAYS * 86400000) ? '<span class="no-print text-[10px] font-black px-1 py-0.5 rounded bg-violet-50 text-violet-700 border border-violet-200">🆕</span>' : ''}
                        ${showDeliveryPrices ? `
                            <span class="text-[11px] font-black text-teal-800 bg-teal-50 px-1.5 py-0.5 rounded border border-teal-300" title="ราคา Grab / Lineman (+${deliveryMarkupPct}%)">
                                🛵 ${dish.delivery_price}.-
                            </span>
                        ` : ''}
                    </div>
                </div>

                <!-- Ingredients List with LARGE BOLD Numbers (Only Active Items) -->
                <div class="space-y-1">
                    ${activeItems.length > 0 ? activeItems.map(item => {
                        const pInfo = getProteinColorInfo(item.rm_name);
                        const pieceRm = getPieceRm(item);
                        const actionIcon = pieceRm ? '🔢' : (item.action === 'ชั่งน้ำหนัก' ? '⚖️' : item.action === 'นับชิ้น' ? '🔢' : '🧪');
                        const portionHtml = pieceRm
                            ? `${actionIcon} ${formatPieces(item.portion, pieceRm)} <strong class="text-[10px] font-normal text-slate-600">${pieceRm.piece_unit || 'ตัว'}</strong> <span class="text-[9px] font-normal text-slate-500">(~${item.portion}g)</span>`
                            : `${actionIcon} ${item.portion} <strong class="text-[10px] font-normal text-slate-600">${item.unit}</strong>`;
                        return `
                            <div class="flex items-center justify-between text-[11px] p-1 rounded bg-slate-50 border border-slate-100 border-l-2 ${pInfo.border}">
                                <span class="truncate font-semibold text-slate-800 pr-1">
                                    ${item.rm_name}
                                    ${item.type === 'primary' ? '<span class="text-[9px] text-rose-600 font-bold ml-0.5">(หลัก)</span>' : ''}
                                </span>
                                <span class="font-black text-blue-900 shrink-0 text-xs bg-white px-1.5 py-0.2 rounded border border-slate-200">
                                    ${portionHtml}
                                </span>
                            </div>
                        `;
                    }).join('') : '<div class="text-[11px] text-slate-400 py-1 text-center font-medium">ไม่มีวัตถุดิบที่เปิดใช้งาน</div>'}
                </div>
            </div>

            <!-- Footer with Cost Summary & Quick Edit -->
            <div class="mt-1.5 pt-1 border-t border-slate-100 flex items-center justify-between text-[10px] text-slate-500">
                <span>ต้นทุน: <strong class="text-slate-700">${dish.primary_secondary_cost}.-</strong> (${dish.total_cost_pct}%)</span>
                <button onclick="openDishEditor('${dish.id}')" class="text-blue-600 hover:text-blue-800 font-bold no-print">
                    ✏️ ปรับสเปก
                </button>
            </div>
        </div>
    `;
}

// Layout dishes into A4 pages across 3 columns:
// Round-robin Left-to-Right (Col 1 -> Col 2 -> Col 3 -> Col 1...)
// Vertical packing hugs the card above tightly (Zero waste height / Masonry)
// Dynamic tolerance: allows overflow up to 3 ingredient lines before cascading to Col 2, Col 3, then next page
function layoutDishesIntoPages(dishList) {
    const BASE_CARD_HEIGHT = 15.0; // mm (header + footer + card padding)
    const LINE_HEIGHT = 5.3;       // mm (each ingredient row)
    const CARD_GAP = 2.5;          // mm (vertical gap between cards, matches CSS gap: 2.5mm)
    const PAGE_HEIGHT_LIMIT = 270.0; // mm (printable height per A4 sheet)
    const OVERFLOW_TOLERANCE = 3 * LINE_HEIGHT; // ~15.9mm (up to 3 lines overflow allowed per user Rule B)
    const MAX_COL_CAPACITY = PAGE_HEIGHT_LIMIT + OVERFLOW_TOLERANCE; // ~285.9mm

    function estimateDishHeight(dish) {
        const activeCount = (dish.items || []).filter(item => !item.disabled).length;
        const lineCount = activeCount > 0 ? activeCount : 1;
        return BASE_CARD_HEIGHT + (lineCount * LINE_HEIGHT) + CARD_GAP;
    }

    const pages = [];
    let currentPage = {
        cols: [[], [], []],
        colHeights: [0, 0, 0]
    };
    pages.push(currentPage);

    let nextTargetCol = 0; // round-robin: 0 -> 1 -> 2 -> 0 -> 1 -> 2 ...

    dishList.forEach((dish, idx) => {
        const h = estimateDishHeight(dish);
        let placed = false;
        const candidateCols = [nextTargetCol, (nextTargetCol + 1) % 3, (nextTargetCol + 2) % 3];
        
        for (const colIdx of candidateCols) {
            if (currentPage.colHeights[colIdx] === 0 || (currentPage.colHeights[colIdx] + h <= MAX_COL_CAPACITY)) {
                currentPage.cols[colIdx].push({ dish, globalIdx: idx });
                currentPage.colHeights[colIdx] += h;
                nextTargetCol = (colIdx + 1) % 3;
                placed = true;
                break;
            }
        }
        
        if (!placed) {
            currentPage = {
                cols: [[], [], []],
                colHeights: [0, 0, 0]
            };
            pages.push(currentPage);
            currentPage.cols[0].push({ dish, globalIdx: idx });
            currentPage.colHeights[0] += h;
            nextTargetCol = 1;
        }
    });

    return pages;
}

function renderKitchenPrepBoard(container) {
    const dishes = getFilteredDishes();

    const wokCount = appData.dishes.filter(d => getDishStation(d).id === 'wok').length;
    const soupCount = appData.dishes.filter(d => getDishStation(d).id === 'soup').length;
    const grillCount = appData.dishes.filter(d => getDishStation(d).id === 'grill').length;
    const saladCount = appData.dishes.filter(d => getDishStation(d).id === 'salad').length;
    const omeletCount = appData.dishes.filter(d => getDishStation(d).id === 'omelet').length;

    const topControls = `
        <div class="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 mb-4 print:hidden">
            <div>
                <h2 class="text-lg md:text-xl font-bold text-slate-800 flex items-center gap-2">
                    📋 กระดานสเปกวัตถุดิบสำหรับครัว (Kitchen Prep Board)
                </h2>
                <p class="text-xs text-slate-500 mt-0.5">
                    แสดงเฉพาะสิ่งที่คนครัวต้อง <strong>ชั่ง (กรัม) / ตวง (มล.) / นับชิ้น</strong> • ติ๊กเลือกเมนูเพื่อสั่งพิมพ์เฉพาะชุดที่ต้องการได้
                </p>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
                <button onclick="setViewMode('wall-sheet')" class="flex-1 sm:flex-initial px-3 py-1.5 text-xs font-bold rounded-lg border transition-all ${
                    viewMode === 'wall-sheet' ? 'bg-blue-600 text-white border-blue-600 shadow-xs' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }">
                    📌 ป้ายย่อติดผนัง (Wall Sheet)
                </button>
                <button onclick="setViewMode('cards')" class="flex-1 sm:flex-initial px-3 py-1.5 text-xs font-bold rounded-lg border transition-all ${
                    viewMode === 'cards' ? 'bg-blue-600 text-white border-blue-600 shadow-xs' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }">
                    🗂️ การ์ดครัว
                </button>
                <button onclick="setViewMode('table')" class="flex-1 sm:flex-initial px-3 py-1.5 text-xs font-bold rounded-lg border transition-all ${
                    viewMode === 'table' ? 'bg-blue-600 text-white border-blue-600 shadow-xs' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }">
                    📑 ตารางรวม
                </button>
            </div>
        </div>

        <!-- Custom Batch Selection Toolbar -->
        <div id="batch-toolbar" class="bg-white rounded-2xl border border-slate-200 p-3 mb-4 shadow-xs print:hidden">
            <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <!-- Station selection buttons -->
                <div class="flex flex-wrap items-center gap-1.5 text-xs">
                    <span class="font-bold text-slate-700 mr-1 flex items-center gap-1">
                        🏷️ ทางลัดเลือกตามเตา:
                    </span>
                    <button onclick="selectStationDishes('wok', 'เตาผัด')" class="px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 font-semibold transition-all">
                        🔥 เตาผัด (${wokCount})
                    </button>
                    <button onclick="selectStationDishes('soup', 'เตาต้ม/แกง')" class="px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 font-semibold transition-all">
                        🍲 เตาต้ม/แกง (${soupCount})
                    </button>
                    <button onclick="selectStationDishes('grill', 'เตาย่าง/ทอด')" class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-200 font-semibold transition-all">
                        🦐 เตาเผา/ย่าง/ทอด (${grillCount})
                    </button>
                    <button onclick="selectStationDishes('salad', 'สเตชันยำ')" class="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-semibold transition-all">
                        🥗 สเตชันยำ (${saladCount})
                    </button>
                    <button onclick="selectStationDishes('omelet', 'เตาไข่')" class="px-2.5 py-1 rounded-lg bg-yellow-50 hover:bg-yellow-100 text-yellow-800 border border-yellow-200 font-semibold transition-all">
                        🍳 เตาไข่ (${omeletCount})
                    </button>
                    <button onclick="selectRecentUpdatedDishes()" class="px-2.5 py-1 rounded-lg bg-violet-50 hover:bg-violet-100 text-violet-800 border border-violet-200 font-semibold transition-all">
                        🕒 อัปเดตล่าสุด (${getRecentUpdatedDishes().length})
                    </button>
                    <button onclick="selectCostAlertDishes()" class="px-2.5 py-1 rounded-lg bg-orange-50 hover:bg-orange-100 text-orange-800 border border-orange-200 font-semibold transition-all">
                        ⚠️ ต้นทุนนอกเกณฑ์ (${getCostAlertDishes().length})
                    </button>
                    <span class="text-slate-300">|</span>
                    <button onclick="selectAllDishes()" class="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-medium">
                        ☑️ ทั้งหมด
                    </button>
                    <button onclick="deselectAllDishes()" class="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-600 font-medium">
                        ⬜ ล้าง
                    </button>
                </div>

                <!-- Action / Print button -->
                <div class="flex items-center gap-2 w-full lg:w-auto justify-start flex-wrap">
                    <span class="text-xs font-bold px-2.5 py-1.5 rounded-lg bg-blue-50 text-blue-800 border border-blue-200 whitespace-nowrap">
                        เลือกแล้ว: <strong class="selected-count-badge font-black text-blue-900">${selectedDishIds.size}</strong> เมนู
                    </span>
                    ${selectedDishIds.size > 0 ? `
                        <button onclick="toggleShowOnlySelected()" class="px-2.5 py-1.5 text-xs font-bold rounded-xl transition-all whitespace-nowrap ${
                            showOnlySelected 
                            ? 'bg-blue-600 text-white shadow-xs' 
                            : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200'
                        }">
                            ${showOnlySelected ? '👁️ ดูทั้งหมด' : '👁️ ดูเฉพาะที่เลือก'}
                        </button>
                    ` : ''}
                    <button onclick="printSelectedBatch()" class="print-selected-btn px-3.5 py-1.5 text-xs font-bold rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm flex items-center gap-1.5 transition-all whitespace-nowrap ${selectedDishIds.size === 0 ? 'opacity-60' : ''}">
                        🖨️ พิมพ์เฉพาะที่เลือก (<span class="selected-count-badge">${selectedDishIds.size}</span>)
                    </button>
                    <button onclick="printAllDishes()" class="px-2.5 py-1.5 text-xs font-semibold rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 transition-all whitespace-nowrap">
                        พิมพ์ทั้งหมด
                    </button>
                </div>
            </div>
        </div>
    ` + buildCostAlertBanner();

    if (dishes.length === 0) {
        container.innerHTML = topControls + `
            <div class="p-12 text-center bg-white rounded-2xl border border-slate-200 text-slate-400">
                <p class="text-base font-semibold">ไม่พบรายการเมนูที่ตรงกับคำค้นหา</p>
            </div>
        `;
        return;
    }

    if (viewMode === 'wall-sheet') {
        const targetDishes = (isPrintingSelectedOnly || showOnlySelected) 
            ? dishes.filter(d => selectedDishIds.has(d.id)) 
            : dishes;

        if (targetDishes.length === 0) {
            container.innerHTML = topControls + `
                <div class="p-12 text-center bg-white rounded-2xl border border-slate-200 text-slate-400">
                    <p class="text-base font-semibold">ไม่มีรายการเมนูที่เลือกสำหรับแสดงผล</p>
                    <p class="text-xs mt-1">โปรดติ๊กเลือกเมนูที่ต้องการ หรือกดปุ่ม "ดูทั้งหมด"</p>
                </div>
            `;
            return;
        }

        const pages = layoutDishesIntoPages(targetDishes);

        // 1. Screen View: Responsive 1-col on mobile (100% full width, vertical scroll only, no horizontal scroll!), 2-col on md, 3-col on xl
        const screenHtml = `
            <div class="screen-wall-view print:hidden space-y-3">
                ${pages.length > 1 ? `
                    <div class="bg-blue-50/70 border border-blue-200/80 rounded-xl px-3 py-2 text-xs text-blue-800 flex items-center justify-between">
                        <span>📄 หากสั่งพิมพ์ตอนนี้ จะจัดลงกระดาษ A4 ได้ <strong>${pages.length} แผ่น</strong> (รวม ${targetDishes.length} เมนู)</span>
                        <span class="text-[11px] text-blue-600 hidden sm:inline">จัด 3 คอลัมน์แนบชิดอัตโนมัติ</span>
                    </div>
                ` : `
                    <div class="bg-emerald-50/70 border border-emerald-200/80 rounded-xl px-3 py-1.5 text-xs text-emerald-800 flex items-center justify-between">
                        <span>✅ พอดี <strong>1 แผ่น A4</strong> พอดีสำหรับการพิมพ์ (${targetDishes.length} เมนู)</span>
                    </div>
                `}
                <div class="screen-wall-grid grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5 w-full">
                    ${targetDishes.map((dish, idx) => generateWallCardHtml(dish, idx, selectedDishIds.has(dish.id))).join('')}
                </div>
            </div>
        `;

        // 2. Print View: High Density 3-Column A4 Paginated Masonry Layout (Active only when printing)
        let printHtml = '<div class="print-wall-container hidden print:block">';
        pages.forEach((page, pageIdx) => {
            printHtml += `
                <div class="wall-page">
                    <div class="wall-columns">
                        <div class="wall-col">
                            ${page.cols[0].map(item => generateWallCardHtml(item.dish, item.globalIdx, selectedDishIds.has(item.dish.id))).join('')}
                        </div>
                        <div class="wall-col">
                            ${page.cols[1].map(item => generateWallCardHtml(item.dish, item.globalIdx, selectedDishIds.has(item.dish.id))).join('')}
                        </div>
                        <div class="wall-col">
                            ${page.cols[2].map(item => generateWallCardHtml(item.dish, item.globalIdx, selectedDishIds.has(item.dish.id))).join('')}
                        </div>
                    </div>
                </div>
            `;
        });
        printHtml += '</div>';

        container.innerHTML = topControls + screenHtml + printHtml;
        return;
    } else if (viewMode === 'cards') {
        // Detailed Card View
        let cardsHtml = '<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 md:gap-5 print:grid-cols-2">';
        dishes.forEach((dish) => {
            const catObj = appData.categories.find(c => c.id === dish.category);
            const catName = catObj ? catObj.name.split('(')[0] : '';
            const station = getDishStation(dish);
            const isSel = selectedDishIds.has(dish.id);
            const activeItems = (dish.items || []).filter(item => !item.disabled);

            cardsHtml += `
                <div class="dish-item bg-white rounded-2xl border border-slate-200 shadow-xs hover:shadow-md transition-all overflow-hidden flex flex-col justify-between print:border-slate-400 print:shadow-none print:break-inside-avoid ${isSel ? 'is-selected-for-print ring-2 ring-blue-500 bg-blue-50/20' : ''}" data-dish-id="${dish.id}">
                    <div class="p-4 border-b border-slate-100 bg-slate-50/70">
                        <div class="flex items-center justify-between gap-2">
                            <div class="flex items-center gap-2">
                                <label class="cursor-pointer inline-flex items-center no-print" onclick="event.stopPropagation()">
                                    <input type="checkbox" data-dish-id="${dish.id}" onchange="toggleDishSelection('${dish.id}', event)" class="dish-checkbox w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer" ${isSel ? 'checked' : ''}>
                                </label>
                                <span class="text-[11px] font-bold px-2 py-0.5 rounded bg-blue-100 text-blue-800 uppercase tracking-wider">
                                    ${catName} | รูปที่ ${dish.image_ref}
                                </span>
                            </div>
                            <div class="text-right">
                                <span class="text-base font-black text-emerald-700" title="ราคาขายหน้าร้าน">
                                    ${dish.price.toLocaleString()}.-
                                </span>
                                ${showDeliveryPrices ? `
                                    <div class="text-[11px] font-black text-teal-700">🛵 Grab/LM: ${dish.delivery_price.toLocaleString()}.-</div>
                                ` : ''}
                            </div>
                        </div>
                        <h3 class="text-base md:text-lg font-bold text-slate-800 mt-1 leading-snug">
                            ${dish.name}
                        </h3>
                    </div>

                    <div class="p-4 flex-1">
                        <div class="text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-2.5 flex items-center justify-between">
                            <span>สเปกวัตถุดิบ (ชั่ง/ตวง/นับ)</span>
                            <button onclick="openDishEditor('${dish.id}')" class="text-blue-600 hover:text-blue-800 font-bold text-xs no-print">
                                ✏️ ปรับสเปก
                            </button>
                        </div>

                        <div class="space-y-2">
                            ${activeItems.length > 0 ? activeItems.map(item => {
                                const actionBg = item.action === 'ชั่งน้ำหนัก' 
                                    ? 'bg-amber-50 text-amber-800 border-amber-200' 
                                    : item.action === 'นับชิ้น' 
                                        ? 'bg-purple-50 text-purple-800 border-purple-200' 
                                        : 'bg-sky-50 text-sky-800 border-sky-200';
                                
                                const actionIcon = item.action === 'ชั่งน้ำหนัก' ? '⚖️' : item.action === 'นับชิ้น' ? '🔢' : '🧪';

                                return `
                                    <div class="p-3 rounded-xl border border-slate-100 bg-slate-50/60 flex items-start justify-between gap-2">
                                        <div class="flex-1">
                                            <div class="flex items-center gap-1.5 flex-wrap">
                                                <span class="text-xs md:text-sm font-bold text-slate-800">${item.rm_name}</span>
                                                ${item.type === 'primary' 
                                                    ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-bold">หลัก</span>' 
                                                    : '<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600 font-medium">รอง</span>'}
                                            </div>
                                            ${item.note ? `<p class="text-[11px] text-slate-500 mt-1 leading-snug">${item.note}</p>` : ''}
                                        </div>
                                        <div class="text-right shrink-0">
                                            <div class="text-base font-black text-blue-700">
                                                ${item.portion} <span class="text-xs font-normal text-slate-600">${item.unit}</span>
                                            </div>
                                            <span class="inline-block text-[10px] px-1.5 py-0.5 rounded border ${actionBg} font-bold mt-1">
                                                ${actionIcon} ${item.action}
                                            </span>
                                        </div>
                                    </div>
                                `;
                            }).join('') : '<div class="text-xs text-slate-400 p-3 text-center bg-slate-50 rounded-xl">ไม่มีวัตถุดิบที่เปิดใช้งาน</div>'}
                        </div>
                    </div>

                    <div class="p-3.5 bg-slate-50 border-t border-slate-100 text-[11px] text-slate-500 flex items-center justify-between">
                        <span>ต้นทุนหลัก-รอง: <strong class="text-slate-800 font-bold">${dish.primary_secondary_cost}.-</strong> (${dish.ps_cost_pct}%)</span>
                        <span class="font-bold ${dish.total_cost_pct <= 40 ? 'text-emerald-600' : 'text-rose-600'}">
                            Food Cost ${dish.total_cost_pct}%
                        </span>
                    </div>
                </div>
            `;
        });
        cardsHtml += '</div>';
        container.innerHTML = topControls + cardsHtml;
    } else {
        // Table View with Checkboxes
        let tableHtml = `
            <div class="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto print:border-none print:shadow-none">
                <table class="w-full text-left text-xs text-slate-600 border-collapse">
                    <thead class="bg-slate-100 text-slate-700 uppercase font-bold text-[11px] border-b border-slate-200">
                        <tr>
                            <th class="p-3 w-8 text-center no-print">เลือก</th>
                            <th class="p-3">เมนู</th>
                            <th class="p-3">ราคาหน้าร้าน</th>
                            ${showDeliveryPrices ? '<th class="p-3 text-right bg-emerald-50/50 text-emerald-900 border-l border-emerald-200 whitespace-nowrap">🛵 Grab / Lineman</th>' : ''}
                            <th class="p-3">สเปกวัตถุดิบครัว (ชั่ง/ตวง/นับ)</th>
                            <th class="p-3 text-right">ต้นทุนหลัก-รอง</th>
                            <th class="p-3 text-right">Food Cost %</th>
                            <th class="p-3 text-center print:hidden">จัดการ</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">
        `;

        dishes.forEach((dish) => {
            const isSel = selectedDishIds.has(dish.id);
            const activeItems = (dish.items || []).filter(item => !item.disabled);
            tableHtml += `
                <tr class="dish-item hover:bg-slate-50 transition-colors ${isSel ? 'is-selected-for-print bg-blue-50/30' : ''}" data-dish-id="${dish.id}">
                    <td class="p-3 text-center no-print">
                        <input type="checkbox" data-dish-id="${dish.id}" onchange="toggleDishSelection('${dish.id}', event)" class="dish-checkbox w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer" ${isSel ? 'checked' : ''}>
                    </td>
                    <td class="p-3 font-bold text-slate-800 text-sm whitespace-nowrap">
                        ${dish.name}
                    </td>
                    <td class="p-3 font-bold text-emerald-700 whitespace-nowrap">${dish.price}.-</td>
                    ${showDeliveryPrices ? `<td class="p-3 text-right font-black text-teal-800 bg-teal-50/30 border-l border-teal-200 whitespace-nowrap">${dish.delivery_price}.-</td>` : ''}
                    <td class="p-3">
                        <div class="flex flex-wrap gap-1.5">
                            ${activeItems.length > 0 ? activeItems.map(item => `
                                <div class="px-2 py-1 rounded-lg bg-slate-100 border border-slate-200 text-[11px] leading-tight">
                                    <strong class="text-slate-800">${item.rm_name}</strong>: 
                                    <span class="text-blue-700 font-bold">${item.portion} ${item.unit}</span>
                                    <span class="text-slate-500">(${item.action})</span>
                                </div>
                            `).join('') : '<span class="text-slate-400">ไม่มีวัตถุดิบที่เปิดใช้งาน</span>'}
                        </div>
                    </td>
                    <td class="p-3 text-right font-bold text-slate-700 whitespace-nowrap">${dish.primary_secondary_cost}.-</td>
                    <td class="p-3 text-right font-black whitespace-nowrap ${dish.total_cost_pct <= 40 ? 'text-emerald-600' : 'text-rose-600'}">
                        ${dish.total_cost_pct}%
                    </td>
                    <td class="p-3 text-center print:hidden whitespace-nowrap">
                        <button onclick="openDishEditor('${dish.id}')" class="px-2.5 py-1 text-xs font-semibold rounded bg-blue-50 text-blue-600 hover:bg-blue-100">
                            ✏️ ปรับ
                        </button>
                    </td>
                </tr>
            `;
        });

        tableHtml += `
                    </tbody>
                </table>
            </div>
        `;
        container.innerHTML = topControls + tableHtml;
    }
}

// -------------------------------------------------------------------------
// TAB 2: Cost Analysis & Margin Controller
// -------------------------------------------------------------------------
function renderCostAnalysis(container) {
    const dishes = getFilteredDishes();

    let html = `
        <div class="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 md:p-5 mb-5">
            <div class="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                <div>
                    <h2 class="text-lg md:text-xl font-bold text-slate-800 flex items-center gap-2">
                        📊 โครงสร้างต้นทุนอาหารและกำไรขั้นต้น (Cost & Margin Controller)
                    </h2>
                    <p class="text-xs text-slate-500 mt-0.5">
                        เป้าหมาย: ต้นทุนรวม &le; 40% | กำไรขั้นต้น &ge; 60% | ต้นทุนวัตถุดิบหลัก-รอง 35% - 40%
                    </p>
                </div>
                <div class="flex items-center gap-2 flex-wrap text-xs">
                    <button type="button" onclick="if(window.PortionBalancer) PortionBalancer.openModal()" class="px-3 py-1.5 bg-violet-700 hover:bg-violet-800 text-white rounded-xl font-bold shadow-xs flex items-center gap-1.5 transition-all">
                        ⚖️ ปรับสัดส่วนหลักอัตโนมัติ
                        ${window.PortionBalancer && PortionBalancer.getConfig().autoApplyOnPriceChange ? '<span class="px-1 rounded bg-emerald-400 text-slate-900 text-[9px] font-black">AUTO</span>' : ''}
                    </button>
                    <span class="text-slate-600 bg-blue-50 px-3 py-1.5 rounded-lg border border-blue-200">
                        💡 คลิกปุ่ม <strong class="text-blue-700">"ปรับสเปก"</strong> เพื่อแก้ไขสูตร หรือ <strong class="text-violet-700">"⚖️"</strong> เพื่อปรับสัดส่วนหลักให้ตรงเป้า
                    </span>
                    ${!showDeliveryPrices ? `
                        <button onclick="toggleDeliveryMode(true)" class="px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 rounded-lg font-bold transition-all">
                            🛵 แสดงราคา Grab/Lineman
                        </button>
                    ` : ''}
                </div>
            </div>
        </div>

        <div class="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-x-auto">
            <table class="w-full text-left text-xs text-slate-600 border-collapse">
                <thead class="bg-slate-100 text-slate-700 uppercase font-bold text-[11px] border-b border-slate-200">
                    <tr>
                        <th class="p-3">เมนูอาหาร</th>
                        <th class="p-3 text-right">ราคาขายหน้าร้าน</th>
                        ${showDeliveryPrices ? `
                            <th class="p-3 text-right bg-emerald-50/70 text-emerald-900 border-l border-emerald-200 whitespace-nowrap">🛵 Grab/LM (+${deliveryMarkupPct}%)</th>
                            <th class="p-3 text-right bg-emerald-50/70 text-emerald-900 whitespace-nowrap">GP เดลิเวอรีสุทธิ (หัก GP 30%)</th>
                        ` : ''}
                        <th class="p-3 text-right">ต้นทุนหลัก+รอง</th>
                        <th class="p-3 text-right">% หลัก-รอง</th>
                        <th class="p-3 text-right">เครื่องปรุง (~2.5%)</th>
                        <th class="p-3 text-right">ต้นทุนรวม</th>
                        <th class="p-3 text-right">Food Cost %</th>
                        <th class="p-3 text-right">กำไรขั้นต้น (GP หน้าร้าน)</th>
                        <th class="p-3 text-center">สถานะ</th>
                        <th class="p-3 text-center">จัดการ</th>
                    </tr>
                </thead>
                <tbody class="divide-y divide-slate-100">
    `;

    dishes.forEach((dish) => {
        const isCompliant = dish.is_target_compliant;
        html += `
            <tr class="hover:bg-slate-50 transition-colors">
                <td class="p-3 font-bold text-slate-800 text-sm whitespace-nowrap">
                    ${dish.name}
                    <div class="text-[10px] text-slate-400 font-normal">รูปภาพชุดที่ ${dish.image_ref}</div>
                </td>
                <td class="p-3 text-right font-black text-slate-800 whitespace-nowrap">${dish.price}.-</td>
                ${showDeliveryPrices ? `
                    <td class="p-3 text-right font-black text-teal-800 bg-teal-50/40 border-l border-teal-200 whitespace-nowrap">
                        ${dish.delivery_price}.-
                    </td>
                    <td class="p-3 text-right font-bold text-teal-900 bg-teal-50/40 whitespace-nowrap">
                        ${dish.delivery_gross_profit}.- 
                        <span class="text-[10px] font-black ${dish.delivery_gross_margin_pct >= 60 ? 'text-emerald-700' : 'text-amber-700'}">(${dish.delivery_gross_margin_pct}%)</span>
                    </td>
                ` : ''}
                <td class="p-3 text-right font-bold text-blue-700 whitespace-nowrap">${dish.primary_secondary_cost}.-</td>
                <td class="p-3 text-right font-semibold text-blue-600 whitespace-nowrap">${dish.ps_cost_pct}%</td>
                <td class="p-3 text-right text-slate-400 whitespace-nowrap">${dish.minor_seasoning_cost}.-</td>
                <td class="p-3 text-right font-bold text-slate-800 whitespace-nowrap">${dish.total_cost}.-</td>
                <td class="p-3 text-right font-black whitespace-nowrap ${dish.total_cost_pct <= 40 ? 'text-emerald-600' : 'text-rose-600'}">
                    ${dish.total_cost_pct}%
                </td>
                <td class="p-3 text-right font-black text-emerald-700 whitespace-nowrap">
                    ${dish.gross_profit}.- <span class="text-[10px] text-emerald-600">(${dish.gross_margin_pct}%)</span>
                </td>
                <td class="p-3 text-center whitespace-nowrap">
                    ${isCompliant 
                        ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800">✅ ผ่านเกณฑ์</span>' 
                        : '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-800">⚠️ เกิน 40%</span>'}
                </td>
                <td class="p-3 text-center whitespace-nowrap">
                    <div class="inline-flex items-center gap-1">
                        <button onclick="openDishEditor('${dish.id}')" class="px-2.5 py-1 text-xs font-semibold rounded-lg bg-blue-50 text-blue-600 border border-blue-200 hover:bg-blue-100 transition-all">
                            ✏️ ปรับสเปก
                        </button>
                        <button type="button" onclick="if(window.PortionBalancer) PortionBalancer.quickBalanceDish('${dish.id}')" title="คำนวณปรับสัดส่วนวัตถุดิบหลักให้ตรงเป้ากำไร" class="px-2 py-1 text-xs font-bold rounded-lg bg-violet-50 text-violet-700 border border-violet-200 hover:bg-violet-100 transition-all">
                            ⚖️
                        </button>
                    </div>
                </td>
            </tr>
        `;
    });

    html += `
                </tbody>
            </table>
        </div>
    `;

    container.innerHTML = html;
}

// -------------------------------------------------------------------------
// INTERACTIVE RECIPE & COST CUSTOMIZATION MODAL (GLOBAL PRICE SYNC & REAL-TIME)
// -------------------------------------------------------------------------

// Helper to render Raw Materials in dropdown grouped by category
function renderRawMaterialOptions() {
    if (!appData || !appData.raw_materials) return '';
    const rms = Object.values(appData.raw_materials);
    const groups = {};
    rms.forEach(rm => {
        if (!groups[rm.category]) groups[rm.category] = [];
        groups[rm.category].push(rm);
    });

    let html = '';
    Object.entries(groups).forEach(([cat, list]) => {
        html += `<optgroup label="${cat}">`;
        list.forEach(rm => {
            const price = rm.use_custom && rm.custom_price_display !== undefined ? rm.custom_price_display : rm.display_price;
            html += `<option value="${rm.id}">${rm.name} (${price} บ./${rm.display_unit})</option>`;
        });
        html += `</optgroup>`;
    });
    return html;
}

// Recalculate preview in memory for currentEditingDish
function calculateModalPreview() {
    if (!currentEditingDish) return;
    let psCost = 0;
    currentEditingDish.items.forEach(item => {
        if (item.disabled) {
            item.item_cost = 0;
            item.cost_pct_of_sales = 0;
            return;
        }
        const rm = appData.raw_materials[item.rm_id];
        let effectivePrice = 0;
        if (currentEditingRawMaterials[item.rm_id]) {
            effectivePrice = currentEditingRawMaterials[item.rm_id].effectivePrice;
        } else if (rm) {
            effectivePrice = (rm.use_custom && rm.custom_price !== undefined) 
                ? rm.custom_price 
                : (rm.market_price || 0);
        }
        const itemCost = Math.round(effectivePrice * (item.portion || 0) * 100) / 100;
        item.unit_cost = effectivePrice;
        item.item_cost = itemCost;
        item.cost_pct_of_sales = Math.round((itemCost / (currentEditingDish.price || 1)) * 1000) / 10;
        psCost += itemCost;
    });

    currentEditingDish.primary_secondary_cost = Math.round(psCost * 100) / 100;
    currentEditingDish.minor_seasoning_cost = Math.round(currentEditingDish.price * 0.025 * 100) / 100;
    currentEditingDish.total_cost = Math.round((currentEditingDish.primary_secondary_cost + currentEditingDish.minor_seasoning_cost) * 100) / 100;
    currentEditingDish.ps_cost_pct = Math.round((currentEditingDish.primary_secondary_cost / (currentEditingDish.price || 1)) * 1000) / 10;
    currentEditingDish.total_cost_pct = Math.round((currentEditingDish.total_cost / (currentEditingDish.price || 1)) * 1000) / 10;
    currentEditingDish.gross_profit = Math.round((currentEditingDish.price - currentEditingDish.total_cost) * 100) / 100;
    currentEditingDish.gross_margin_pct = Math.round((currentEditingDish.gross_profit / (currentEditingDish.price || 1)) * 1000) / 10;
    currentEditingDish.is_target_compliant = (currentEditingDish.total_cost_pct <= 40.0 && currentEditingDish.gross_margin_pct >= 60.0);

    // Delivery Preview
    const markup = currentEditingDish.delivery_markup_pct || deliveryMarkupPct || 30;
    currentEditingDish.delivery_price = Math.round(currentEditingDish.price * (1 + markup / 100));
    const deliveryPlatformGP = 0.30;
    currentEditingDish.delivery_net_revenue = Math.round(currentEditingDish.delivery_price * (1 - deliveryPlatformGP) * 100) / 100;
    currentEditingDish.delivery_gross_profit = Math.round((currentEditingDish.delivery_net_revenue - currentEditingDish.total_cost) * 100) / 100;
    currentEditingDish.delivery_gross_margin_pct = Math.round((currentEditingDish.delivery_gross_profit / (currentEditingDish.delivery_net_revenue || 1)) * 1000) / 10;
}

// Update the top KPI summary banner in the modal
function updateModalKPIBanner() {
    if (!currentEditingDish) return;

    const psCostEl = document.getElementById('modal-ps-cost');
    if (psCostEl) psCostEl.textContent = `${currentEditingDish.primary_secondary_cost}.-`;
    const psPctEl = document.getElementById('modal-ps-cost-pct');
    if (psPctEl) psPctEl.textContent = `(${currentEditingDish.ps_cost_pct}%)`;

    const totalCostEl = document.getElementById('modal-total-cost');
    if (totalCostEl) totalCostEl.textContent = `${currentEditingDish.total_cost}.-`;
    const totalPctEl = document.getElementById('modal-total-cost-pct');
    if (totalPctEl) {
        totalPctEl.textContent = `(${currentEditingDish.total_cost_pct}%)`;
        totalPctEl.className = `text-[10px] font-bold block ${currentEditingDish.total_cost_pct <= 40 ? 'text-emerald-600' : 'text-rose-600'}`;
    }

    const gpEl = document.getElementById('modal-gross-profit');
    if (gpEl) gpEl.textContent = `${currentEditingDish.gross_profit}.-`;
    const gmEl = document.getElementById('modal-gross-margin');
    if (gmEl) gmEl.textContent = `(${currentEditingDish.gross_margin_pct}%)`;

    const delPriceEl = document.getElementById('modal-delivery-price');
    if (delPriceEl) delPriceEl.textContent = `${currentEditingDish.delivery_price}.-`;
    const delGpEl = document.getElementById('modal-delivery-gp');
    if (delGpEl) delGpEl.textContent = `GP สุทธิ ${currentEditingDish.delivery_gross_profit}.-`;

    const badgeEl = document.getElementById('modal-compliance-badge');
    if (badgeEl) {
        badgeEl.textContent = currentEditingDish.is_target_compliant ? '✅ ผ่านเกณฑ์ (≤ 40%)' : '⚠️ เกินเกณฑ์เป้าหมาย (> 40%)';
        badgeEl.className = `px-2.5 py-0.5 rounded-full text-xs font-black ${currentEditingDish.is_target_compliant ? 'bg-emerald-600 text-white shadow-xs' : 'bg-rose-600 text-white shadow-xs'}`;
    }

    const bannerEl = document.getElementById('modal-kpi-banner');
    if (bannerEl) {
        bannerEl.className = `p-3.5 rounded-2xl border transition-all ${currentEditingDish.is_target_compliant ? 'bg-emerald-50/70 border-emerald-300' : 'bg-rose-50/70 border-rose-300'}`;
    }
}

// Update single row cost display without replacing input DOM (preserves keyboard focus)
function updateRowCostDisplay(idx) {
    const rowEl = document.querySelector(`.dish-modal-item-row[data-item-idx="${idx}"]`);
    if (!rowEl || !currentEditingDish || !currentEditingDish.items[idx]) return;
    const item = currentEditingDish.items[idx];
    const costEl = rowEl.querySelector('.modal-row-cost-val');
    if (costEl) costEl.textContent = item.disabled ? '0.00 บาท' : `${(item.item_cost || 0).toFixed(2)} บาท`;
    const pctEl = rowEl.querySelector('.modal-row-pct-val');
    if (pctEl) pctEl.textContent = item.disabled ? '0.0% ของราคาขายหน้าร้าน' : `${item.cost_pct_of_sales}% ของราคาขายหน้าร้าน`;
}

// Render HTML for the modal items list
function renderModalItemsListHtml() {
    if (!currentEditingDish || !currentEditingDish.items || currentEditingDish.items.length === 0) {
        return `<div class="p-6 text-center text-slate-400 bg-slate-50 rounded-xl border border-dashed border-slate-200 text-xs">ยังไม่มีวัตถุดิบในเมนูนี้ คลิก "➕ เพิ่มวัตถุดิบ" เพื่อเพิ่ม</div>`;
    }

    return currentEditingDish.items.map((item, idx) => {
        const rm = appData.raw_materials[item.rm_id];
        const isCustomPriceEdited = currentEditingRawMaterials[item.rm_id] !== undefined;
        const currentDisplayPrice = isCustomPriceEdited 
            ? currentEditingRawMaterials[item.rm_id].display_price 
            : (rm ? (rm.use_custom && rm.custom_price_display !== undefined ? rm.custom_price_display : rm.display_price) : 0);
        const displayUnit = rm ? rm.display_unit : (item.unit === 'g' ? 'กก.' : item.unit === 'ml' ? 'ลิตร' : item.unit);
        const usageCount = getRawMaterialUsageCount(item.rm_id);
        const isDisabled = item.disabled === true;

        const actionIcon = item.action === 'ชั่งน้ำหนัก' ? '⚖️' : item.action === 'นับชิ้น' ? '🔢' : '🧪';

        return `
            <div class="dish-modal-item-row p-3 rounded-2xl border transition-all ${
                isDisabled 
                    ? 'bg-slate-100/80 border-slate-200 opacity-60' 
                    : 'bg-white border-slate-200 shadow-2xs hover:border-blue-300'
            }" data-item-idx="${idx}">
                <!-- Row Top Bar: Checkbox + Name + Type Toggle + Action + Trash -->
                <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
                    <div class="flex items-center gap-2 min-w-0">
                        <label class="cursor-pointer inline-flex items-center" title="${isDisabled ? 'คลิกเพื่อเปิดใช้งานวัตถุดิบนี้' : 'คลิกเพื่อปิดใช้งาน (ตัดออกจากต้นทุน)'}">
                            <input type="checkbox" ${!isDisabled ? 'checked' : ''} 
                                onchange="toggleModalItem(${idx}, this.checked)" 
                                class="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300 cursor-pointer" />
                        </label>
                        <span class="text-xs sm:text-sm font-black text-slate-800 truncate ${isDisabled ? 'line-through text-slate-400' : ''}">
                            ${item.rm_name}
                        </span>
                        ${isDisabled ? '<span class="text-[10px] font-bold px-1.5 py-0.2 rounded bg-slate-200 text-slate-600">ปิดใช้งาน</span>' : ''}
                    </div>

                    <div class="flex items-center gap-1.5 shrink-0">
                        <!-- Switch Primary / Secondary -->
                        <button type="button" onclick="toggleModalItemType(${idx})" 
                            class="text-[10px] font-black px-2 py-0.5 rounded-full border transition-all ${
                                item.type === 'primary' 
                                    ? 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100' 
                                    : 'bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200'
                            }" title="คลิกเพื่อสลับระหว่างวัตถุดิบหลัก / วัตถุดิบรอง">
                            ${item.type === 'primary' ? '⭐ วัตถุดิบหลัก' : '⚪ วัตถุดิบรอง'}
                        </button>

                        <!-- Action Badge -->
                        <span class="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-50 text-slate-500 border border-slate-200">
                            ${actionIcon} ${item.action}
                        </span>

                        <!-- Delete Button -->
                        <button type="button" onclick="removeModalItem(${idx})" 
                            class="w-6 h-6 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 flex items-center justify-center text-xs transition-colors" 
                            title="ลบวัตถุดิบนี้ออกจากเมนู">
                            🗑️
                        </button>
                    </div>
                </div>

                <!-- Row Controls Grid: Inline Portion Edit & Inline RM Purchase Price Edit -->
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2">
                    <!-- Column 1: Portion in dish -->
                    <div class="bg-slate-50/80 p-2 rounded-xl border border-slate-100">
                        <div class="flex items-center justify-between text-[11px] font-semibold text-slate-600 mb-1">
                            <span>ปริมาณที่ใช้ในจาน:</span>
                            <span class="text-blue-700 font-bold">${item.action}</span>
                        </div>
                        <div class="flex items-center gap-1.5">
                            <input type="number" step="any" min="0" value="${item.portion}" data-portion-input="${idx}"
                                oninput="onModalPortionChange(${idx}, this.value)" 
                                ${isDisabled ? 'disabled' : ''}
                                class="w-full text-xs font-black p-1.5 border border-slate-300 rounded-lg bg-white focus:ring-1 focus:ring-blue-500 focus:outline-none" />
                            <span class="text-xs font-bold text-slate-600 shrink-0 w-8">${item.unit}</span>
                        </div>
                        ${getPieceRm(item) ? `
                            <div class="mt-1.5 flex items-center gap-1.5 text-[11px] text-slate-600">
                                <span class="modal-piece-hint font-bold text-blue-800" data-piece-hint="${idx}">≈ ${formatPieces(item.portion, getPieceRm(item))} ${getPieceRm(item).piece_unit || 'ตัว'}</span>
                                <span class="text-slate-400">(${getPieceRm(item).piece_weight} g/${getPieceRm(item).piece_unit || 'ตัว'})</span>
                                <span class="ml-auto">ใส่เป็น${getPieceRm(item).piece_unit || 'ตัว'}:</span>
                                <input type="number" step="any" min="0" placeholder="จำนวน" ${isDisabled ? 'disabled' : ''}
                                    oninput="onModalPieceInput(${idx}, this.value)"
                                    class="w-16 text-center text-xs font-bold p-1 border border-slate-300 rounded-lg bg-white" />
                            </div>
                        ` : ''}
                    </div>

                    <!-- Column 2: Purchase Price per Unit (Global Sync) -->
                    <div class="bg-slate-50/80 p-2 rounded-xl border border-slate-100">
                        <div class="flex items-center justify-between text-[11px] font-semibold text-slate-600 mb-1">
                            <span>ราคาซื้อหน้าร้าน:</span>
                            <span class="text-[10px] font-bold text-blue-700 bg-blue-100/70 px-1 py-0.2 rounded" title="ราคาซื้อนี้จะเชื่อมโยงและคำนวณใหม่กับทุกเมนูที่ใช้วัตถุดิบนี้">
                                💡 ซิงค์ ${usageCount} เมนู
                            </span>
                        </div>
                        <div class="flex items-center gap-1.5">
                            <input type="number" step="any" min="0" value="${currentDisplayPrice}" 
                                oninput="onModalRmPriceChange('${item.rm_id}', this.value)" 
                                class="w-full text-xs font-black p-1.5 border border-slate-300 rounded-lg bg-white focus:ring-1 focus:ring-blue-500 focus:outline-none" />
                            <span class="text-xs font-bold text-slate-600 shrink-0">บ./${displayUnit}</span>
                        </div>
                    </div>
                </div>

                <!-- Row Bottom: Real-Time Calculated Cost & % of Dine-in Sales! -->
                <div class="mt-2 p-2 rounded-xl bg-blue-50/50 border border-blue-100 flex flex-wrap items-center justify-between gap-1 text-xs">
                    <div class="flex items-center gap-2">
                        <span class="text-[11px] font-semibold text-slate-600">ต้นทุนต่อจาน:</span>
                        <strong class="modal-row-cost-val text-xs sm:text-sm font-black text-blue-800">
                            ${isDisabled ? '0.00 บาท' : ((item.item_cost || 0).toFixed(2) + ' บาท')}
                        </strong>
                    </div>

                    <div class="flex items-center gap-1">
                        <span class="text-[10px] text-slate-500">คิดเป็น</span>
                        <span class="modal-row-pct-val text-[11px] font-black px-2 py-0.5 rounded-md ${
                            isDisabled ? 'bg-slate-200 text-slate-600' : 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                        }">
                            ${isDisabled ? '0.0% ของราคาขายหน้าร้าน' : ((item.cost_pct_of_sales || 0) + '% ของราคาขายหน้าร้าน')}
                        </span>
                    </div>
                </div>

                <!-- Prep Note Input -->
                <div class="mt-2">
                    <input type="text" placeholder="📝 บันทึกคำแนะนำเตรียมวัตถุดิบ (เช่น ลอกเปลือก, หั่นเต๋า, ต้มน้ำสต็อก)" 
                        value="${item.note || ''}" 
                        oninput="onModalNoteChange(${idx}, this.value)" 
                        class="w-full text-[11px] p-1.5 border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:ring-1 focus:ring-blue-500 focus:outline-none placeholder:text-slate-400" />
                </div>
            </div>
        `;
    }).join('');
}

// Open Recipe & Cost Customization Modal
window.openDishEditor = function(dishId) {
    const dish = appData.dishes.find(d => d.id === dishId);
    if (!dish) return;

    // Deep copy dish for editing
    currentEditingDish = JSON.parse(JSON.stringify(dish));
    currentEditingDish.items = currentEditingDish.items || [];
    currentEditingDish.items.forEach(it => {
        if (it.disabled === undefined) it.disabled = false;
    });
    currentEditingRawMaterials = {}; // reset pending rm price changes

    calculateModalPreview();

    const catObj = appData.categories.find(c => c.id === currentEditingDish.category);
    const catName = catObj ? catObj.name.split('(')[0] : '';

    const modalHtml = `
        <div id="dish-modal" class="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-xs p-0 sm:p-4">
            <div class="bg-white rounded-t-3xl sm:rounded-2xl max-w-2xl w-full max-h-[94vh] flex flex-col shadow-2xl animate-in slide-in-from-bottom duration-200">
                <!-- Modal Header -->
                <div class="p-4 sm:p-5 border-b border-slate-200 flex justify-between items-center shrink-0 bg-slate-50/80 rounded-t-2xl">
                    <div class="min-w-0 pr-2">
                        <div class="flex items-center gap-2">
                            <span class="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-100 text-blue-800 uppercase tracking-wider">
                                ${catName} | รูปที่ ${currentEditingDish.image_ref}
                            </span>
                            <span class="text-[10px] font-bold px-2 py-0.5 rounded bg-amber-100 text-amber-800">
                                ⚡ แก้ไขสดซิงค์ทั่วระบบ
                            </span>
                        </div>
                        <h3 class="text-base sm:text-lg font-black text-slate-800 truncate mt-1">
                            ปรับแต่งสูตร & ต้นทุน: ${currentEditingDish.name}
                        </h3>
                    </div>
                    <button onclick="closeDishEditor()" class="w-8 h-8 rounded-full bg-slate-200/80 hover:bg-slate-300 flex items-center justify-center text-slate-600 text-lg font-bold transition-all shrink-0">&times;</button>
                </div>

                <!-- Modal Body (Scrollable) -->
                <div class="p-4 sm:p-5 overflow-y-auto space-y-4 flex-1">
                    <!-- Live Cost & Margin KPI Summary Card -->
                    <div id="modal-kpi-banner" class="p-3.5 rounded-2xl border transition-all ${currentEditingDish.is_target_compliant ? 'bg-emerald-50/70 border-emerald-300' : 'bg-rose-50/70 border-rose-300'}">
                        <div class="flex items-center justify-between gap-2 border-b border-slate-200/60 pb-2 mb-2">
                            <div class="flex items-center gap-1.5">
                                <span class="text-sm font-black text-slate-800">📊 ผลคำนวณต้นทุนเรียลไทม์ (Live Margin)</span>
                            </div>
                            <span id="modal-compliance-badge" class="px-2.5 py-0.5 rounded-full text-xs font-black ${currentEditingDish.is_target_compliant ? 'bg-emerald-600 text-white shadow-xs' : 'bg-rose-600 text-white shadow-xs'}">
                                ${currentEditingDish.is_target_compliant ? '✅ ผ่านเกณฑ์ (≤ 40%)' : '⚠️ เกินเกณฑ์เป้าหมาย (> 40%)'}
                            </span>
                        </div>

                        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
                            <div class="p-2 rounded-xl bg-white border border-slate-200/80 shadow-2xs">
                                <span class="text-slate-500 block text-[10px] font-medium">ต้นทุนหลัก-รอง</span>
                                <strong id="modal-ps-cost" class="text-xs sm:text-sm font-black text-blue-700">${currentEditingDish.primary_secondary_cost}.-</strong>
                                <span id="modal-ps-cost-pct" class="text-[10px] text-slate-400 block">(${currentEditingDish.ps_cost_pct}%)</span>
                            </div>
                            <div class="p-2 rounded-xl bg-white border border-slate-200/80 shadow-2xs">
                                <span class="text-slate-500 block text-[10px] font-medium">ต้นทุนรวม (+2.5%)</span>
                                <strong id="modal-total-cost" class="text-xs sm:text-sm font-black text-slate-800">${currentEditingDish.total_cost}.-</strong>
                                <span id="modal-total-cost-pct" class="text-[10px] font-bold block ${currentEditingDish.total_cost_pct <= 40 ? 'text-emerald-600' : 'text-rose-600'}">(${currentEditingDish.total_cost_pct}%)</span>
                            </div>
                            <div class="p-2 rounded-xl bg-white border border-slate-200/80 shadow-2xs">
                                <span class="text-slate-500 block text-[10px] font-medium">กำไรขั้นต้น (GP)</span>
                                <strong id="modal-gross-profit" class="text-xs sm:text-sm font-black text-emerald-700">${currentEditingDish.gross_profit}.-</strong>
                                <span id="modal-gross-margin" class="text-[10px] text-emerald-600 font-bold block">(${currentEditingDish.gross_margin_pct}%)</span>
                            </div>
                            <div class="p-2 rounded-xl bg-white border border-slate-200/80 shadow-2xs">
                                <span class="text-slate-500 block text-[10px] font-medium">ราคา Grab/LM (+${deliveryMarkupPct}%)</span>
                                <strong id="modal-delivery-price" class="text-xs sm:text-sm font-black text-teal-800">${currentEditingDish.delivery_price}.-</strong>
                                <span id="modal-delivery-gp" class="text-[10px] text-teal-600 font-semibold block">GP สุทธิ ${currentEditingDish.delivery_gross_profit}.-</span>
                            </div>
                        </div>
                    </div>

                    <!-- Selling Price Setting -->
                    <div class="bg-slate-50 p-3.5 rounded-2xl border border-slate-200">
                        <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
                            <div>
                                <label for="modal-dish-price" class="text-xs font-black text-slate-800 flex items-center gap-1">
                                    💵 ราคาขายหน้าร้านปกติ (บาท)
                                    <span class="text-[10px] font-normal text-slate-500">(ใช้เป็นฐานคำนวณ % ต้นทุนของวัตถุดิบแต่ละตัว)</span>
                                </label>
                            </div>
                            <div class="flex items-center gap-2 w-full sm:w-auto">
                                <input type="number" id="modal-dish-price" value="${currentEditingDish.price}" min="1" step="1" 
                                    oninput="onModalPriceChange(this.value)" 
                                    class="w-full sm:w-36 text-base font-black text-right p-2 border border-slate-300 rounded-xl bg-white focus:ring-2 focus:ring-blue-500 focus:outline-none" />
                                <span class="text-xs font-bold text-slate-700">บาท</span>
                            </div>
                        </div>
                    </div>

                    <!-- Ingredients List Header & Helper -->
                    <div>
                        <div class="flex items-center justify-between gap-2 mb-1.5">
                            <div>
                                <h4 class="text-xs font-black text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                                    🥬 วัตถุดิบในสูตร (Main & Secondary Ingredients)
                                </h4>
                                <p class="text-[11px] text-slate-500">
                                    เปิด/ปิดรายการ • แก้ไขปริมาณ/ราคาซื้อ • ดู % ต้นทุนเทียบราคาขายหน้าร้านได้ทันที
                                </p>
                            </div>
                            <button type="button" onclick="showAddIngredientDropdown()" class="px-2.5 py-1 text-xs font-bold rounded-lg bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 transition-all shrink-0">
                                ➕ เพิ่มวัตถุดิบ
                            </button>
                        </div>

                        <!-- Add Ingredient Dropdown / Card -->
                        <div id="modal-add-box" class="hidden mb-3 p-3 bg-blue-50/70 border border-blue-200 rounded-2xl space-y-2.5 transition-all">
                            <div class="flex items-center justify-between">
                                <span class="text-xs font-bold text-blue-900">➕ เลือกวัตถุดิบที่จะเพิ่มเข้าสู่สูตรเมนูนี้:</span>
                                <button type="button" onclick="hideAddIngredientDropdown()" class="text-xs font-bold text-slate-500 hover:text-slate-800">&times; ปิด</button>
                            </div>
                            <div class="flex flex-col sm:flex-row gap-2">
                                <select id="modal-select-existing-rm" class="flex-1 text-xs p-2 rounded-xl border border-blue-300 bg-white font-semibold focus:outline-none focus:ring-2 focus:ring-blue-500">
                                    <option value="">-- เลือกวัตถุดิบจากคลัง (${Object.keys(appData.raw_materials).length} รายการ) --</option>
                                    ${renderRawMaterialOptions()}
                                </select>
                                <button type="button" onclick="addSelectedExistingRm()" class="px-3 py-2 text-xs font-bold rounded-xl bg-blue-600 text-white hover:bg-blue-700 shadow-xs shrink-0">
                                    เพิ่มลงสูตร
                                </button>
                            </div>
                            <div class="text-center pt-1 border-t border-blue-200/60">
                                <button type="button" onclick="toggleCustomRmSubForm()" class="text-xs font-bold text-blue-700 hover:text-blue-900 underline">
                                    ✨ หรือคลิกที่นี่ เพื่อสร้างวัตถุดิบใหม่นอกคลัง
                                </button>
                            </div>
                            <!-- Custom RM Creation Sub-form -->
                            <div id="modal-custom-rm-form" class="hidden pt-2 border-t border-blue-200 space-y-2">
                                <span class="text-[11px] font-bold text-slate-700 block">สร้างวัตถุดิบใหม่เข้าระบบ:</span>
                                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                                    <input type="text" id="new-rm-name" placeholder="ชื่อวัตถุดิบ (เช่น ปลาหมึกสายสด)" class="p-2 border border-slate-300 rounded-lg bg-white" />
                                    <select id="new-rm-category" class="p-2 border border-slate-300 rounded-lg bg-white">
                                        <option value="อาหารทะเลสด">อาหารทะเลสด</option>
                                        <option value="เนื้อสัตว์และไข่">เนื้อสัตว์และไข่</option>
                                        <option value="ผักสดและสมุนไพร">ผักสดและสมุนไพร</option>
                                        <option value="เครื่องปรุงและซอส">เครื่องปรุงและซอส</option>
                                        <option value="ของแห้งและอื่นๆ">ของแห้งและอื่นๆ</option>
                                    </select>
                                    <div class="flex items-center gap-1">
                                        <input type="number" id="new-rm-price" placeholder="ราคาซื้อ (บ.)" class="w-full p-2 border border-slate-300 rounded-lg bg-white" />
                                        <select id="new-rm-unit" class="p-2 border border-slate-300 rounded-lg bg-white">
                                            <option value="g">บ./กก. (ชั่งกรัม)</option>
                                            <option value="ml">บ./ลิตร (ตวงมล.)</option>
                                            <option value="ฟอง">บ./ฟอง (นับชิ้น)</option>
                                            <option value="ตัว">บ./ตัว (นับชิ้น)</option>
                                            <option value="ชิ้น">บ./ชิ้น (นับชิ้น)</option>
                                        </select>
                                    </div>
                                    <div class="flex items-center gap-1">
                                        <input type="number" id="new-rm-portion" placeholder="ปริมาณที่ใส่ในจานนี้" class="w-full p-2 border border-slate-300 rounded-lg bg-white" />
                                        <select id="new-rm-type" class="p-2 border border-slate-300 rounded-lg bg-white">
                                            <option value="primary">วัตถุดิบหลัก</option>
                                            <option value="secondary" selected>วัตถุดิบรอง</option>
                                        </select>
                                    </div>
                                </div>
                                <button type="button" onclick="submitCreateCustomRm()" class="w-full py-1.5 text-xs font-bold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 shadow-xs">
                                    💾 สร้างวัตถุดิบและใส่ในเมนูนี้
                                </button>
                            </div>
                        </div>

                        <!-- Items Container -->
                        <div id="modal-items-list" class="space-y-2.5">
                            ${renderModalItemsListHtml()}
                        </div>
                    </div>
                </div>

                <!-- Modal Footer -->
                <div class="p-4 sm:p-5 border-t border-slate-200 flex flex-col sm:flex-row gap-2 shrink-0 bg-slate-50/80 rounded-b-2xl">
                    <button type="button" onclick="closeDishEditor()" class="w-full sm:w-auto px-5 py-2.5 text-xs font-bold rounded-xl bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 transition-all">
                        ยกเลิก
                    </button>
                    <button type="button" onclick="const _did='${currentEditingDish.id}'; closeDishEditor(); if(window.PortionBalancer) PortionBalancer.quickBalanceDish(_did);" class="w-full sm:w-auto px-4 py-2.5 text-xs font-bold rounded-xl bg-violet-50 border border-violet-300 text-violet-800 hover:bg-violet-100 transition-all">
                        ⚖️ ปรับสัดส่วนให้ตรงเป้า
                    </button>
                    <button type="button" onclick="saveDishEditor('${currentEditingDish.id}')" class="flex-1 py-2.5 text-xs font-bold rounded-xl bg-blue-600 hover:bg-blue-700 text-white shadow-md flex items-center justify-center gap-2 transition-all">
                        💾 บันทึก & อัปเดตซิงค์ทั่วระบบ (Global Sync)
                    </button>
                </div>
            </div>
        </div>
    `;

    const existing = document.getElementById('dish-modal');
    if (existing) existing.remove();
    document.body.insertAdjacentHTML('beforeend', modalHtml);
};

// Close modal editor
window.closeDishEditor = function() {
    const modal = document.getElementById('dish-modal');
    if (modal) modal.remove();
    currentEditingDish = null;
    currentEditingRawMaterials = {};
};

// Toggle enable/disable raw material in dish
window.toggleModalItem = function(idx, checked) {
    if (!currentEditingDish || !currentEditingDish.items[idx]) return;
    currentEditingDish.items[idx].disabled = !checked;
    calculateModalPreview();
    updateModalKPIBanner();
    const list = document.getElementById('modal-items-list');
    if (list) list.innerHTML = renderModalItemsListHtml();
};

// Toggle Primary / Secondary ingredient type
window.toggleModalItemType = function(idx) {
    if (!currentEditingDish || !currentEditingDish.items[idx]) return;
    const current = currentEditingDish.items[idx].type;
    currentEditingDish.items[idx].type = current === 'primary' ? 'secondary' : 'primary';
    const list = document.getElementById('modal-items-list');
    if (list) list.innerHTML = renderModalItemsListHtml();
};

// Handle Portion changes inline
window.onModalPortionChange = function(idx, val) {
    if (!currentEditingDish || !currentEditingDish.items[idx]) return;
    const p = parseFloat(val);
    currentEditingDish.items[idx].portion = isNaN(p) ? 0 : p;
    const pr = getPieceRm(currentEditingDish.items[idx]);
    const hint = document.querySelector(`[data-piece-hint="${idx}"]`);
    if (pr && hint) hint.textContent = `≈ ${formatPieces(currentEditingDish.items[idx].portion, pr)} ${pr.piece_unit || 'ตัว'}`;
    calculateModalPreview();
    updateModalKPIBanner();
    updateRowCostDisplay(idx);
};

// Enter portion as piece count -> converts to grams using current piece weight
window.onModalPieceInput = function(idx, val) {
    if (!currentEditingDish || !currentEditingDish.items[idx]) return;
    const n = parseFloat(val);
    const pr = getPieceRm(currentEditingDish.items[idx]);
    if (!pr || isNaN(n) || n < 0) return;
    const grams = Math.round(n * pr.piece_weight);
    const input = document.querySelector(`[data-portion-input="${idx}"]`);
    if (input) input.value = grams;
    onModalPortionChange(idx, grams);
};

// Handle Raw Material Purchase Price changes inline (Global Sync Cascade)
window.onModalRmPriceChange = function(rmId, val) {
    const num = parseFloat(val);
    if (isNaN(num) || num < 0) return;
    const rm = appData.raw_materials[rmId];
    if (!rm) return;

    let effectivePrice = num;
    if (rm.unit === 'g' || rm.unit === 'ml') {
        effectivePrice = Math.round((num / 1000) * 10000) / 10000;
    }

    currentEditingRawMaterials[rmId] = {
        display_price: num,
        effectivePrice: effectivePrice
    };

    calculateModalPreview();
    updateModalKPIBanner();
    currentEditingDish.items.forEach((it, idx) => {
        if (it.rm_id === rmId) {
            updateRowCostDisplay(idx);
        }
    });
};

// Handle Dish Selling Price changes
window.onModalPriceChange = function(val) {
    if (!currentEditingDish) return;
    const p = parseFloat(val);
    if (!isNaN(p) && p > 0) {
        currentEditingDish.price = p;
        calculateModalPreview();
        updateModalKPIBanner();
        currentEditingDish.items.forEach((it, idx) => {
            updateRowCostDisplay(idx);
        });
    }
};

// Handle Dish Item Prep Note changes
window.onModalNoteChange = function(idx, val) {
    if (!currentEditingDish || !currentEditingDish.items[idx]) return;
    currentEditingDish.items[idx].note = val;
};

// Remove raw material from dish
window.removeModalItem = function(idx) {
    if (!currentEditingDish || !currentEditingDish.items[idx]) return;
    const item = currentEditingDish.items[idx];
    if (confirm(`คุณต้องการลบ "${item.rm_name}" ออกจากสูตรอาหารนี้ใช่หรือไม่?`)) {
        currentEditingDish.items.splice(idx, 1);
        calculateModalPreview();
        updateModalKPIBanner();
        const list = document.getElementById('modal-items-list');
        if (list) list.innerHTML = renderModalItemsListHtml();
    }
};

// Add Ingredient Dropdown Controls
window.showAddIngredientDropdown = function() {
    const box = document.getElementById('modal-add-box');
    if (box) box.classList.remove('hidden');
};

window.hideAddIngredientDropdown = function() {
    const box = document.getElementById('modal-add-box');
    if (box) box.classList.add('hidden');
};

window.toggleCustomRmSubForm = function() {
    const form = document.getElementById('modal-custom-rm-form');
    if (form) form.classList.toggle('hidden');
};

// Add existing raw material from catalog
window.addSelectedExistingRm = function() {
    const select = document.getElementById('modal-select-existing-rm');
    if (!select || !select.value) {
        alert('กรุณาเลือกวัตถุดิบจากรายการ');
        return;
    }
    const rmId = select.value;
    const rm = appData.raw_materials[rmId];
    if (!rm) return;

    const action = (rm.unit === 'g') ? 'ชั่งน้ำหนัก' : (rm.unit === 'ml') ? 'ตวงปริมาตร' : 'นับชิ้น';
    const defaultPortion = (rm.unit === 'g') ? 100 : (rm.unit === 'ml') ? 50 : 1;

    currentEditingDish.items.push({
        rm_id: rm.id,
        rm_name: rm.name,
        type: 'secondary',
        action: action,
        portion: defaultPortion,
        unit: rm.unit,
        disabled: false,
        note: ''
    });

    calculateModalPreview();
    updateModalKPIBanner();
    const list = document.getElementById('modal-items-list');
    if (list) list.innerHTML = renderModalItemsListHtml();
    hideAddIngredientDropdown();
    showToast(`เพิ่ม "${rm.name}" ในสูตรแล้ว`);
};

// Create new custom raw material on the fly
window.submitCreateCustomRm = function() {
    const nameInput = document.getElementById('new-rm-name');
    const catInput = document.getElementById('new-rm-category');
    const priceInput = document.getElementById('new-rm-price');
    const unitSelect = document.getElementById('new-rm-unit');
    const portionInput = document.getElementById('new-rm-portion');
    const typeSelect = document.getElementById('new-rm-type');

    if (!nameInput || !nameInput.value.trim()) {
        alert('กรุณากรอกชื่อวัตถุดิบ');
        return;
    }
    const name = nameInput.value.trim();
    const cat = catInput ? catInput.value : 'อาหารทะเลสด';
    const displayPrice = parseFloat(priceInput ? priceInput.value : '0') || 0;
    const unit = unitSelect ? unitSelect.value : 'g';
    const portion = parseFloat(portionInput ? portionInput.value : '1') || 1;
    const type = typeSelect ? typeSelect.value : 'secondary';

    const rmId = 'RM_CUSTOM_' + Date.now();
    const action = (unit === 'g') ? 'ชั่งน้ำหนัก' : (unit === 'ml') ? 'ตวงปริมาตร' : 'นับชิ้น';
    const displayUnit = (unit === 'g') ? 'กก.' : (unit === 'ml') ? 'ลิตร' : unit;

    let marketPrice = displayPrice;
    if (unit === 'g' || unit === 'ml') {
        marketPrice = Math.round((displayPrice / 1000) * 10000) / 10000;
    }

    const newRm = {
        id: rmId,
        name: name,
        category: cat,
        unit: unit,
        display_unit: displayUnit,
        display_price: displayPrice,
        market_price: marketPrice,
        market_price_per_kg: unit === 'g' ? displayPrice : undefined,
        previous_price: displayPrice,
        change_percent: 0,
        last_updated: new Date().toISOString().split('T')[0],
        use_custom: true,
        custom_price_display: displayPrice,
        custom_price: marketPrice
    };

    appData.raw_materials[rmId] = newRm;

    currentEditingDish.items.push({
        rm_id: rmId,
        rm_name: name,
        type: type,
        action: action,
        portion: portion,
        unit: unit,
        disabled: false,
        note: ''
    });

    calculateModalPreview();
    updateModalKPIBanner();
    const list = document.getElementById('modal-items-list');
    if (list) list.innerHTML = renderModalItemsListHtml();
    hideAddIngredientDropdown();
    showToast(`สร้างวัตถุดิบใหม่ "${name}" และเพิ่มเข้าสูตรสำเร็จ!`);
};

// Save dish changes and synchronize globally across all dishes & devices
window.saveDishEditor = function(dishId) {
    if (!currentEditingDish || currentEditingDish.id !== dishId) return;

    // 1. Commit any raw material custom price changes to global master
    const updatedRmList = [];
    Object.entries(currentEditingRawMaterials).forEach(([rmId, pData]) => {
        const rm = appData.raw_materials[rmId];
        if (rm) {
            rm.use_custom = true;
            rm.price_source = 'custom';
            rm.custom_price_display = pData.display_price;
            rm.custom_price = pData.effectivePrice;
            updatedRmList.push(rm);

            // Broadcast raw material price update to all devices
            broadcastMessage({
                type: 'UPDATE_RM_PRICE',
                rmId: rm.id,
                useCustom: true,
                customVal: pData.display_price,
                effectivePrice: pData.effectivePrice
            });
        }
    });

    // 2. Commit current editing dish to master dish list
    const dishIndex = appData.dishes.findIndex(d => d.id === dishId);
    if (dishIndex !== -1) {
        currentEditingDish.is_customized = true;
        markDishUpdated(currentEditingDish);
        if (window.PortionBalancer) PortionBalancer.syncDishBaselineFromCurrent(currentEditingDish);
        appData.dishes[dishIndex] = JSON.parse(JSON.stringify(currentEditingDish));
    }

    // 3. Recalculate all dishes globally (so other dishes using same updated RM will reflect immediately!)
    recalculateAllDishes();

    // 4. Save to localStorage
    saveData(true);

    // 5. Broadcast dish update to peers
    broadcastMessage({
        type: 'UPDATE_DISH_SPEC',
        dishId: currentEditingDish.id,
        updatedDish: appData.dishes[dishIndex]
    });

    // 6. Save retained delta state in cloud 24/7 broker
    publishCloudDelta();
    // 6b. Share prices / new ingredients with the stock app catalog
    if (window.CatalogSync) {
        updatedRmList.forEach(rm => CatalogSync.pushRm(rm.id, 'price'));
        CatalogSync.pushMissing();
    }

    // 7. Close modal and render all views
    closeDishEditor();
    renderAll();

    const syncMsg = updatedRmList.length > 0 
        ? `บันทึกสูตร "${currentEditingDish.name}" พร้อมซิงค์ราคา ${updatedRmList.length} วัตถุดิบไปยังทุกเมนูที่เกี่ยวข้องแล้ว!`
        : `บันทึกสูตร "${currentEditingDish.name}" สำเร็จและซิงค์ข้อมูลเรียลไทม์แล้ว!`;
    showToast(syncMsg);
    if (updatedRmList.length > 0 && window.PortionBalancer) {
        PortionBalancer.onPricesChanged(updatedRmList.map(r => r.id));
    }
};

// -------------------------------------------------------------------------
// HOMEMADE ITEMS: sub-recipe calculator (น้ำจิ้ม / น้ำยำ / เบส / น้ำแกง ที่ร้านทำเอง)
// rm.sub_recipe = { yield: <amount in display unit e.g. ลิตร>, extra: <บาท per batch>, items: [{ rm_id, qty (in that rm's unit) }] }
// -------------------------------------------------------------------------
const HOMEMADE_RM_IDS = ['RM_SAUCE_SEAFOOD', 'RM_SAUCE_YUM', 'RM_CURRY_SOUP_BASE', 'RM_CHILI_PASTE_EGG_BASE', 'RM_CHA_OM_EGG'];

function isHomemadeRm(rm) {
    return !!rm && (HOMEMADE_RM_IDS.includes(rm.id) || rm.homemade === true || !!rm.sub_recipe);
}

function rmUnitPrice(rm) {
    return (rm.use_custom && rm.custom_price !== undefined) ? rm.custom_price : rm.market_price;
}

function subRecipeTotal(sr, selfId) {
    let total = Number(sr.extra) || 0;
    (sr.items || []).forEach(it => {
        const src = appData.raw_materials[it.rm_id];
        if (!src || src.id === selfId || src.sub_recipe) return; // one level only, no loops
        total += (rmUnitPrice(src) || 0) * (Number(it.qty) || 0);
    });
    return total;
}

function computeSubRecipes() {
    Object.values(appData.raw_materials || {}).forEach(rm => {
        const sr = rm.sub_recipe;
        if (!sr || !(Number(sr.yield) > 0)) return;
        const factor = (rm.unit === 'g' || rm.unit === 'ml') ? 1000 : 1;
        const total = subRecipeTotal(sr, rm.id);
        const perUnit = total / (Number(sr.yield) * factor);
        rm.use_custom = true;
        rm.custom_price = Math.round(perUnit * 10000) / 10000;
        rm.custom_price_display = Math.round(perUnit * factor * 100) / 100;
        rm.price_source = 'recipe';
        rm.sub_recipe_total = Math.round(total * 100) / 100;
    });
}

function matchesRawMaterialSearch(rm, query) {
    if (!query) return true;
    return (
        String(rm.name || '').toLowerCase().includes(query) ||
        String(rm.category || '').toLowerCase().includes(query) ||
        String(rm.code || '').toLowerCase().includes(query)
    );
}

window.clearGlobalSearch = function() {
    searchQuery = '';
    const searchInput = document.getElementById('search-input');
    if (searchInput) {
        searchInput.value = '';
        searchInput.focus();
    }
    renderCurrentTab();
};

function buildHomemadeSection(query = '') {
    const allHomemade = Object.values(appData.raw_materials).filter(isHomemadeRm);
    const list = query ? allHomemade.filter(rm => matchesRawMaterialSearch(rm, query)) : allHomemade;
    if (list.length === 0) return '';
    const cards = list.map(rm => {
        const price = rm.use_custom && rm.custom_price_display !== undefined ? rm.custom_price_display : rm.display_price;
        const usedIn = appData.dishes.filter(d => (d.items || []).some(it => it.rm_id === rm.id && !it.disabled)).length;
        const src = rm.sub_recipe
            ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-purple-100 text-purple-800">คำนวณจากสูตร (${(rm.sub_recipe.items || []).length} วัตถุดิบ)</span>`
            : rm.use_custom ? '<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">ใส่ราคาเอง</span>'
            : '<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">ราคาเริ่มต้น (ยังไม่ได้ตั้ง)</span>';
        return `
            <div class="bg-white rounded-xl border border-slate-200 p-3">
                <div class="font-black text-slate-900 text-sm">${rm.name}</div>
                <div class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                    <strong class="text-base text-blue-800">${price}.-</strong>/${rm.display_unit} ${src}
                    <span>• ใช้ใน ${usedIn} เมนู</span>
                </div>
                <div class="mt-2 flex flex-wrap gap-1.5">
                    <button onclick="openSubRecipeEditor('${rm.id}')" class="px-2.5 py-1.5 text-xs font-bold rounded-lg bg-purple-600 text-white">🧮 ${rm.sub_recipe ? 'แก้สูตรย่อย' : 'คำนวณจากสูตร'}</button>
                    ${rm.sub_recipe ? '' : `<span class="text-[11px] text-slate-500 self-center">หรือใส่ราคาเองในตารางด้านล่าง</span>`}
                </div>
            </div>`;
    }).join('');
    return `
        <div class="bg-purple-50/60 rounded-2xl border border-purple-200 p-4 mb-5">
            <h3 class="text-sm font-black text-purple-900">🥣 วัตถุดิบที่ร้านทำเอง (${list.length})</h3>
            <p class="text-[11px] text-purple-800 mt-0.5 mb-3">ใส่ส่วนผสมและปริมาณที่ทำได้ ระบบคำนวณต้นทุนต่อหน่วยให้ และปรับตามเมื่อราคาวัตถุดิบเปลี่ยน (ไม่ส่งเข้าระบบสต็อก)</p>
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">${cards}</div>
        </div>`;
}

let subRecipeDraft = null;

window.openSubRecipeEditor = function(rmId) {
    const rm = appData.raw_materials[rmId];
    if (!rm) return;
    const sr = rm.sub_recipe ? JSON.parse(JSON.stringify(rm.sub_recipe)) : { yield: 1, extra: 0, items: [{ rm_id: '', qty: '' }] };
    subRecipeDraft = Object.assign({ rmId }, sr);
    renderSubRecipeModal();
};

function subRecipeOptions(selected) {
    return Object.values(appData.raw_materials)
        .filter(r => !isHomemadeRm(r))
        .sort((a, b) => a.name.localeCompare(b.name, 'th'))
        .map(r => `<option value="${r.id}" ${r.id === selected ? 'selected' : ''}>${r.name} (${(r.use_custom && r.custom_price_display !== undefined ? r.custom_price_display : r.display_price)}.-/${r.display_unit})</option>`)
        .join('');
}

function renderSubRecipeModal() {
    const d = subRecipeDraft;
    if (!d) return;
    const rm = appData.raw_materials[d.rmId];
    const rows = d.items.map((it, i) => {
        const src = appData.raw_materials[it.rm_id];
        const unit = src ? src.unit : '';
        return `
            <div class="flex items-center gap-1.5">
                <select onchange="subRecipeSet(${i}, 'rm_id', this.value)" class="flex-1 min-w-0 text-xs p-1.5 border border-slate-300 rounded-lg bg-white">
                    <option value="">— เลือกวัตถุดิบ —</option>${subRecipeOptions(it.rm_id)}
                </select>
                <input type="number" step="any" min="0" value="${it.qty}" placeholder="ปริมาณ" oninput="subRecipeSet(${i}, 'qty', this.value)" class="w-20 text-center text-xs font-bold p-1.5 border border-slate-300 rounded-lg" />
                <span class="text-[11px] text-slate-600 w-8">${unit}</span>
                <span class="text-[11px] font-bold text-slate-700 w-16 text-right" data-sr-line="${i}"></span>
                <button onclick="subRecipeRemove(${i})" class="w-7 h-7 rounded-lg text-rose-600 hover:bg-rose-50">🗑️</button>
            </div>`;
    }).join('');

    let overlay = document.getElementById('subrecipe-modal');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'subrecipe-modal';
        overlay.className = 'fixed inset-0 z-[60] bg-slate-900/60 flex items-end sm:items-center justify-center p-0 sm:p-4 print:hidden';
        document.body.appendChild(overlay);
    }
    overlay.innerHTML = `
        <div class="bg-white w-full sm:max-w-2xl rounded-t-2xl sm:rounded-2xl shadow-2xl max-h-[92vh] flex flex-col">
            <div class="p-4 border-b border-slate-200">
                <h3 class="text-base font-black text-slate-900">🧮 สูตรย่อย: ${rm.name}</h3>
                <p class="text-xs text-slate-500 mt-0.5">ใส่ส่วนผสมของ 1 รอบการทำ (หน่วยตามวัตถุดิบ: g / ml / ฟอง ฯลฯ) และปริมาณที่ทำได้</p>
            </div>
            <div class="p-4 overflow-y-auto space-y-2">
                ${rows}
                <button onclick="subRecipeAdd()" class="w-full py-2 text-xs font-bold rounded-xl border border-dashed border-purple-300 text-purple-700 bg-purple-50">➕ เพิ่มส่วนผสม</button>
                <div class="grid grid-cols-2 gap-2 pt-2">
                    <label class="text-xs font-bold text-slate-700">ทำได้ทั้งหมด (${rm.display_unit})
                        <input type="number" step="any" min="0" value="${d.yield}" oninput="subRecipeSetTop('yield', this.value)" class="mt-1 w-full text-sm font-black p-2 border border-slate-300 rounded-lg" />
                    </label>
                    <label class="text-xs font-bold text-slate-700">ต้นทุนอื่นต่อรอบ (บาท) เช่น แก๊ส/เครื่องปรุงเล็กน้อย
                        <input type="number" step="any" min="0" value="${d.extra || 0}" oninput="subRecipeSetTop('extra', this.value)" class="mt-1 w-full text-sm font-black p-2 border border-slate-300 rounded-lg" />
                    </label>
                </div>
                <div class="p-3 rounded-xl bg-purple-50 border border-purple-200 text-sm" id="sr-summary"></div>
            </div>
            <div class="p-3 border-t border-slate-200 flex flex-col sm:flex-row gap-2 sm:justify-end bg-slate-50 rounded-b-2xl">
                ${rm.sub_recipe ? `<button onclick="removeSubRecipe()" class="px-3 py-2 text-xs font-bold rounded-xl bg-white border border-rose-300 text-rose-700">เลิกใช้สูตร (ใส่ราคาเอง)</button>` : ''}
                <button onclick="closeSubRecipeEditor()" class="px-3 py-2 text-xs font-bold rounded-xl bg-white border border-slate-300 text-slate-600">ยกเลิก</button>
                <button onclick="saveSubRecipe()" class="px-3 py-2 text-xs font-bold rounded-xl bg-purple-600 text-white">💾 บันทึกสูตรและใช้ราคานี้</button>
            </div>
        </div>`;
    updateSubRecipeSummary();
}

function updateSubRecipeSummary() {
    const d = subRecipeDraft;
    if (!d) return;
    const rm = appData.raw_materials[d.rmId];
    d.items.forEach((it, i) => {
        const src = appData.raw_materials[it.rm_id];
        const el = document.querySelector(`[data-sr-line="${i}"]`);
        if (el) el.textContent = src ? `${((rmUnitPrice(src) || 0) * (Number(it.qty) || 0)).toFixed(2)}.-` : '';
    });
    const total = subRecipeTotal(d, d.rmId);
    const y = Number(d.yield) || 0;
    const el = document.getElementById('sr-summary');
    if (el) el.innerHTML = y > 0
        ? `ต้นทุนรวมต่อรอบ <strong>${total.toFixed(2)}.-</strong> ÷ ${y} ${rm.display_unit} = <strong class="text-purple-800 text-base">${(total / y).toFixed(2)}.- / ${rm.display_unit}</strong>`
        : 'กรอกปริมาณที่ทำได้ เพื่อคำนวณต้นทุนต่อหน่วย';
}

window.subRecipeSet = function(i, key, val) {
    if (!subRecipeDraft || !subRecipeDraft.items[i]) return;
    subRecipeDraft.items[i][key] = key === 'qty' ? val : val;
    if (key === 'rm_id') renderSubRecipeModal(); else updateSubRecipeSummary();
};
window.subRecipeSetTop = function(key, val) {
    if (!subRecipeDraft) return;
    subRecipeDraft[key] = val;
    updateSubRecipeSummary();
};
window.subRecipeAdd = function() {
    if (!subRecipeDraft) return;
    subRecipeDraft.items.push({ rm_id: '', qty: '' });
    renderSubRecipeModal();
};
window.subRecipeRemove = function(i) {
    if (!subRecipeDraft) return;
    subRecipeDraft.items.splice(i, 1);
    if (subRecipeDraft.items.length === 0) subRecipeDraft.items.push({ rm_id: '', qty: '' });
    renderSubRecipeModal();
};
window.closeSubRecipeEditor = function() {
    subRecipeDraft = null;
    const el = document.getElementById('subrecipe-modal');
    if (el) el.remove();
};

function afterSubRecipeChange(msg) {
    recalculateAllDishes();
    saveData(true);
    publishCloudDelta();
    window.closeSubRecipeEditor();
    renderAll();
    showToast(msg);
}

window.saveSubRecipe = function() {
    const d = subRecipeDraft;
    if (!d) return;
    const items = d.items.filter(it => it.rm_id && Number(it.qty) > 0).map(it => ({ rm_id: it.rm_id, qty: Number(it.qty) }));
    if (items.length === 0) { alert('กรุณาใส่ส่วนผสมอย่างน้อย 1 รายการ'); return; }
    if (!(Number(d.yield) > 0)) { alert('กรุณากรอกปริมาณที่ทำได้'); return; }
    const rm = appData.raw_materials[d.rmId];
    rm.sub_recipe = { yield: Number(d.yield), extra: Number(d.extra) || 0, items };
    afterSubRecipeChange(`🧮 บันทึกสูตรย่อย "${rm.name}" แล้ว ต้นทุนทุกเมนูที่ใช้อัปเดตแล้ว`);
};

window.removeSubRecipe = function() {
    const d = subRecipeDraft;
    if (!d) return;
    const rm = appData.raw_materials[d.rmId];
    if (!confirm(`เลิกใช้สูตรย่อยของ "${rm.name}"? (ราคาปัจจุบันจะถูกเก็บไว้เป็นราคาตั้งเอง)`)) return;
    delete rm.sub_recipe;
    delete rm.sub_recipe_total;
    rm.price_source = 'custom';
    afterSubRecipeChange(`เลิกใช้สูตรย่อยของ "${rm.name}" แล้ว`);
};

// -------------------------------------------------------------------------
// TAB 3: Market Price Manager & 7-Day Auto Sync
// -------------------------------------------------------------------------
function renderMarketPriceManager(container) {
    if (window.MarketEngine && typeof window.MarketEngine.render === 'function') {
        window.MarketEngine.render(container);
        return;
    }
    const allRms = Object.values(appData.raw_materials);
    const q = searchQuery;
    const rms = q ? allRms.filter(rm => matchesRawMaterialSearch(rm, q)) : allRms;
    const safeQ = q.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

    let html = `
        <div class="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 md:p-5 mb-5">
            <div class="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                <div>
                    <h2 class="text-lg md:text-xl font-bold text-slate-800 flex items-center gap-2">
                        🏷️ ฐานข้อมูลราคาตลาด 7 วัน & ปรับต้นทุนหน้าร้าน (Market Prices)
                    </h2>
                    <p class="text-xs text-slate-500 mt-0.5">
                        ทีมงานสามารถแก้ไขราคาซื้อจริงตามตลาดในพื้นที่ หรือเลือกใช้ราคาตลาดอัตโนมัติได้อิสระ
                    </p>
                    ${q ? `
                        <div class="mt-2 inline-flex items-center gap-2 text-xs bg-blue-50 text-blue-800 border border-blue-200 px-2.5 py-1 rounded-lg font-semibold">
                            <span>🔍 ค้นหา "${safeQ}" พบ <strong>${rms.length}</strong> จาก ${allRms.length} รายการ</span>
                            <button type="button" onclick="clearGlobalSearch()" class="text-blue-600 hover:text-blue-900 font-bold underline">ล้าง</button>
                        </div>
                    ` : ''}
                </div>
                <div class="flex items-center gap-2 w-full sm:w-auto">
                    <button onclick="simulate7DayMarketSync()" class="w-full sm:w-auto px-4 py-2 text-xs font-bold rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white shadow-md flex items-center justify-center gap-1.5 transition-all">
                        🧾 ดูราคาจริงจากบิลซื้อ
                    </button>
                </div>
            </div>
        </div>
        ${buildHomemadeSection(q)}

        <div class="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-x-auto">
            <table class="w-full text-left text-xs text-slate-600 border-collapse">
                <thead class="bg-slate-100 text-slate-700 uppercase font-bold text-[11px] border-b border-slate-200">
                    <tr>
                        <th class="p-3">วัตถุดิบ</th>
                        <th class="p-3">หมวด</th>
                        <th class="p-3 text-right">ราคาตลาดอ้างอิง</th>
                        <th class="p-3 text-center">แนวโน้ม 7 วัน</th>
                        <th class="p-3 text-right">ราคาตั้งเอง (หน้าร้าน)</th>
                        <th class="p-3 text-center">ตัวเลือกที่ใช้</th>
                        <th class="p-3 text-right">ราคาที่ใช้คำนวณ</th>
                        <th class="p-3">ไซส์ตัว/ชิ้น (น้ำหนักต่อตัว)</th>
                    </tr>
                </thead>
                <tbody class="divide-y divide-slate-100">
    `;

    if (rms.length === 0) {
        html += `
            <tr>
                <td colspan="8" class="p-8 text-center text-slate-400">
                    <div class="text-sm font-bold text-slate-500">ไม่พบวัตถุดิบที่ตรงกับ "${safeQ}"</div>
                    <button type="button" onclick="clearGlobalSearch()" class="mt-2 px-3 py-1.5 text-xs font-bold rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300">
                        แสดงวัตถุดิบทั้งหมด (${allRms.length} รายการ)
                    </button>
                </td>
            </tr>
        `;
    }

    rms.forEach(rm => {
        const changeBadge = rm.change_percent > 0 
            ? `<span class="inline-flex items-center text-rose-600 font-bold bg-rose-50 px-2 py-0.5 rounded text-[11px]">🔺 +${rm.change_percent}%</span>`
            : rm.change_percent < 0 
                ? `<span class="inline-flex items-center text-emerald-600 font-bold bg-emerald-50 px-2 py-0.5 rounded text-[11px]">🔻 ${rm.change_percent}%</span>`
                : `<span class="text-slate-400 font-medium text-[11px]">➖ คงที่</span>`;

        const useCustom = rm.use_custom === true;
        const customVal = rm.custom_price_display !== undefined ? rm.custom_price_display : rm.display_price;
        const effectiveDisplay = useCustom ? customVal : rm.display_price;

        html += `
            <tr class="hover:bg-slate-50 transition-colors">
                <td class="p-3 font-bold text-slate-800 text-sm whitespace-nowrap">
                    ${rm.name}
                </td>
                <td class="p-3 text-slate-500 whitespace-nowrap">${rm.category}</td>
                <td class="p-3 text-right font-black text-slate-800 whitespace-nowrap">
                    ${rm.display_price}.- <span class="text-[10px] font-normal text-slate-500">/ ${rm.display_unit}</span>
                </td>
                <td class="p-3 text-center whitespace-nowrap">
                    ${changeBadge}
                </td>
                <td class="p-3 text-right whitespace-nowrap">
                    <input type="number" step="any" value="${customVal}" 
                        onchange="updateCustomPrice('${rm.id}', this.value)"
                        class="w-24 text-right p-1.5 text-xs font-bold border border-slate-300 rounded-lg focus:border-blue-500 focus:outline-none bg-slate-50" />
                </td>
                <td class="p-3 text-center whitespace-nowrap">
                    <div class="inline-flex rounded-lg border border-slate-200 p-0.5 bg-slate-100 text-[10px]">
                        <button onclick="togglePriceMode('${rm.id}', false)" class="px-2 py-1 rounded-md font-bold transition-all ${
                            !useCustom ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-800'
                        }">
                            ตลาด
                        </button>
                        <button onclick="togglePriceMode('${rm.id}', true)" class="px-2 py-1 rounded-md font-bold transition-all ${
                            useCustom ? 'bg-amber-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-800'
                        }">
                            ตั้งเอง
                        </button>
                    </div>
                    ${rm.price_source === 'bill' ? '<div class="mt-1 text-[10px] font-bold text-emerald-700">🧾 ราคาจากบิลจริง</div>' : rm.price_source === 'recipe' ? '<div class="mt-1 text-[10px] font-bold text-purple-700">🧮 คำนวณจากสูตรย่อย</div>' : ''}
                </td>
                <td class="p-3 text-right font-black text-blue-700 whitespace-nowrap">
                    ${effectiveDisplay}.- <span class="text-[10px] font-normal text-slate-500">/ ${rm.display_unit}</span>
                </td>
                <td class="p-3 whitespace-nowrap">
                    ${rm.piece_weight > 0 ? `
                        <div class="text-[11px] font-black text-slate-800">≈ ${Math.round(10000 / rm.piece_weight) / 10} ${rm.piece_unit || 'ตัว'}/กก.
                            <span class="font-normal text-slate-500">(${rm.piece_weight} g/${rm.piece_unit || 'ตัว'}${rm.piece_weight !== rm.default_piece_weight ? ' • ปรับแล้ว' : ''})</span></div>
                        <div class="flex items-center gap-1 mt-1 text-[10px] text-slate-600">
                            ชั่ง <input id="size-kg-${rm.id}" type="number" step="any" min="0" value="1" class="w-12 text-center p-1 border border-slate-300 rounded bg-slate-50" /> กก. ได้
                            <input id="size-pcs-${rm.id}" type="number" step="any" min="0" placeholder="จำนวน" class="w-14 text-center p-1 border border-slate-300 rounded bg-slate-50" /> ${rm.piece_unit || 'ตัว'}
                            <button onclick="startSizeUpdateFromKg('${rm.id}')" class="px-2 py-1 rounded bg-blue-600 text-white font-bold">อัปเดตไซส์</button>
                        </div>
                        <div class="flex items-center gap-1 mt-1 text-[10px] text-slate-600">
                            หรือกรอก g/${rm.piece_unit || 'ตัว'}:
                            <input type="number" step="any" min="0" value="${rm.piece_weight}" onchange="startSizeUpdate('${rm.id}', this.value)" class="w-14 text-center p-1 border border-slate-300 rounded bg-slate-50" />
                            ${rm.piece_weight !== rm.default_piece_weight ? `<button onclick="resetPieceWeight('${rm.id}')" class="px-2 py-1 rounded bg-slate-200 text-slate-700 font-bold">คืนค่ามาตรฐาน ${rm.default_piece_weight}g</button>` : ''}
                        </div>
                    ` : '<span class="text-slate-300">-</span>'}
                </td>
            </tr>
        `;
    });

    html += `
                </tbody>
            </table>
        </div>
    `;

    container.innerHTML = html;
}

window.togglePriceMode = function(rmId, useCustom) {
    const rm = appData.raw_materials[rmId];
    if (!rm) return;
    rm.use_custom = useCustom;
    rm.price_source = useCustom ? 'custom' : 'market';
    recalculateAllDishes();
    saveData(true);
    renderAll();

    // Broadcast to team devices
    broadcastMessage({
        type: 'UPDATE_RM_PRICE',
        rmId: rm.id,
        useCustom: useCustom,
        customVal: rm.custom_price_display || rm.display_price,
        effectivePrice: rm.custom_price || rm.market_price
    });

    // Save to 24/7 cloud broker
    publishCloudDelta();
    // Share with stock app (same price in both apps)
    if (window.CatalogSync) CatalogSync.pushRm(rm.id, 'price');

    showToast(`เปลี่ยนโหมดราคา "${rm.name}" เป็น ${useCustom ? 'ราคาตั้งเอง' : 'ราคาตลาดอัตโนมัติ'}`);
    if (window.PortionBalancer) PortionBalancer.onPricesChanged([rm.id]);
};

window.updateCustomPrice = function(rmId, val) {
    const rm = appData.raw_materials[rmId];
    if (!rm) return;
    const num = parseFloat(val);
    if (isNaN(num) || num <= 0) return;

    rm.custom_price_display = num;
    if (rm.unit === 'g') {
        rm.custom_price = Math.round((num / 1000) * 10000) / 10000;
    } else if (rm.unit === 'ml') {
        rm.custom_price = Math.round((num / 1000) * 10000) / 10000;
    } else {
        rm.custom_price = num;
    }
    rm.use_custom = true;
    rm.price_source = 'custom';

    recalculateAllDishes();
    saveData(true);
    renderAll();

    // Broadcast update to team
    broadcastMessage({
        type: 'UPDATE_RM_PRICE',
        rmId: rm.id,
        useCustom: true,
        customVal: num,
        effectivePrice: rm.custom_price
    });

    // Save to 24/7 cloud broker
    publishCloudDelta();
    // Share with stock app (same price in both apps)
    if (window.CatalogSync) CatalogSync.pushRm(rm.id, 'price');

    showToast(`อัปเดตราคาตั้งเองสำหรับ "${rm.name}" เป็น ${num} บาทแล้ว`);
    if (window.PortionBalancer) PortionBalancer.onPricesChanged([rm.id]);
};

// -------------------------------------------------------------------------
// TAB 4: Reference Gallery (19 Images from ref/)
// -------------------------------------------------------------------------
function renderReferenceGallery(container) {
    let html = `
        <div class="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 md:p-5 mb-5">
            <h2 class="text-lg md:text-xl font-bold text-slate-800 flex items-center gap-2">
                🖼️ แกลเลอรีรูปภาพเมนูอ้างอิงสำหรับการโฆษณา (19 รูป)
            </h2>
            <p class="text-xs text-slate-500 mt-0.5">
                รูปภาพทั้งหมดจากโฟลเดอร์ ref ใช้เป็นแนวทางโฆษณา โดยระบบได้วิเคราะห์ถอดสเปกวัตถุดิบและ portion control ทุกเมนู
            </p>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 md:gap-5">
    `;

    for (let i = 1; i <= 19; i++) {
        const dishesInRef = appData.dishes.filter(d => d.image_ref === i);
        const imgSrc = `./ref/menu_${i}.jpg`;

        html += `
            <div class="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden flex flex-col justify-between">
                <div class="relative bg-slate-100 aspect-3/4 overflow-hidden border-b border-slate-200">
                    <img src="${imgSrc}" alt="Menu Sheet ${i}" class="w-full h-full object-cover object-top hover:scale-105 transition-transform duration-300"
                        onerror="this.src='https://placehold.co/400x500?text=Menu+Image+${i}';" />
                    <span class="absolute top-2 left-2 bg-black/70 text-white font-bold text-xs px-2.5 py-1 rounded-md backdrop-blur-xs">
                        ไฟล์รูปที่ ${i}
                    </span>
                </div>
                <div class="p-3 bg-slate-50">
                    <h4 class="text-xs font-bold text-slate-800 mb-1">เมนูที่วิเคราะห์ในรูปนี้ (${dishesInRef.length} เมนู):</h4>
                    <div class="text-[11px] text-slate-600 line-clamp-3">
                        ${dishesInRef.map(d => `<span class="inline-block bg-white px-1.5 py-0.5 rounded border border-slate-200 mr-1 mb-1 font-medium">${d.name}</span>`).join('') || '<span class="text-slate-400">ภาพหน้าปก / เครื่องดื่ม</span>'}
                    </div>
                </div>
            </div>
        `;
    }

    html += `</div>`;
    container.innerHTML = html;
}

// -------------------------------------------------------------------------
// SHARE & QR CODE MODAL FOR MOBILE TEAMS
// -------------------------------------------------------------------------
function openShareModal() {
    const currentUrl = window.location.href;

    const modalHtml = `
        <div id="share-modal" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
            <div class="bg-white rounded-3xl max-w-md w-full shadow-2xl p-6 text-center animate-in zoom-in-95 duration-200">
                <div class="w-12 h-12 rounded-2xl bg-blue-100 text-blue-600 flex items-center justify-center mx-auto text-2xl mb-3">
                    📱
                </div>
                <h3 class="text-lg font-bold text-slate-800">แชร์ให้ทีมงานใช้งานบนมือถือ</h3>
                <p class="text-xs text-slate-500 mt-1">
                    สแกน QR Code หรือคัดลอกลิงก์ส่งเข้า LINE เพื่อให้ทีมงานร่วมตรวจสอบและแก้ไขราคาแบบเรียลไทม์
                </p>

                <div class="my-5 p-4 bg-slate-50 border border-slate-200 rounded-2xl flex flex-col items-center justify-center">
                    <div id="qrcode-container" class="bg-white p-3 rounded-xl shadow-xs"></div>
                    <span class="text-[11px] text-slate-400 mt-2">ห้องเชื่อมต่อสด: <strong class="text-blue-600">${syncRoomCode}</strong></span>
                </div>

                <div class="space-y-2">
                    <div class="flex items-center gap-1.5 p-2 bg-slate-100 rounded-xl border border-slate-200 text-xs">
                        <input type="text" id="share-url-input" value="${currentUrl}" readonly class="w-full bg-transparent border-none text-slate-700 font-mono text-[11px] focus:outline-none" />
                        <button onclick="copyShareUrl()" class="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold shrink-0">
                            คัดลอก
                        </button>
                    </div>
                    <button onclick="closeShareModal()" class="w-full py-2.5 text-xs font-bold text-slate-500 hover:text-slate-800">
                        ปิดหน้าต่าง
                    </button>
                </div>
            </div>
        </div>
    `;

    const existing = document.getElementById('share-modal');
    if (existing) existing.remove();
    document.body.insertAdjacentHTML('beforeend', modalHtml);

    // Generate QR Code
    if (typeof QRCode !== 'undefined') {
        new QRCode(document.getElementById('qrcode-container'), {
            text: currentUrl,
            width: 160,
            height: 160,
            colorDark: '#0f172a',
            colorLight: '#ffffff',
            correctLevel: QRCode.CorrectLevel.M
        });
    } else {
        document.getElementById('qrcode-container').innerHTML = `<p class="text-xs text-slate-400 p-4">คัดลอกลิงก์เพื่อแชร์</p>`;
    }
}

window.closeShareModal = function() {
    const modal = document.getElementById('share-modal');
    if (modal) modal.remove();
};

window.copyShareUrl = function() {
    const input = document.getElementById('share-url-input');
    if (!input) return;
    input.select();
    document.execCommand('copy');
    showToast('📋 คัดลอกลิงก์แล้ว! ส่งให้ทีมงานเปิดบนมือถือได้เลย');
};

// Export JSON
function exportJSON() {
    if (!appData) return;
    const blob = new Blob([JSON.stringify(appData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `saensuk_food_cost_backup_${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('ดาวน์โหลดไฟล์สำรองข้อมูล JSON แล้ว');
}
